/**
 * Session Hub thin overlay + Work/Side/Team presenters (visual and
 * interaction contracts: responsive ladder, header degradation, single-line
 * Work rows with 2-line Side/Team rows, Finished folding, wide preview,
 * pointer parity, modal locks and Side actions).
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { CURSOR_MARKER, stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import { SessionHubOverlay } from '../../src/tui/hub/session-hub-overlay.ts'
import { color } from '../../src/tui/theme/runtime.ts'
import type { SessionHubOverlayOptions } from '../../src/tui/hub/types.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'
import type {
  SessionHubSideRenameStart,
  SessionHubSideViewState,
  SessionHubTerminalsViewState,
} from '../../src/app/surface/session-hub-presentation-port.ts'
import type { TeamBrowserPresentation } from '../../src/app/surface/task-presentation-port.ts'
import type { TeamBoardTask } from '../../src/runtime/team-board-read-port.ts'
import type { SideConversationSummary } from '../../src/runtime/sidechat-port.ts'

const strip = (line: string): string => stripTerminalSequences(line)
const overlays = new Set<SessionHubOverlay>()

function hubMouse(
  type: 'press' | 'click' | 'wheel',
  x: number,
  y: number,
  width = 84,
  height = 24,
  wheelDelta?: number,
): import('@xmoon76/pi-tui').TuiMouseEvent {
  return {
    type,
    button: type === 'wheel' ? 'none' : 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...(type === 'click' ? { clickCount: 1 } : {}),
    ...(type === 'wheel' ? { wheelDelta: wheelDelta ?? 1 } : {}),
  }
}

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

function terminalInfo(overrides: Partial<WebTerminalInfo> = {}): WebTerminalInfo {
  return {
    id: 'term-1' as WebTerminalId,
    title: 'Build',
    shell: { path: '/bin/sh', args: [], name: 'sh' },
    cwd: '/workspace',
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null,
    origin: 'user',
    control: 'user',
    ...overrides,
  }
}

function terminalsState(
  items: readonly WebTerminalInfo[] = [terminalInfo()],
  overrides: Partial<SessionHubTerminalsViewState> = {},
): SessionHubTerminalsViewState {
  return { loading: false, items, canSplitRight: false, busy: false, ...overrides }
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

test('wide layout paints the 100x26 two-column frame with a 2-cell gutter, no vertical bar and an inert preview', () => {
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

test('medium and narrow widths stack list and preview, and short grants drop the preview', () => {
  for (const [cols, inner, rows] of [[100, 84, 24], [80, 68, 24], [64, 60, 24], [50, 46, 24], [44, 40, 24]] as const) {
    const { overlay, selected } = makeOverlay()
    overlay.setLayout(inner, rows, cols)
    const frame = overlay.render(inner)
    const lines = frame.map(strip)
    const view = lines.join('\n')
    assert.ok(lines.every(line => visibleWidth(line) <= inner), `cols ${cols}: every row fits ${inner}`)
    assert.ok(!view.includes('│'), `cols ${cols}: stacked layout never draws a vertical bar`)
    assert.ok(view.includes('Esc close') || view.includes('Esc cancel'), `cols ${cols}: exit hint survives`)
    assert.ok(view.includes('Preview · build'), `cols ${cols}: stacked preview is painted:\n${view}`)
    const previewRow = lines.findIndex(line => line.includes('Preview · build'))
    const dividerRow = previewRow - 1
    assert.match(lines[dividerRow]!, /^─+$/u, `cols ${cols}: one border rule separates list and preview:\n${view}`)
    assert.ok(view.includes('build') && view.includes('review'), `cols ${cols}: the list rows stay above the preview`)
    for (const type of ['press', 'click', 'wheel'] as const) {
      assert.equal(overlay.handleMouse(hubMouse(type, 3, dividerRow, inner, rows, 1)), undefined,
        `cols ${cols}: ${type} on the stacked divider is inert`)
      assert.equal(overlay.handleMouse(hubMouse(type, 3, previewRow, inner, rows, 1)), undefined,
        `cols ${cols}: ${type} on the stacked preview is inert`)
    }
    assert.deepEqual(selected, [])

    overlay.setLayout(inner, 10, cols)
    const shortLines = overlay.render(inner).map(strip)
    assert.ok(shortLines.every(line => visibleWidth(line) <= inner), `cols ${cols}: short render fits ${inner}`)
    assert.equal(shortLines.join('\n').includes('Preview ·'), false,
      `cols ${cols} rows 10 (contentBudget 6): list-only fallback hides the preview`)
    assert.ok(shortLines.join('\n').includes('build'), `cols ${cols}: list rows remain visible`)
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
    terminalsAvailable: true,
    terminals: terminalsState([
      terminalInfo({ id: 'term-a' as WebTerminalId }),
      terminalInfo({ id: 'term-b' as WebTerminalId }),
    ]),
  })
  overlay.setLayout(40, 22, 44)
  const narrow = overlay.render(40).map(strip)
  assert.ok(narrow.every(line => visibleWidth(line) <= 40), `44 columns never overflow:\n${narrow.join('\n')}`)
  const header = narrow[0]!
  assert.ok(header.includes('[Work(12)]'), `active count stays, compact brackets:\n${header}`)
  assert.ok(header.includes('Side') && header.includes('Term') && header.includes('Team'), `all tabs remain reachable:\n${header}`)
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

test('four-tab header degrades through 80/52/44 stages and initial terminals stays selected', () => {
  const baseTeam = teamPresentation()
  const team: TeamBrowserPresentation = {
    ...baseTeam,
    members: [
      ...baseTeam.members,
      { value: 'member:extra', id: 'extra', name: 'extra', activity: 'idle', kind: 'root', depth: 0 },
    ],
  }
  const { overlay } = makeOverlay({
    sidechatAvailable: true,
    side: sideState([sideRow(0)]),
    terminalsAvailable: true,
    terminals: terminalsState([
      terminalInfo({ id: 'term-a' as WebTerminalId }),
      terminalInfo({ id: 'term-b' as WebTerminalId }),
    ]),
    work: { items: [job(), job({ value: 'job:2', label: 'second' })], team },
  })
  overlay.setLayout(100, 26, 120)
  const wide = overlay.render(100).map(strip)[0]!
  for (const text of ['[Work (2)]', 'Side (1)', 'Terminals (2)', 'Team (4)', '2 running']) {
    assert.ok(wide.includes(text), `wide header contains ${text}:\n${wide}`)
  }
  overlay.setLayout(70, 24, 100)
  assert.equal(overlay.render(70).map(strip)[0], '[Work (2)] Side (1) Terminals (2) Team (4)')
  overlay.setLayout(44, 24, 60)
  assert.equal(overlay.render(44).map(strip)[0], '[Work(2)] Side(1) Term(2) Team(4)')

  const initialized = makeOverlay({
    initialTab: 'terminals',
    terminalsAvailable: true,
    terminals: terminalsState([terminalInfo()]),
    sidechatAvailable: true,
    side: sideState([sideRow(0)]),
  })
  assert.equal(initialized.overlay.getActiveTab(), 'terminals', 'constructor does not fall back before terminals availability')
  initialized.overlay.setLayout(84, 24, 100)
  const view = initialized.overlay.render(84).map(strip).join('\n')
  assert.ok(view.includes('[Terminals (1)]'))
  assert.ok(view.includes('Build'))
})

test('44-column double-digit overflow drops inactive counts yet keeps the painted Term tab clickable', () => {
  const manySide = Array.from({ length: 12345 }, (_, index) => sideRow(index))
  const manyTerminals = Array.from({ length: 12345 }, (_, index) => terminalInfo({ id: `term-${index}` as WebTerminalId }))
  const manyMembers = Array.from({ length: 12345 }, (_, index) => ({
    value: `member:${index}`,
    id: `${index}`,
    name: `m${index}`,
    activity: 'idle' as const,
    kind: 'root' as const,
    depth: 0,
  }))
  const team: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: [] },
    members: manyMembers,
  }
  const { overlay } = makeOverlay({
    sidechatAvailable: true,
    side: sideState(manySide),
    terminalsAvailable: true,
    terminals: terminalsState(manyTerminals),
    work: {
      items: Array.from({ length: 12 }, (_, index) => job({ value: `job:${index}`, label: `job ${index}` })),
      team,
    },
  })
  overlay.setLayout(44, 22, 60)
  const rows = overlay.render(44)
  const header = strip(rows[0]!)
  assert.ok(header.includes('[Work(12)]'), `active count survives:\n${header}`)
  assert.ok(header.includes('Term') && !header.includes('Terminals'), `Term is the compact surviving label:\n${header}`)
  assert.ok(visibleWidth(header) <= 44)
  const termCol = visibleWidth(header.slice(0, header.indexOf('Term')))
  assert.equal(overlay.handleMouse(hubMouse('press', termCol + 1, 0, 44, rows.length))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', termCol + 1, 0, 44, rows.length))?.handled, true)
  assert.equal(overlay.getActiveTab(), 'terminals', 'the intact Term tab keeps its exact hit span')
  const switched = strip(overlay.render(44)[0]!)
  assert.ok(switched.includes('[Term(12345)]'), `terminal tab is active:\n${switched}`)
})

test('singleTabWork hides Terminals even when the initial tab is terminals', () => {
  const { overlay } = makeOverlay({
    singleTabWork: true,
    initialTab: 'terminals',
    terminalsAvailable: true,
    terminals: terminalsState([terminalInfo()]),
  })
  assert.equal(overlay.getActiveTab(), 'work')
  overlay.setLayout(84, 24, 100)
  const view = overlay.render(84).map(strip).join('\n')
  assert.ok(!view.includes('Terminals') && !view.includes('[Work'))
})

test('Terminals confirmation locks Tab switching on the shared Hub shell', () => {
  const { overlay, cancels } = makeOverlay({
    initialTab: 'terminals',
    terminalsAvailable: true,
    terminals: terminalsState([terminalInfo({ title: 'Build' })]),
    sidechatAvailable: true,
    side: sideState([sideRow(0)]),
  })
  overlay.setLayout(84, 24, 100)
  overlay.handleInput('x')
  assert.ok(overlay.render(84).map(strip).join('\n').includes('Close "Build"?'))
  overlay.handleInput('\t')
  assert.equal(overlay.getActiveTab(), 'terminals', 'Tab stays locked while the close confirmation is open')
  assert.ok(overlay.render(84).map(strip).join('\n').includes('Close "Build"?'))
  overlay.handleInput('\x1b')
  assert.equal(overlay.render(84).map(strip).join('\n').includes('Close "Build"?'), false)
  assert.equal(cancels.length, 0, 'the first Esc cancels only the confirmation')
})

test('extreme narrow header keeps an active Side or Team tab styled and addressable', () => {
  for (const [initialTab, activeLabel, width] of [
    ['side', '[Side(1)]', 11],
    ['team', '[Team(3)]', 12],
  ] as const) {
    const { overlay } = makeOverlay({
      initialTab,
      sidechatAvailable: true,
      side: sideState([sideRow(0)]),
      work: { items: [job()], team: teamPresentation() },
    })
    overlay.setLayout(width, 22, 20)
    const raw = overlay.render(width)[0]!
    assert.ok(raw.includes(color.textStrong(activeLabel, 'primary')),
      `${initialTab}: the active label keeps the active primary ink:\n${JSON.stringify(raw)}`)
    assert.equal(strip(raw).trim(), activeLabel, `${initialTab}: only the active label survives at this width`)
    const x = 1
    assert.equal(overlay.handleMouse(hubMouse('press', x, 0, width, 22))?.handled, true,
      `${initialTab}: the active header span is pointer-addressable`)
    assert.equal(overlay.handleMouse(hubMouse('click', x, 0, width, 22))?.handled, true,
      `${initialTab}: the active header span accepts the matching release`)
    assert.equal(overlay.getActiveTab(), initialTab)
  }
})

test('single-line Work rows render shared status words and never use forbidden glyphs', () => {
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
  const liveLine = view.split('\n').find(line => line.includes('live job'))!
  assert.ok(liveLine.includes('bash · 2s') && liveLine.includes('‣ Running'),
    `the job row carries kind/elapsed/status inline:\n${view}`)
  assert.ok(view.includes('Finished (4)'), `terminal rows fold into Finished:\n${view}`)
  // Expand Finished to inspect Done/Cancelled/Failed rows.
  overlay.handleInput('h')
  view = overlay.render(84).map(strip).join('\n')
  const reviewerLine = view.split('\n').find(line => line.includes('cold reviewer'))!
  assert.ok(reviewerLine.includes('continuable') && reviewerLine.includes('‣ Inactive') && !reviewerLine.includes('subagent · '),
    `the subagent row carries mode/status inline without a redundant prefix:\n${view}`)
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

test('Side tab preserves authoritative order, renders single-line rows, renames inline and confirms running archive', () => {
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
  const rawView = overlay.render(100).join('\n')
  const view = overlay.render(100).map(strip).join('\n')
  assert.ok(view.includes('[Side (3)]'), `Side tab is active with its count:\n${view}`)
  assert.ok(view.indexOf('Needs approval') < view.indexOf('Working side') && view.indexOf('Working side') < view.indexOf('Quiet side'),
    `authoritative order is consumed verbatim:\n${view}`)
  assert.ok(view.includes('‣ Waiting') && view.includes('‣ Running') && view.includes('‣ Idle'), `Side status words:\n${view}`)
  const approvalRow = view.split('\n').find(line => line.includes('> Needs approval'))!
  assert.ok(approvalRow.includes('‣ Waiting') && approvalRow.includes('0s ago'), `single-line row carries time and status:\n${view}`)
  assert.equal(view.includes('· Waiting approval') || view.includes('· Idle'), false, 'no old subrow is painted')
  assert.ok(view.includes('Preview · Needs approval') && view.includes('Source: Main parent'), `Side wide preview:\n${view}`)
  assert.ok(view.includes('‣ Waiting approval · 0s ago'), `the preview status line keeps the attention phrase:\n${view}`)
  assert.ok(rawView.includes(color.textDim('Source: ')) && rawView.includes(color.text('Main parent')),
    'Source uses Role 5 key/value ink')
  assert.ok(rawView.includes(color.textDim('Session: ')) && rawView.includes(color.text('side-0')),
    'Session uses Role 5 key/value ink')
  assert.ok(rawView.includes(color.warning('‣ Waiting approval')) && rawView.includes(color.textMuted(' · ')) && rawView.includes(color.textDim('0s ago')),
    'the preview status summary keeps semantic ink and dim metadata')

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

test('Team tab is read-only, renders single-line rows, previews when stacked and expands inline only without preview', () => {
  const { overlay } = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  overlay.setLayout(100, 26, 120)
  let view = overlay.render(100).map(strip).join('\n')
  assert.ok(view.includes('[Team (3)]'), `Team tab active with members+tasks count:\n${view}`)
  assert.ok(view.includes('reviewer') && view.includes('Inactive') && view.includes('Ship it') && view.includes('In Progress'),
    `Team rows render shared status words:\n${view}`)
  const reviewerRow = view.split('\n').find(line => line.includes('reviewer'))!
  assert.ok(reviewerRow.includes('‣ Inactive'))
  const taskRow = view.split('\n').find(line => line.includes('Ship it'))!
  assert.ok(taskRow.includes('‣ In Progress'))
  assert.equal(view.includes('subagent · depth') || view.includes('owner alice'), false, 'rows have no old subrow')
  assert.ok(view.includes('Preview · lead') || view.includes('Preview · reviewer') || view.includes('Preview · Ship it'), `wide right detail:\n${view}`)
  // Stacked: the lower preview replaces Enter details; Enter does not duplicate inline detail.
  overlay.setLayout(60, 22, 64)
  overlay.handleInput('\x1b[B')
  overlay.handleInput('\x1b[B') // lead -> reviewer -> Ship it
  view = overlay.render(60).map(strip).join('\n')
  assert.ok(view.includes('Preview · Ship it'), `stacked Team previews the selected task:\n${view}`)
  assert.equal(view.includes('Enter details'), false, 'stacked preview does not advertise duplicate inline details')
  overlay.handleInput('\r')
  view = overlay.render(60).map(strip).join('\n')
  assert.equal(view.includes('desc: detail line') || view.includes('blocked by: t0'), false,
    'Enter cannot paint inline details while the preview is visible')

  // List-only at contentBudget 6: no preview and no ghost disclosure from preview-layout input.
  overlay.setLayout(60, 10, 64)
  view = overlay.render(60).map(strip).join('\n')
  assert.equal(view.includes('Preview ·'), false)
  assert.equal(view.includes('desc: detail line') || view.includes('blocked by: t0'), false,
    'switching to list-only does not reveal a ghost disclosure toggled by Enter under preview')
  assert.ok(view.includes('Enter details'), `list-only Team advertises Enter details:\n${view}`)
  overlay.handleInput('\r')
  view = overlay.render(60).map(strip).join('\n')
  assert.ok(view.includes('desc: detail line') || view.includes('blocked by: t0'),
    `Enter expands inline details in the list-only layout:\n${view}`)
})

test('a task-row click under the stacked preview leaves no ghost disclosure in list-only', () => {
  const { overlay } = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  overlay.setLayout(60, 22, 64)
  overlay.handleInput('\x1b[B')
  overlay.handleInput('\x1b[B') // lead -> reviewer -> Ship it
  const frame = overlay.render(60).map(strip)
  let view = frame.join('\n')
  assert.ok(view.includes('Preview · Ship it'), `stacked Team previews the selected task:\n${view}`)
  const row = frame.findIndex(line => line.includes('> Ship it'))
  assert.ok(row >= 0, `selected task row is painted:\n${view}`)
  assert.equal(overlay.handleMouse(hubMouse('press', 4, row, 60, frame.length))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', 4, row, 60, frame.length))?.handled, true)
  view = overlay.render(60).map(strip).join('\n')
  assert.equal(view.includes('desc: detail line') || view.includes('blocked by: t0'), false,
    'clicking a task cannot paint inline details while the preview is visible')
  overlay.setLayout(60, 10, 64)
  view = overlay.render(60).map(strip).join('\n')
  assert.equal(view.includes('Preview ·'), false)
  assert.equal(view.includes('desc: detail line') || view.includes('blocked by: t0'), false,
    'a click under preview must not leave a ghost disclosure in list-only')
  assert.ok(view.includes('Enter details'), `list-only Team advertises Enter details:\n${view}`)
})

test('44-column Side and Team rows yield metadata before labels and keep the status at the exact edge', () => {
  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0, {
      displayTitle: 'A long side conversation title',
      status: 'attention',
      attentionKind: 'approval',
      updatedAt: Date.now(),
    })]),
  })
  side.overlay.setLayout(44, 24, 100)
  let lines = side.overlay.render(44).map(strip)
  assert.ok(lines.every(line => visibleWidth(line) <= 44))
  const sideLine = lines.find(line => line.includes('A long side') && line.includes('‣ Waiting'))
  assert.ok(sideLine !== undefined, `Side title and status coexist at 44 columns:\n${lines.join('\n')}`)
  assert.ok(sideLine.includes('…') && sideLine.includes('0s ago'), `Side truncates the label before its time/status:\n${sideLine}`)
  side.overlay.setLayout(12, 24, 100)
  lines = side.overlay.render(12).map(strip)
  const tightSide = lines.find(line => line.startsWith('>') && line.includes('‣ Waiting'))
  assert.ok(tightSide !== undefined && !tightSide.includes('…'), `Side labelBudget 0 keeps the status:\n${lines.join('\n')}`)
  assert.ok(lines.every(line => visibleWidth(line) <= 12))

  const team: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: [{
      id: 't1',
      revision: 1,
      subject: 'Ship the very long release checklist',
      description: 'detail',
      status: 'in_progress',
      ready: false,
      ownerName: 'alice',
      blockedBy: [],
      writeScopes: [],
      writeScopeWarnings: [],
    }] },
    members: [{ value: 'member:root', id: 'root', name: 'lead', activity: 'running', kind: 'root', depth: 0 }],
  }
  const teamOverlay = makeOverlay({ initialTab: 'team', work: { items: [job()], team } })
  teamOverlay.overlay.setLayout(44, 24, 100)
  teamOverlay.overlay.handleInput('\x1b[B')
  lines = teamOverlay.overlay.render(44).map(strip)
  const taskLine = lines.find(line => line.startsWith('>') && line.includes('‣ In Progress'))
  assert.ok(taskLine !== undefined && taskLine.includes('Ship the very long'),
    `Team keeps the task title and status:\n${lines.join('\n')}`)
  assert.equal(taskLine.includes('alice'), false, 'narrow Team drops owner metadata before squeezing the subject')
  assert.ok(lines.join('\n').includes('alice'), 'the preview keeps the owner detail')
  teamOverlay.overlay.setLayout(16, 24, 100)
  lines = teamOverlay.overlay.render(16).map(strip)
  const tightTeam = lines.find(line => line.startsWith('>') && line.includes('‣ In Progress'))
  assert.ok(tightTeam !== undefined && !tightTeam.includes('…'), `Team labelBudget 0 keeps the status:\n${lines.join('\n')}`)
  assert.ok(lines.every(line => visibleWidth(line) <= 16))
})

test('truncated CJK Side and Team rows keep the status column right-aligned', () => {
  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0, { displayTitle: '中文标题', status: 'idle' })]),
  })
  side.overlay.setLayout(13, 24, 100)
  let lines = side.overlay.render(13).map(strip)
  const sideLine = lines.find(line => line.startsWith('>'))
  assert.ok(sideLine !== undefined, `Side row is painted:\n${lines.join('\n')}`)
  assert.ok(sideLine.includes('中…  ‣ Idle'), `Side CJK truncation pads to the edge:\n${sideLine}`)
  assert.equal(visibleWidth(sideLine), 13)

  const memberTeam: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: [] },
    members: [{ value: 'member:root', id: 'root', name: '中文成员', activity: 'running', kind: 'root', depth: 0 }],
  }
  const memberOverlay = makeOverlay({ initialTab: 'team', work: { items: [job()], team: memberTeam } })
  memberOverlay.overlay.setLayout(16, 24, 100)
  lines = memberOverlay.overlay.render(16).map(strip)
  const memberLine = lines.find(line => line.startsWith('>'))
  assert.ok(memberLine !== undefined, `Team member row is painted:\n${lines.join('\n')}`)
  assert.ok(memberLine.includes('中…  ‣ Running'), `Team member CJK truncation pads to the edge:\n${memberLine}`)
  assert.equal(visibleWidth(memberLine), 16)

  const taskTeam: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: [{
      id: 't1',
      revision: 1,
      subject: '中文任务标题',
      description: '',
      status: 'pending',
      ready: true,
      blockedBy: [],
      writeScopes: [],
      writeScopeWarnings: [],
    }] },
    members: [],
  }
  const taskOverlay = makeOverlay({ initialTab: 'team', work: { items: [job()], team: taskTeam } })
  taskOverlay.overlay.setLayout(14, 24, 100)
  lines = taskOverlay.overlay.render(14).map(strip)
  const taskLine = lines.find(line => line.startsWith('>'))
  assert.ok(taskLine !== undefined, `Team task row is painted:\n${lines.join('\n')}`)
  assert.ok(taskLine.includes('中…  ‣ Ready'), `Team task CJK truncation pads to the edge:\n${taskLine}`)
  assert.equal(visibleWidth(taskLine), 14)
})

test('Side and Team previews use Role 5 fact ink and short session ids while copy keeps the full id', () => {
  const sideSession = 'session-12345678-aaaa-bbbb-cccc-1234567890ab'
  const parentSession = 'session-parent99-1111-2222-3333-444455556666'
  const copied: string[] = []
  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0, {
      sessionId: sideSession,
      parentSessionId: parentSession,
      displayTitle: 'Long UUID side',
      status: 'attention',
      attentionKind: 'approval',
      updatedAt: Date.now(),
    })]),
    onSideCopy: id => { copied.push(id) },
  })
  side.overlay.setLayout(100, 26, 120)
  const sideRaw = side.overlay.render(100).join('\n')
  const sidePlain = side.overlay.render(100).map(strip).join('\n')
  assert.ok(sidePlain.includes('Source: parent99'))
  assert.ok(sidePlain.includes('Session: 12345678'))
  assert.equal(sidePlain.includes(sideSession) || sidePlain.includes(parentSession) || sidePlain.includes('12345678-aaaa'), false,
    'the Side preview never paints bare long UUIDs')
  assert.ok(sideRaw.includes(color.textDim('Source: ')) && sideRaw.includes(color.text('parent99')))
  assert.ok(sideRaw.includes(color.textDim('Session: ')) && sideRaw.includes(color.text('12345678')))
  side.overlay.handleInput('c')
  assert.deepEqual(copied, [sideSession], 'copy ID still copies the full session id')

  const task: TeamBoardTask = {
    id: 't1',
    revision: 1,
    subject: 'Release',
    description: 'Ship the build',
    status: 'in_progress',
    ready: false,
    ownerName: 'alice',
    blockedBy: ['t0'],
    writeScopes: ['src/x'],
    writeScopeWarnings: ['check scope'],
  }
  const team: TeamBrowserPresentation = {
    snapshot: { kind: 'ready', enabled: true, tasks: [task] },
    members: [{ value: 'member:root', id: sideSession, name: 'lead', activity: 'running', kind: 'root', depth: 0 }],
  }
  const teamOverlay = makeOverlay({ initialTab: 'team', work: { items: [job()], team } })
  teamOverlay.overlay.setLayout(100, 26, 120)
  const memberRaw = teamOverlay.overlay.render(100).join('\n')
  const memberPlain = teamOverlay.overlay.render(100).map(strip).join('\n')
  assert.ok(memberPlain.includes('Session: 12345678'))
  assert.equal(memberPlain.includes(sideSession) || memberPlain.includes('12345678-aaaa'), false)
  assert.ok(memberRaw.includes(color.textDim('Session: ')) && memberRaw.includes(color.text('12345678')))
  assert.ok(memberPlain.includes('‣ Running · root'))
  teamOverlay.overlay.handleInput('\x1b[B')
  const taskRaw = teamOverlay.overlay.render(100).join('\n')
  const taskPlain = teamOverlay.overlay.render(100).map(strip).join('\n')
  assert.ok(taskPlain.includes('‣ In Progress · alice'))
  assert.ok(taskPlain.includes('Blocked by: t0'))
  assert.ok(taskPlain.includes('Scopes: src/x'))
  assert.ok(taskPlain.includes('Warning: check scope'))
  assert.ok(taskPlain.includes('Description: Ship the build'))
  assert.ok(taskRaw.includes(color.textDim('Blocked by: ')) && taskRaw.includes(color.text('t0')))
  assert.ok(taskRaw.includes(color.textDim('Scopes: ')) && taskRaw.includes(color.text('src/x')))
  assert.ok(taskRaw.includes(color.textDim('Warning: ')) && taskRaw.includes(color.warning('check scope')))
  assert.ok(taskRaw.includes(color.textDim('Description: ')) && taskRaw.includes(color.text('Ship the build')))
})

test('stacked Side and Team previews reject pointer input without changing selection', () => {
  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0), sideRow(1)]),
  })
  side.overlay.setLayout(60, 24, 64)
  let lines = side.overlay.render(60).map(strip)
  let previewRow = lines.findIndex(line => line.includes('Preview ·'))
  assert.ok(previewRow > 2)
  const sideBefore = side.overlay.getViewState().selectedId
  assert.equal(side.overlay.handleMouse(hubMouse('press', 3, previewRow, 60, 24)), undefined)
  assert.equal(side.overlay.handleMouse(hubMouse('wheel', 3, previewRow, 60, 24, 1)), undefined)
  assert.equal(side.overlay.getViewState().selectedId, sideBefore)

  const team = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  team.overlay.setLayout(60, 24, 64)
  lines = team.overlay.render(60).map(strip)
  previewRow = lines.findIndex(line => line.includes('Preview ·'))
  assert.ok(previewRow > 2)
  const teamBefore = team.overlay.getViewState().selectedId
  assert.equal(team.overlay.handleMouse(hubMouse('press', 3, previewRow, 60, 24)), undefined)
  assert.equal(team.overlay.handleMouse(hubMouse('wheel', 3, previewRow, 60, 24, 1)), undefined)
  assert.equal(team.overlay.getViewState().selectedId, teamBefore)
})

test('Team search does not double-subtract its chrome from the height budget', () => {
  const { overlay } = makeOverlay({
    initialTab: 'team',
    work: { items: [job()], team: teamPresentation() },
  })
  overlay.setLayout(60, 10, 80)
  overlay.handleInput('/')
  const lines = overlay.render(60).map(strip)
  assert.ok(lines.length <= 10)
  const view = lines.join('\n')
  assert.ok(view.includes('/ search…'), `Team search row is painted:\n${view}`)
  assert.ok(view.includes('Members') && view.includes('lead') && view.includes('reviewer'),
    `two members plus search row exactly fill the 6-row body:\n${view}`)
})

test('5-6 row Work bodies commit painted failure exposure and viewport items', () => {
  for (const maxRows of [5, 6]) {
    const exposed: string[][] = []
    const { overlay } = makeOverlay({
      work: {
        items: [job({
          value: 'job:failed', label: 'broken build', status: 'failed',
          active: false, canStop: false, attention: true,
        })],
        onViewportExpose: ids => { exposed.push([...ids]) },
      },
    })
    overlay.setLayout(80, maxRows, 100)
    const folded = overlay.render(80).map(strip).join('\n')
    assert.ok(!folded.includes('broken build'), `folded failure stays hidden:\n${folded}`)
    assert.deepEqual(exposed, [])
    assert.deepEqual(overlay.viewportItems(), [], 'the folded empty body paints no failure row')
    overlay.handleInput('h')
    const expanded = overlay.render(80).map(strip).join('\n')
    assert.ok(expanded.includes('broken build'), `expanded failure row is painted in ${maxRows} rows:\n${expanded}`)
    assert.deepEqual(overlay.viewportItems().map(item => item.value), ['job:failed'],
      `only the actually painted failure row is reported at ${maxRows} rows`)
    assert.deepEqual(exposed, [['job:failed']], `the painted failure is exposed once at ${maxRows} rows`)
    overlay.render(80)
    assert.equal(exposed.length, 1, `repeated repaint does not expose the failure again at ${maxRows} rows`)
  }
})

test('content pointer changes republish view context for Work preview coordination', () => {
  const contexts: Array<import('../../src/app/surface/session-hub-presentation-port.ts').SessionHubViewContext> = []
  const { overlay } = makeOverlay({
    work: {
      items: [
        job({ value: 'job:a', label: 'alpha' }),
        job({ value: 'job:b', label: 'beta' }),
        job({ value: 'job:c', label: 'gamma', type: 'subagent', source: 'subagent' }),
      ],
    },
    onViewContextChange: context => { contexts.push(context) },
  })
  overlay.setLayout(84, 24, 100)
  overlay.render(84)
  contexts.length = 0
  const lines = overlay.render(84).map(strip)
  const rowB = lines.findIndex(line => line.includes('beta'))
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, rowB, 84, 24, 1))?.handled, true)
  assert.equal(contexts.at(-1)?.selectedWorkValue, 'job:b',
    'a content wheel selection republishes the selected Work row')

  overlay.handleInput('f')
  assert.equal(contexts.at(-1)?.workBlocksPreview, true,
    'opening the filter publishes the blocked context')
  overlay.render(84)
  const filterLines = overlay.render(84).map(strip)
  const filterRow = filterLines.findIndex(line => line.trimStart().startsWith('>'))
  assert.ok(filterRow >= 0)
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, filterRow, 84, 24, 1))?.handled, true,
    'the filter list accepts wheel navigation')
  overlay.handleInput('\x1b')
  assert.equal(contexts.at(-1)?.workBlocksPreview, false,
    'closing the filter republishes the unblocked context')
})

test('stale interactionCurrent rejects content, header and action-bar pointers', () => {
  let alive = true
  const { overlay } = makeOverlay({
    work: {
      items: [
        job({ value: 'job:a', label: 'alpha' }),
        subagent({ value: 'agent:x', label: 'beta' }),
      ],
      team: teamPresentation(),
      interactionCurrent: () => alive,
    },
  })
  overlay.setLayout(84, 24, 100)
  let lines = overlay.render(84).map(strip)
  const headerX = lines[0]!.indexOf('Team')
  assert.ok(headerX >= 0)
  alive = false
  assert.equal(overlay.handleMouse(hubMouse('press', headerX, 0, 84, 24)), undefined,
    'stale header press is refused')
  assert.equal(overlay.handleMouse(hubMouse('click', headerX, 0, 84, 24)), undefined,
    'stale header click is refused')
  assert.equal(overlay.getActiveTab(), 'work', 'stale header click never switches the tab')
  const actionRow = lines.length - 1
  const actionX = lines[actionRow]!.indexOf('Esc close')
  assert.ok(actionX >= 0)
  assert.equal(overlay.handleMouse(hubMouse('press', actionX, actionRow, 84, 24)), undefined,
    'stale action-bar press is refused')
  alive = true
  overlay.handleInput('\t')
  lines = overlay.render(84).map(strip)
  const before = overlay.getViewState().selectedId
  const teamRow = lines.findIndex(line => line.includes('reviewer'))
  alive = false
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, teamRow, 84, 24, 1)), undefined,
    'stale Team wheel is refused')
  assert.equal(overlay.getViewState().selectedId, before, 'stale Team wheel never moves selection')

  let filterAlive = true
  const second = makeOverlay({
    work: {
      items: [job({ value: 'job:a', label: 'alpha', type: 'bash' }), job({ value: 'job:b', label: 'beta', type: 'subagent' })],
      interactionCurrent: () => filterAlive,
    },
  })
  second.overlay.setLayout(84, 24, 100)
  second.overlay.handleInput('f')
  const filterLines = second.overlay.render(84).map(strip)
  const filterRow = filterLines.findIndex(line => line.trimStart().startsWith('>'))
  filterAlive = false
  assert.equal(second.overlay.handleMouse(hubMouse('wheel', 2, filterRow, 84, 24, 1)), undefined,
    'stale filter wheel is refused')
})

test('search and filter wheels remain available when interactionCurrent is live', () => {
  const { overlay } = makeOverlay({
    work: {
      items: [job({ value: 'job:1', label: 'one' }), job({ value: 'job:2', label: 'two' })],
    },
  })
  overlay.setLayout(84, 24, 100)
  overlay.handleInput('/')
  let lines = overlay.render(84).map(strip)
  const row2 = lines.findIndex(line => line.includes('two'))
  assert.ok(row2 >= 0)
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, row2, 84, 24, 1))?.handled, true)
  assert.equal(overlay.getViewState().selectedId, 'job:2', 'Work search accepts wheel navigation')

  const team = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  team.overlay.setLayout(84, 24, 100)
  team.overlay.handleInput('/')
  lines = team.overlay.render(84).map(strip)
  const teamRow = lines.findIndex(line => line.includes('reviewer'))
  assert.ok(lines.some(line => line.includes('> lead')))
  assert.equal(team.overlay.handleMouse(hubMouse('wheel', 2, teamRow, 84, 24, 1))?.handled, true)
  assert.ok(team.overlay.render(84).map(strip).some(line => /^\s*>\s+reviewer/u.test(line)),
    'Team search accepts wheel navigation')

  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0), sideRow(1)]),
  })
  side.overlay.setLayout(84, 24, 100)
  side.overlay.handleInput('/')
  lines = side.overlay.render(84).map(strip)
  const sideRowIndex = lines.findIndex(line => line.includes('Side title 1'))
  assert.equal(side.overlay.handleMouse(hubMouse('wheel', 2, sideRowIndex, 84, 24, 1))?.handled, true)
  assert.ok(side.overlay.render(84).map(strip).some(line => line.includes('> Side title 1')),
    'Side search accepts wheel navigation')
})

test('Action Bars keep Esc last and only advertise available tab switching', () => {
  const team = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  team.overlay.setLayout(100, 26, 120)
  let bar = team.overlay.render(100).map(strip).at(-1)!
  assert.ok(bar.trimEnd().endsWith('Esc close'), `wide Team bar ends with Esc close:\n${bar}`)
  team.overlay.setLayout(60, 22, 64)
  bar = team.overlay.render(60).map(strip).at(-1)!
  assert.ok(bar.trimEnd().endsWith('Esc close'), `narrow Team bar ends with Esc close:\n${bar}`)
  team.overlay.handleInput('/')
  bar = team.overlay.render(60).map(strip).at(-1)!
  assert.ok(bar.trimEnd().endsWith('Esc back'), `Team search bar ends with Esc back:\n${bar}`)

  const workOnly = makeOverlay()
  workOnly.overlay.setLayout(84, 24, 100)
  bar = workOnly.overlay.render(84).map(strip).at(-1)!
  assert.ok(!bar.includes('Tab switch'), `Work-only bar does not advertise Tab switch:\n${bar}`)
  assert.ok(bar.trimEnd().endsWith('Esc close'))

  const busy = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0)], { busySessionId: 'side-0' }),
  })
  busy.overlay.setLayout(84, 24, 100)
  bar = busy.overlay.render(84).map(strip).at(-1)!
  assert.ok(!bar.includes('Tab switch') && !bar.includes('↑↓ select'),
    `busy Side bar does not advertise locked actions:\n${bar}`)
  assert.ok(bar.trimEnd().endsWith('Esc close'), `busy Side bar keeps Esc close:\n${bar}`)
})

test('non-split Work rows route the Enter open Action Bar click to the selected row', () => {
  for (const canSplitRow of [undefined, () => false] as const) {
    const { overlay, selected } = makeOverlay({
      work: {
        items: [job({ value: 'job:plain', label: 'plain job', canStop: true })],
        ...(canSplitRow === undefined ? {} : { canSplitRow }),
      },
    })
    overlay.setLayout(84, 24, 100)
    const frame = overlay.render(84).map(strip)
    const bar = frame.at(-1)!
    assert.ok(bar.includes('Enter open'), `non-split bar advertises Enter open:\n${bar}`)
    assert.ok(!bar.includes('Enter open right'), 'non-split bar never advertises split open')
    const x = bar.indexOf('Enter open')
    assert.equal(overlay.handleMouse(hubMouse('press', x, frame.length - 1, 84, 24))?.handled, true,
      'Enter open press is admitted for a non-split row')
    assert.equal(overlay.handleMouse(hubMouse('click', x, frame.length - 1, 84, 24))?.handled, true,
      'Enter open click is admitted for a non-split row')
    assert.deepEqual(selected, ['job:plain'], 'the click invokes onSelect with the painted selected value')
  }
})

test('focused Work search emits the hardware cursor marker and releases it on exit', () => {
  const { overlay } = makeOverlay()
  overlay.setLayout(84, 24, 100)
  overlay.focused = true
  assert.ok(!overlay.render(84).join('\n').includes(CURSOR_MARKER),
    'normal Work mode has no focused search Input')
  overlay.handleInput('/')
  assert.ok(overlay.render(84).join('\n').includes(CURSOR_MARKER),
    'entering search through / focuses the search Input')
  overlay.handleInput('\x1b')
  assert.ok(!overlay.render(84).join('\n').includes(CURSOR_MARKER),
    'exiting search releases the Input focus')

  // The Action Bar search target shares the same focus transition.
  overlay.focused = false
  const normalLines = overlay.render(84).map(strip)
  const bar = normalLines.at(-1)!
  const x = bar.indexOf('/ search')
  assert.ok(x >= 0)
  overlay.handleMouse(hubMouse('press', x, normalLines.length - 1, 84, 24))
  overlay.handleMouse(hubMouse('click', x, normalLines.length - 1, 84, 24))
  assert.ok(!overlay.render(84).join('\n').includes(CURSOR_MARKER),
    'an unfocused overlay never marks the freshly entered search')
  overlay.focused = true
  assert.ok(overlay.render(84).join('\n').includes(CURSOR_MARKER),
    'later focus reaches the already-open search Input')
  overlay.handleInput('\x1b')
  assert.ok(!overlay.render(84).join('\n').includes(CURSOR_MARKER),
    'exit through Esc clears the marker for a focused overlay')

  // Side and Team share the same empty-query placeholder path.
  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0)]),
  })
  side.overlay.setLayout(84, 24, 100)
  side.overlay.focused = true
  side.overlay.handleInput('/')
  assert.ok(side.overlay.render(84).join('\n').includes(CURSOR_MARKER), 'focused Side search emits the marker')
  side.overlay.handleInput('\x1b')
  assert.ok(!side.overlay.render(84).join('\n').includes(CURSOR_MARKER), 'Side exit releases the marker')

  const team = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  team.overlay.setLayout(84, 24, 100)
  team.overlay.focused = true
  team.overlay.handleInput('/')
  assert.ok(team.overlay.render(84).join('\n').includes(CURSOR_MARKER), 'focused Team search emits the marker')
  team.overlay.handleInput('\x1b')
  assert.ok(!team.overlay.render(84).join('\n').includes(CURSOR_MARKER), 'Team exit releases the marker')
})

test('2-row fallback keeps the Action Bar through confirm, error notice and search states', () => {
  const work = makeOverlay({ work: { items: [job({ label: 'Needle' })] } })
  work.overlay.setLayout(40, 22, 44)
  work.overlay.handleInput('s')
  work.overlay.setLayout(40, 2, 44)
  let lines = work.overlay.render(40).map(strip)
  assert.ok(lines.some(line => line.includes('Needle')), `confirm fallback keeps the selected row:\n${lines.join('\n')}`)
  assert.ok(lines.some(line => line.includes('y confirm stop') && line.includes('Esc cancel')),
    `confirm fallback keeps the confirm Action Bar:\n${lines.join('\n')}`)

  const side = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0, { displayTitle: 'Needle side' })], { errorMessage: 'Archive unavailable — try again' }),
    onSideArchive: (_id, settled) => settled('confirm'),
  })
  side.overlay.setLayout(40, 22, 44)
  side.overlay.handleInput('a')
  side.overlay.setLayout(40, 2, 44)
  lines = side.overlay.render(40).map(strip)
  assert.ok(lines.some(line => line.includes('Needle side')), `archive fallback keeps selected row:\n${lines.join('\n')}`)
  assert.ok(lines.some(line => line.includes('y confirm archive')),
    `archive fallback keeps the confirm Action Bar:\n${lines.join('\n')}`)

  const notice = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0, { displayTitle: 'Needle side' })], { errorMessage: 'Archive unavailable — try again' }),
  })
  notice.overlay.setLayout(40, 2, 44)
  lines = notice.overlay.render(40).map(strip)
  assert.ok(lines.some(line => line.includes('Needle side')), `notice fallback keeps selected row:\n${lines.join('\n')}`)
  assert.ok(lines.some(line => line.includes('Esc close')),
    `notice fallback keeps the Action Bar:\n${lines.join('\n')}`)

  const search = makeOverlay()
  search.overlay.setLayout(40, 22, 44)
  search.overlay.handleInput('/')
  search.overlay.handleInput('zz')
  search.overlay.setLayout(40, 2, 44)
  lines = search.overlay.render(40).map(strip)
  assert.ok(lines.some(line => line.includes('zz')), `2-row search keeps the query row:\n${lines.join('\n')}`)
  assert.ok(lines.some(line => line.includes('Esc back')),
    `2-row search keeps the Action Bar:\n${lines.join('\n')}`)
})

test('minimal fallback makes content rows pointer-inert and retires stale presenter hit maps', () => {
  const opened: string[] = []
  const items = [
    sideRow(0, { displayTitle: 'Side Alpha' }),
    sideRow(1, { displayTitle: 'Side Beta' }),
  ]
  const { overlay, cancels } = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState(items),
    onSideOpen: sessionId => { opened.push(sessionId) },
  })
  overlay.setLayout(120, 10, 140)
  overlay.handleInput('\x1b[B') // select Side Beta
  let lines = overlay.render(120).map(strip)
  assert.ok(lines.some(line => line.includes('> Side Beta')), 'normal render selects Side Beta')

  // The long error becomes visible notice lines; contentBudget < 1 enters
  // renderMinimal without a normal presenter.render() of its own.
  const longError = Array.from({ length: 60 }, (_, index) => `archive failed reason ${index}`).join(' ')
  overlay.setSideState(sideState(items, { errorMessage: longError }))
  lines = overlay.render(120).map(strip)
  assert.ok(lines.length <= 10)
  const selectedRow = lines.findIndex(line => line.includes('Side Beta'))
  assert.ok(selectedRow >= 0, `minimal fallback keeps the selected Side row:\n${lines.join('\n')}`)
  // Clicking the painted first row (header/notice/selected) can never
  // dispatch a stale normal-body hit.
  overlay.handleMouse(hubMouse('press', 2, 0, 120, 10))
  overlay.handleMouse(hubMouse('click', 2, 0, 120, 10))
  assert.deepEqual(opened, [])
  assert.equal(overlay.handleMouse(hubMouse('press', 2, selectedRow, 120, 10)), undefined,
    'the minimal selected row is pointer-inert')
  assert.equal(overlay.handleMouse(hubMouse('click', 2, selectedRow, 120, 10)), undefined,
    'the minimal selected row cannot dispatch an open')
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, selectedRow, 120, 10, 1)), undefined,
    'the minimal selected row does not wheel through a stale hit map')
  assert.deepEqual(opened, [], 'a stale presenter hit map cannot open a Side from minimal content')

  // Header/Action Bar remain the real pointer targets in this fallback.
  const barRow = lines.length - 1
  const closeX = lines[barRow]!.indexOf('Esc close')
  assert.ok(closeX >= 0, `minimal fallback keeps the Action Bar:\n${lines.join('\n')}`)
  assert.equal(overlay.handleMouse(hubMouse('press', closeX, barRow, 120, 10))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', closeX, barRow, 120, 10))?.handled, true)
  assert.equal(cancels.length, 1)

  // Returning to the normal body rebuilds aligned hit maps at the new width.
  overlay.setSideState(sideState(items))
  lines = overlay.render(120).map(strip)
  const betaRow = lines.findIndex(line => line.trimStart().startsWith('> Side Beta'))
  assert.ok(betaRow >= 0)
  assert.equal(overlay.handleMouse(hubMouse('press', 2, betaRow, 120, 10))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', 2, betaRow, 120, 10))?.handled, true)
  assert.deepEqual(opened, ['side-1'], 'the next normal render restores the aligned pointer route')

  // Work and Team minimal rows share the same inactive content contract.
  const work = makeOverlay()
  work.overlay.setLayout(40, 2, 44)
  const workLines = work.overlay.render(40).map(strip)
  const workRow = workLines.findIndex(line => line.includes('build'))
  assert.ok(workRow >= 0)
  assert.equal(work.overlay.handleMouse(hubMouse('press', 2, workRow, 40, 2)), undefined)

  const team = makeOverlay({ initialTab: 'team', work: { items: [job()], team: teamPresentation() } })
  team.overlay.setLayout(60, 2, 64)
  const teamLines = team.overlay.render(60).map(strip)
  const teamRow = teamLines.findIndex(line => line.includes('lead'))
  assert.ok(teamRow >= 0)
  assert.equal(team.overlay.handleMouse(hubMouse('press', 2, teamRow, 60, 2)), undefined)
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

test('split-capable Side paints Enter open right / Shift+F fullscreen and routes both pointer targets with stale guards', () => {
  let canSplit = true
  const opened: Array<{ readonly id: string; readonly options?: { readonly forceFullscreen?: boolean } }> = []
  const { overlay } = makeOverlay({
    initialTab: 'side',
    sidechatAvailable: true,
    side: sideState([sideRow(0), sideRow(1)]),
    canSplitSide: () => canSplit,
    onSideOpen: (sessionId, options) => { opened.push({ id: sessionId, options }) },
  })
  overlay.setLayout(84, 24, 100)
  let lines = overlay.render(84).map(strip)
  let bar = lines.at(-1)!
  assert.ok(bar.includes('Enter open right'), `split-capable Side advertises open right:\n${bar}`)
  assert.ok(bar.includes('Shift+F fullscreen'), `split-capable Side advertises fullscreen:\n${bar}`)
  assert.ok(bar.trimEnd().endsWith('Esc close'), 'Esc close stays last')

  const barRow = lines.length - 1
  let x = bar.indexOf('Enter open right')
  assert.equal(overlay.handleMouse(hubMouse('press', x, barRow, 84, 24))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', x, barRow, 84, 24))?.handled, true)
  assert.deepEqual(opened, [{ id: 'side-0', options: undefined }])

  opened.length = 0
  lines = overlay.render(84).map(strip)
  bar = lines.at(-1)!
  x = bar.indexOf('Shift+F fullscreen')
  assert.equal(overlay.handleMouse(hubMouse('press', x, barRow, 84, 24))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', x, barRow, 84, 24))?.handled, true)
  assert.deepEqual(opened, [{ id: 'side-0', options: { forceFullscreen: true } }])

  // If split capability disappears between paint and click, both painted
  // split targets are stale and refused without falling back to fullscreen.
  opened.length = 0
  canSplit = false
  lines = overlay.render(84).map(strip)
  bar = lines.at(-1)!
  assert.ok(bar.includes('Enter open') && !bar.includes('Enter open right'))
  assert.ok(!bar.includes('Shift+F fullscreen'))
  canSplit = true
  lines = overlay.render(84).map(strip)
  bar = lines.at(-1)!
  canSplit = false
  const splitX = bar.indexOf('Enter open right')
  const fullX = bar.indexOf('Shift+F fullscreen')
  assert.equal(overlay.handleMouse(hubMouse('press', splitX, barRow, 84, 24)), undefined)
  assert.equal(overlay.handleMouse(hubMouse('press', fullX, barRow, 84, 24)), undefined)
  assert.deepEqual(opened, [], 'stale split targets never dispatch')
})

test('Shift+F opens fullscreen in normal Side state and is ignored in search, rename, and archive confirmation', () => {
  const make = () => {
    const calls: Array<{ readonly id: string; readonly options?: { readonly forceFullscreen?: boolean } }> = []
    const { overlay } = makeOverlay({
      initialTab: 'side',
      sidechatAvailable: true,
      side: sideState([sideRow(0), sideRow(1)]),
      canSplitSide: () => true,
      onSideOpen: (sessionId, options) => { calls.push({ id: sessionId, options }) },
      onSideRenameStart: sessionId => ({ kind: 'edit', sessionId, initialTitle: 'Title 0' }),
      onSideArchive: (_sessionId, settled) => { settled('confirm') },
    })
    overlay.setLayout(84, 24, 100)
    overlay.render(84)
    return { overlay, calls }
  }
  const normal = make()
  normal.overlay.handleInput('\x1b[102;2u') // CSI-u Shift+F
  assert.deepEqual(normal.calls, [{ id: 'side-0', options: { forceFullscreen: true } }])

  const search = make()
  search.overlay.handleInput('/')
  search.overlay.render(84)
  search.overlay.handleInput('\x1b[102;2u')
  assert.deepEqual(search.calls, [], 'search mode consumes Shift+F as text, never a fullscreen open')

  const rename = make()
  rename.overlay.handleInput('r')
  rename.overlay.render(84)
  rename.overlay.handleInput('\x1b[102;2u')
  assert.deepEqual(rename.calls, [], 'rename mode never triggers fullscreen open')

  const archive = make()
  archive.overlay.handleInput('a')
  archive.overlay.render(84)
  archive.overlay.handleInput('\x1b[102;2u')
  assert.deepEqual(archive.calls, [], 'pending archive confirmation never triggers fullscreen open')
})

test('four screen sizes × four tabs fit the grant, switch by mouse and keep the wide preview inert', () => {
  const sizes = [
    { screen: [120, 40], inner: [104, 28], wide: true },
    { screen: [88, 28], inner: [80, 24], wide: false },
    { screen: [72, 24], inner: [64, 20], wide: false },
    { screen: [44, 16], inner: [40, 14], wide: false },
  ] as const
  for (const { screen, inner, wide } of sizes) {
    const [screenCols, screenRows] = screen
    const [innerWidth, innerRows] = inner
    const { overlay, selected } = makeOverlay({
      sidechatAvailable: true,
      side: sideState([
        sideRow(0, { status: 'attention', attentionKind: 'approval', displayTitle: 'Needs approval' }),
        sideRow(1, { status: 'running', running: true, displayTitle: 'Working side' }),
      ]),
      terminalsAvailable: true,
      terminals: terminalsState([terminalInfo({ id: 'term-1' as WebTerminalId, title: 'Build terminal' })]),
      work: { items: [job(), subagent()], team: teamPresentation() },
    })
    overlay.setLayout(innerWidth, innerRows, screenCols)
    const tabs = [
      { id: 'work', label: 'Work' },
      { id: 'side', label: 'Side' },
      { id: 'terminals', label: screenCols === 44 ? 'Term' : 'Terminals' },
      { id: 'team', label: 'Team' },
    ] as const
    for (const tab of tabs) {
      const frameBefore = overlay.render(innerWidth).map(strip)
      assert.ok(frameBefore.length <= innerRows, `${screenCols}x${screenRows}: tab ${tab.id} height fits`)
      assert.ok(frameBefore.every(line => visibleWidth(line) <= innerWidth),
        `${screenCols}x${screenRows}: tab ${tab.id} width fits:\n${frameBefore.join('\n')}`)
      const header = frameBefore[0]!
      const col = header.indexOf(tab.label)
      assert.ok(col >= 0, `${screenCols}x${screenRows}: header advertises ${tab.label}:\n${header}`)
      const x = visibleWidth(header.slice(0, col)) + 1
      assert.equal(overlay.handleMouse(hubMouse('press', x, 0, innerWidth, frameBefore.length))?.handled, true)
      assert.equal(overlay.handleMouse(hubMouse('click', x, 0, innerWidth, frameBefore.length))?.handled, true)
      assert.equal(overlay.getActiveTab(), tab.id, `${screenCols}x${screenRows}: mouse selects ${tab.id}`)
      const frame = overlay.render(innerWidth).map(strip)
      assert.ok(frame.length <= innerRows, `${screenCols}x${screenRows}: switched ${tab.id} height fits`)
      assert.ok(frame.every(line => visibleWidth(line) <= innerWidth),
        `${screenCols}x${screenRows}: switched ${tab.id} width fits:\n${frame.join('\n')}`)
      assert.ok(frame.join('\n').includes('Esc'), `${screenCols}x${screenRows}: ${tab.id} keeps the exit hint`)
      if (wide && tab.id === 'work') {
        const previewRow = frame.findIndex(line => line.includes('Preview · build'))
        assert.ok(previewRow >= 0, `wide Work keeps its preview:\n${frame.join('\n')}`)
        const previewCol = frame[previewRow]!.indexOf('Preview · build')
        assert.equal(overlay.handleMouse(hubMouse('press', previewCol + 2, previewRow, innerWidth, frame.length)), undefined,
          'the wide right preview stays pointer-inert for press')
        assert.equal(overlay.handleMouse(hubMouse('wheel', previewCol + 2, previewRow, innerWidth, frame.length)), undefined,
          'the wide right preview stays pointer-inert for wheel')
        assert.deepEqual(selected, [])
        const reviewRow = frame.findIndex((line, index) => index > 0 && line.trimStart().startsWith('review'))
        assert.ok(reviewRow > 0, `wide Work paints the second list row:\n${frame.join('\n')}`)
        assert.equal(overlay.handleMouse(hubMouse('press', 2, reviewRow, innerWidth, frame.length))?.handled, true)
        assert.equal(overlay.handleMouse(hubMouse('click', 2, reviewRow, innerWidth, frame.length))?.handled, true)
        assert.deepEqual(selected, ['agent:1'],
          `a painted left-list row click routes the selected Work row (row=${reviewRow} ${JSON.stringify(frame[reviewRow])})\n${frame.join('\n')}`)
        const barFrame = overlay.render(innerWidth).map(strip)
        const bar = barFrame.at(-1)!
        const openX = bar.indexOf('Enter open')
        assert.ok(openX >= 0, `wide Work action bar advertises Enter open:\n${bar}`)
        assert.equal(overlay.handleMouse(hubMouse('press', openX, barFrame.length - 1, innerWidth, barFrame.length))?.handled, true)
        assert.equal(overlay.handleMouse(hubMouse('click', openX, barFrame.length - 1, innerWidth, barFrame.length))?.handled, true)
        assert.deepEqual(selected, ['agent:1', 'agent:1'], 'the action-bar target routes the selected row')
      }
      if (screenCols === 44 && tab.id === 'work') {
        const workRow = frame.findIndex((line, index) => index > 0 && line.includes('build'))
        assert.ok(workRow > 0, `44x16 Work paints a list row:\n${frame.join('\n')}`)
        assert.equal(overlay.handleMouse(hubMouse('press', 2, workRow, innerWidth, frame.length))?.handled, true)
        assert.equal(overlay.handleMouse(hubMouse('click', 2, workRow, innerWidth, frame.length))?.handled, true)
        assert.deepEqual(selected, ['job:1'], 'the 44x16 painted list row hit routes the selected row')
      }
    }
    assert.ok(screenRows > 0)
  }
})

test('Finished header sits above finished rows, between active and finished rows, and toggles by mouse', () => {
  const pure = makeOverlay({
    work: {
      items: [job({ value: 'job:old', label: 'old job', status: 'completed', active: false, canStop: false })],
      enableSearch: false,
    },
  })
  pure.overlay.setLayout(84, 24, 100)
  let lines = pure.overlay.render(84).map(strip)
  assert.ok(lines.some(line => line.includes('Finished (1)') && line.includes('h to show')))
  pure.overlay.handleInput('h')
  lines = pure.overlay.render(84).map(strip)
  const pureHistory = lines.findIndex(line => line.includes('Finished (1)') && line.includes('h to hide'))
  const pureItem = lines.findIndex(line => line.includes('old job'))
  assert.ok(pureHistory >= 0 && pureItem > pureHistory,
    `a pure finished section paints its header above its rows:\n${lines.join('\n')}`)
  const hideX = lines[pureHistory]!.indexOf('h to hide') + 1
  assert.equal(pure.overlay.handleMouse(hubMouse('press', hideX, pureHistory, 84, 24))?.handled, true)
  assert.equal(pure.overlay.handleMouse(hubMouse('click', hideX, pureHistory, 84, 24))?.handled, true)
  const collapsed = pure.overlay.render(84).map(strip)
  assert.ok(collapsed.some(line => line.includes('Finished (1)') && line.includes('h to show')))
  assert.ok(!collapsed.join('\n').includes('old job'), 'clicking h to hide folds the finished row again')

  const mixed = makeOverlay({
    work: {
      items: [
        job({ value: 'job:live', label: 'live job', status: 'running' }),
        job({ value: 'job:old', label: 'old job', status: 'completed', active: false, canStop: false }),
      ],
      enableSearch: false,
    },
  })
  mixed.overlay.setLayout(84, 24, 100)
  mixed.overlay.handleInput('h')
  const mixedLines = mixed.overlay.render(84).map(strip)
  const liveRow = mixedLines.findIndex(line => line.includes('live job'))
  const mixedHistory = mixedLines.findIndex(line => line.includes('Finished (1)') && line.includes('h to hide'))
  const oldRow = mixedLines.findIndex(line => line.includes('old job'))
  assert.ok(liveRow >= 0 && mixedHistory > liveRow && oldRow > mixedHistory,
    `the Finished header sits between active and finished rows:\n${mixedLines.join('\n')}`)
})

test('Finished header stays pinned when the Work viewport scrolls into finished rows', () => {
  const items = [
    job({ value: 'job:live', label: 'live job', status: 'running' }),
    ...Array.from({ length: 5 }, (_, index) => job({
      value: `job:done-${index}`,
      label: `old job ${index}`,
      status: 'completed',
      active: false,
      canStop: false,
    })),
  ]
  const { overlay } = makeOverlay({ work: { items, enableSearch: false } })
  overlay.setLayout(84, 8, 100)
  overlay.handleInput('h')
  overlay.render(84)
  for (let step = 0; step < 4; step += 1) {
    overlay.handleInput('\x1b[B')
    overlay.render(84)
  }
  const lines = overlay.render(84).map(strip)
  const content = lines.slice(2, lines.length - 2)
  assert.ok(content[0]?.includes('Finished (5)') && content[0]?.includes('h to hide'),
    `the scrolled Finished header pins to the viewport top:\n${lines.join('\n')}`)
  assert.ok(content.some(line => line.includes('old job 3')),
    `the selected finished row stays painted under the pinned header:\n${lines.join('\n')}`)
  const hideX = lines[2]!.indexOf('h to hide') + 1
  assert.equal(overlay.handleMouse(hubMouse('press', hideX, 2, 84, 8))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', hideX, 2, 84, 8))?.handled, true)
  const collapsed = overlay.render(84).map(strip).join('\n')
  assert.ok(collapsed.includes('h to show') && !collapsed.includes('old job 3'),
    `clicking the pinned header collapses Finished:\n${collapsed}`)
})

test('Subagent wide preview keeps 44-column headers and facts unclipped with Role 5 key/value ink', () => {
  const inspect = (item: TaskPanelItem): { readonly raw: string[]; readonly plain: string[]; readonly right: string[] } => {
    const { overlay } = makeOverlay({ work: { items: [item], enableSearch: false } })
    overlay.setLayout(100, 26, 120)
    overlay.handleInput('h')
    const raw = overlay.render(100)
    const plain = raw.map(strip)
    return { raw, plain, right: plain.slice(2, plain.length - 2).map(line => line.slice(56)) }
  }

  const direct = inspect(subagent({
    value: 'agent:session-abcdef12-3456',
    label: 'direct reviewer',
    status: 'inactive',
    active: false,
    canStop: false,
    depth: 1,
    parentId: 'agent:session-parent9999',
    suffix: 'continuable',
    mode: 'continuable',
    access: 'continuable · interactive',
  }))
  const directRight = direct.right.join('\n')
  assert.ok(directRight.includes('Preview · direct reviewer'))
  assert.ok(directRight.includes('‣ Inactive · continuable · direct child'), `direct header:\n${directRight}`)
  assert.ok(directRight.includes('Access: interactive'), `authority keeps only the real access phrase:\n${directRight}`)
  assert.ok(directRight.includes('Session: abcdef12'), `local child shows its short session id:\n${directRight}`)
  assert.ok(!directRight.includes('Parent:'), 'a direct child with no parent label omits a bare Parent row')
  assert.ok(!directRight.includes('agent:'), 'raw durable agent ids never leak into preview')
  assert.ok(!directRight.includes('…'), `44-column preview content is not truncated:\n${directRight}`)
  const directRaw = direct.raw.join('\n')
  assert.ok(directRaw.includes(`${color.textDim('Access: ')}${color.text('interactive')}`),
    'Access key uses Role 5 textDim while its value uses Role 3 text')
  assert.ok(directRaw.includes(`${color.textDim('Session: ')}${color.text('abcdef12')}`),
    'Session key uses Role 5 textDim while its value uses Role 3 text')
  assert.ok(directRaw.includes(`${color.textDim('‣ Inactive')}${color.textMuted(' · ')}${color.textDim('continuable · direct child')}`),
    'status summary uses the semantic status ink, muted separator and dim extras')

  const nested = inspect(subagent({
    value: 'agent:session-cd34ef56-7890',
    label: 'nested reviewer',
    status: 'inactive',
    active: false,
    canStop: false,
    depth: 2,
    parentId: 'agent:session-12345678-9abc',
    suffix: 'one-shot',
    mode: 'one-shot',
    access: 'one-shot · nested · read-only from this parent',
  }))
  const nestedRight = nested.right.join('\n')
  assert.ok(nestedRight.includes('‣ Inactive · one-shot · nested (depth 2)'), `nested header:\n${nestedRight}`)
  assert.ok(nestedRight.includes('Access: read-only from this parent'), `nested authority:\n${nestedRight}`)
  assert.ok(nestedRight.includes('Parent: 12345678'), `nested parent uses the short id:\n${nestedRight}`)
  assert.ok(nestedRight.includes('Session: cd34ef56'), `nested child short session id:\n${nestedRight}`)
  assert.ok(!nestedRight.includes('agent:') && !nestedRight.includes('…'), `nested preview is complete:\n${nestedRight}`)
  assert.ok(nested.raw.join('\n').includes(`${color.textDim('Parent: ')}${color.text('12345678')}`),
    'Parent key uses Role 5 textDim while its value uses Role 3 text')

  const labeled = inspect(subagent({
    value: 'agent:session-11223344-5566',
    label: 'labeled nested',
    status: 'inactive',
    active: false,
    canStop: false,
    depth: 2,
    parentId: 'agent:session-12345678-9abc',
    parentLabel: 'Direct parent',
    suffix: 'continuable',
    mode: 'continuable',
    access: 'continuable · nested · read-only from this parent',
  }))
  assert.ok(labeled.right.join('\n').includes('Parent: Direct parent'), 'a known parent label wins over its short id')

  const externalProduction = inspect(subagent({
    value: 'agent:session-ext12345-6789',
    label: 'external worker',
    status: 'External',
    active: false,
    canStop: false,
    depth: 1,
    suffix: 'external',
    mode: 'external',
  }))
  const externalProductionRight = externalProduction.right.join('\n')
  assert.ok(externalProductionRight.includes('‣ External · direct child'), `production external header:\n${externalProductionRight}`)
  assert.ok(externalProductionRight.includes('Access: no local session'))
  assert.ok(externalProductionRight.includes('ID: ext12345'))
  assert.ok(!externalProductionRight.includes('Session:'), 'external leaves never fabricate a local Session row')
  assert.ok(!externalProductionRight.includes('External · external'), 'external status never duplicates its mode')

  const externalFixture = inspect(subagent({
    value: 'agent:session-fix12345-6789',
    label: 'fixture external',
    status: 'inactive',
    active: false,
    canStop: false,
    depth: 1,
    suffix: 'external',
    mode: 'external',
    type: 'external',
  }))
  const externalFixtureRight = externalFixture.right.join('\n')
  assert.ok(externalFixtureRight.includes('‣ Inactive · external · direct child'),
    `inactive fixture external keeps external on the header:\n${externalFixtureRight}`)
  assert.ok(externalFixtureRight.includes('Access: no local session'))
  assert.ok(externalFixtureRight.includes('ID: fix12345'))
  assert.ok(!externalFixtureRight.includes('Session:'), 'inactive external fixture also omits Session')
  const externalFixtureLeft = externalFixture.plain.find(line => line.slice(0, 54).includes('fixture external'))!
  assert.ok(externalFixtureLeft.includes('external') && externalFixtureLeft.includes('‣ Inactive')
    && !externalFixtureLeft.includes('subagent · '),
  `left row keeps external and status consistent with preview:\n${externalFixtureLeft}`)
})

test('Job preview suppresses an orphan Latest heading when only one line remains', () => {
  const previewState = {
    jobId: '1',
    kind: 'bash',
    label: 'build',
    status: 'running',
    observed: {
      jobId: 'job:1',
      kind: 'bash',
      label: 'build',
      status: 'running',
      text: 'line one\nline two',
      gapBefore: false,
      settled: false,
    },
  }
  const tight = makeOverlay({
    work: { items: [job({ value: 'job:1', label: 'build', startedAt: undefined })], enableSearch: false },
  })
  tight.overlay.setJobPreview(previewState)
  tight.overlay.setLayout(100, 8, 120)
  const tightPlain = tight.overlay.render(100).map(strip)
  const tightRight = tightPlain.slice(2, tightPlain.length - 2).map(line => line.slice(56)).join('\n')
  assert.ok(tightRight.includes('Kind: bash'), `the job facts still paint:\n${tightRight}`)
  assert.ok(!tightRight.includes('Latest'), `a one-line remainder never paints an orphan Latest heading:\n${tightRight}`)
  assert.ok(!tightRight.includes('line two'), `no log tail fits in the one remaining row:\n${tightRight}`)

  const roomy = makeOverlay({
    work: { items: [job({ value: 'job:1', label: 'build', startedAt: undefined })], enableSearch: false },
  })
  roomy.overlay.setJobPreview(previewState)
  roomy.overlay.setLayout(100, 9, 120)
  const roomyRaw = roomy.overlay.render(100)
  const roomyPlain = roomyRaw.map(strip)
  const roomyRight = roomyPlain.slice(2, roomyPlain.length - 2).map(line => line.slice(56)).join('\n')
  assert.ok(roomyRight.includes('Latest') && roomyRight.includes('line two'),
    `two remaining rows paint the heading and the sanitized tail:\n${roomyRight}`)
  assert.ok(!roomyRight.includes('line one'), `only the last tail line fits:\n${roomyRight}`)
  assert.ok(roomyRaw.join('\n').includes(color.textDim('Latest')),
    'Latest uses the Role 5 dim heading ink without a colon')
  assert.ok(!roomyRaw.join('\n').includes(color.textDim('Latest:')),
    'Latest carries no redundant colon')
})

test('Work rows degrade elapsed then inline metadata while preserving labels and status at narrow widths', () => {
  const done = job({
    value: 'job:done',
    label: 'build',
    status: 'completed',
    active: false,
    canStop: false,
    startedAt: 1_000,
    finishedAt: 6_000,
  })
  const full = makeOverlay({ work: { items: [done], enableSearch: false } })
  full.overlay.setLayout(30, 24, 40)
  full.overlay.handleInput('h')
  const fullLine = full.overlay.render(30).map(strip).find(line => line.includes('build'))!
  assert.ok(fullLine.includes('bash · 5s') && fullLine.includes('‣ Done'),
    `the full-width row keeps kind, elapsed and status:\n${fullLine}`)

  const medium = makeOverlay({ work: { items: [done], enableSearch: false } })
  medium.overlay.setLayout(22, 24, 30)
  medium.overlay.handleInput('h')
  const mediumLine = medium.overlay.render(22).map(strip).find(line => line.includes('build'))!
  assert.ok(mediumLine.includes('bash') && mediumLine.includes('‣ Done') && !mediumLine.includes('5s'),
    `the medium row drops elapsed before inline metadata:\n${mediumLine}`)

  const narrowItem = subagent({
    value: 'agent:long',
    label: 'Phase1 完整代码评审',
    status: 'inactive',
    active: false,
    canStop: false,
    depth: 1,
    suffix: 'continuable',
    mode: 'continuable',
  })
  const narrow = makeOverlay({ work: { items: [narrowItem], enableSearch: false } })
  narrow.overlay.setLayout(40, 24, 44)
  narrow.overlay.handleInput('h')
  const narrowLines = narrow.overlay.render(40).map(strip)
  const narrowLine = narrowLines.find(line => line.includes('Phase1'))!
  assert.ok(narrowLine.includes('Phase1 完整代码评审') && narrowLine.includes('‣ Inactive')
    && !narrowLine.includes('continuable'),
  `the 44-column row drops inline metadata while keeping the label and status:\n${narrowLine}`)
  assert.ok(narrowLines.every(line => visibleWidth(line) <= 40), `44-column frame never overflows:\n${narrowLines.join('\n')}`)

  const edgeItem = subagent({
    value: 'agent:edge',
    label: 'edge',
    status: 'running',
    active: true,
    canStop: true,
    depth: 1,
    treePrefix: '├─ ',
    suffix: 'continuable',
    mode: 'continuable',
  })
  const edge = makeOverlay({ work: { items: [edgeItem], enableSearch: false } })
  edge.overlay.setLayout(14, 24, 20)
  const edgeLines = edge.overlay.render(14).map(strip)
  const edgeLine = edgeLines.find(line => line.includes('‣ Running'))!
  assert.equal(edgeLine, '> └─ ‣ Running',
    `at prefixWidth + statusWidth the complete status survives without a spacer or ellipsis:\n${JSON.stringify(edgeLine)}`)
  assert.ok(edgeLines.every(line => visibleWidth(line) <= 14))
})

test('Work frames fit every responsive ladder width without a vertical column bar', () => {
  const sizes = [
    [120, 104, 28],
    [100, 84, 24],
    [80, 68, 24],
    [64, 60, 24],
    [50, 46, 24],
    [44, 40, 24],
  ] as const
  for (const [cols, inner, rows] of sizes) {
    const { overlay } = makeOverlay({
      work: {
        items: [job({ value: 'job:1', label: 'build' }), subagent({ value: 'agent:1', label: 'review' })],
        enableSearch: false,
      },
    })
    overlay.setLayout(inner, rows, cols)
    const lines = overlay.render(inner).map(strip)
    assert.ok(lines.every(line => visibleWidth(line) <= inner), `cols ${cols}: every row fits ${inner}:\n${lines.join('\n')}`)
    assert.ok(!lines.join('\n').includes('│'), `cols ${cols}: D2 keeps a pure 2-cell gutter and no vertical bar:\n${lines.join('\n')}`)
  }
})

test('maxRows below 5 keeps Work content pointer-inert while Header and Action Bar stay clickable and exposure fires', () => {
  const exposed: string[] = []
  const { overlay, cancels } = makeOverlay({
    terminalsAvailable: true,
    terminals: terminalsState([terminalInfo()]),
    work: {
      items: [job({ value: 'job:1', label: 'selected job', status: 'running', attention: true })],
      enableSearch: false,
      onViewportExpose: ids => exposed.push(...ids),
    },
  })
  overlay.setLayout(60, 4, 64)
  const lines = overlay.render(60).map(strip)
  assert.ok(lines.length <= 4)
  const contentRow = lines.findIndex(line => line.includes('selected job'))
  assert.ok(contentRow >= 0, `the minimal row paints the selected item:\n${lines.join('\n')}`)
  assert.equal(overlay.handleMouse(hubMouse('press', 2, contentRow, 60, lines.length)), undefined,
    'the minimal content row is pointer-inert')
  assert.equal(overlay.handleMouse(hubMouse('wheel', 2, contentRow, 60, lines.length, -1)), undefined,
    'wheel on the minimal content row is inert')
  assert.deepEqual(exposed, ['job:1'], 'the minimal painted selected row still fires exposure')
  overlay.render(60)
  assert.deepEqual(exposed, ['job:1'], 'repainting the minimal row does not re-expose it')
  const actionRow = lines.findIndex(line => line.includes('Esc close'))
  assert.ok(actionRow >= 0)
  const escX = lines[actionRow]!.indexOf('Esc close') + 1
  assert.equal(overlay.handleMouse(hubMouse('press', escX, actionRow, 60, lines.length))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', escX, actionRow, 60, lines.length))?.handled, true)
  assert.equal(cancels.length, 1, 'the minimal Action Bar stays clickable')
  const header = overlay.render(60).map(strip)[0]!
  assert.ok(header.includes('Terminals'), `the minimal header still paints switchable tabs:\n${header}`)
  const termX = header.indexOf('Terminals') + 1
  assert.equal(overlay.handleMouse(hubMouse('press', termX, 0, 60, 4))?.handled, true)
  assert.equal(overlay.handleMouse(hubMouse('click', termX, 0, 60, 4))?.handled, true)
  assert.equal(overlay.getActiveTab(), 'terminals', 'the minimal Header stays clickable')
})

test('hostile labels stay single-line and control-free in Work rows, wide preview and Stop confirmation', () => {
  const hostile = 'evil\x1b]52;c;UFdORUQ=\x07echo ok\x1b[2J\r\nnext line'
  const { overlay } = makeOverlay({
    work: {
      items: [job({ value: 'job:evil', label: hostile, detail: hostile })],
      enableSearch: false,
    },
  })
  overlay.setLayout(100, 26, 120)
  const raw = overlay.render(100)
  const plain = raw.map(strip)
  assert.ok(raw.every(line => !line.includes('\r') && !line.includes('\n')),
    'each rendered row remains exactly one physical line')
  const rawJoined = raw.join('\n')
  assert.ok(!rawJoined.includes(']52;c;') && !rawJoined.includes('UFdORUQ=') && !rawJoined.includes('\x1b[2J'),
    'no hostile OSC/CSI bytes reach the frame')
  const plainJoined = plain.join('\n')
  assert.ok(plainJoined.includes('evil') && plainJoined.includes('echo ok') && plainJoined.includes('next line'),
    `the sanitized label stays readable:\n${plainJoined}`)
  assert.ok(plain.every(line => visibleWidth(line) <= 100), `hostile text never overflows the frame:\n${plainJoined}`)
  const right = plain.map(line => line.slice(56)).join('\n')
  assert.ok(right.includes('Preview · evil'), `wide preview paints the sanitized label:\n${right}`)
  assert.ok(right.includes('Detail: evil'), `wide preview sanitizes the detail:\n${right}`)
  overlay.handleInput('s')
  const confirmingRaw = overlay.render(100)
  const confirmingPlain = confirmingRaw.map(strip)
  const confirmingRawJoined = confirmingRaw.join('\n')
  assert.ok(!confirmingRawJoined.includes(']52;c;') && !confirmingRawJoined.includes('UFdORUQ=')
    && !confirmingRawJoined.includes('\x1b[2J'),
  'Stop confirmation adds no hostile control bytes')
  assert.ok(confirmingRaw.every(line => !line.includes('\r') && !line.includes('\n')),
    'Stop confirmation rows remain single physical lines')
  assert.ok(confirmingPlain.join('\n').includes('Stop evil') && confirmingPlain.join('\n').includes('y confirm stop'),
    `Stop confirmation names the sanitized label:\n${confirmingPlain.join('\n')}`)
})
