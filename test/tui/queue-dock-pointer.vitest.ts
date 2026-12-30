/**
 * The clickable Dock Queue pane (PR-Q): the ` Queue · N` header with its
 * right-aligned `Manage [Key]` affordance and one navigation-only click target
 * per queued row.
 *
 * The pane is a pinned-chrome component, so the tests drive its real
 * `render(width)` and synthetic press/click events: the click identity comes
 * from the LAST painted frame, and a repaint between press and release can
 * never retarget the gesture. PiTui enables terminal mouse reporting only on the
 * fullscreen alt screen; the regular main screen keeps keyboard-only access.
 *
 * @module @xmoon76/dsh-pi-tui/queue-dock-pointer.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { visibleWidth, type TuiMouseEvent } from '@xmoon76/pi-tui'
import { DockQueue, type DockQueueModel } from '../../src/tui/queue/dock-queue.ts'

function model(overrides: Partial<DockQueueModel> = {}): DockQueueModel {
  return {
    rows: [
      { id: 'occ-1', text: 'check the API compatibility', local: false },
      { id: 'occ-2', text: 'run the whole suite', local: false },
    ],
    running: true,
    steerKey: 'Ctrl+S',
    recallKey: 'Alt+Up',
    manageKey: 'Alt+I',
    viewer: false,
    ...overrides,
  }
}

function pointer(y: number, x: number, width: number, type: 'press' | 'click' | 'release'): TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: 30,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

function plain(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/gu, '')
}

function harness(initial: DockQueueModel) {
  const opens: Array<string | undefined> = []
  const dock = new DockQueue({ open: id => { opens.push(id) } })
  dock.setModel(initial)
  return { dock, opens }
}

test('the header replaces the old rule with Queue · N and a right-aligned Manage label', () => {
  const { dock } = harness(model())
  for (const width of [120, 80, 64, 40]) {
    const lines = dock.render(width)
    assert.ok(lines.length > 0)
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `row fits ${width}:\n${line}`)
    const header = plain(lines[0]!)
    assert.ok(header.includes('Queue · 2'), `the authoritative count is painted at ${width}:\n${header}`)
    assert.ok(header.includes('Manage [Alt+I]'), `the LIVE binding label is painted at ${width}:\n${header}`)
  }
})

test('a disabled queue-open binding paints Manage without a dead key hint', () => {
  const { dock } = harness(model({ manageKey: '' }))
  const header = plain(dock.render(80)[0]!)
  assert.ok(header.includes('Manage'))
  assert.ok(!header.includes('['), 'no dead shortcut bracket is painted')
})

test('the Manage header is a real click target that opens Browse', () => {
  const { dock, opens } = harness(model())
  const width = 80
  const lines = dock.render(width)
  const x = plain(lines[0]!).indexOf('Manage')
  assert.ok(x > 0)
  dock.handleMouse(pointer(0, x, width, 'press'))
  dock.handleMouse(pointer(0, x, width, 'release'))
  dock.handleMouse(pointer(0, x, width, 'click'))
  assert.deepEqual(opens, [undefined], 'Manage opens without an occurrence id')
})

test('a Host row click opens the manager with that exact occurrence id', () => {
  const { dock, opens } = harness(model())
  const width = 80
  const lines = dock.render(width)
  const row = lines.findIndex(line => plain(line).includes('run the whole suite'))
  assert.ok(row > 0)
  const x = plain(lines[row]!).indexOf('run the whole suite')
  dock.handleMouse(pointer(row, x, width, 'press'))
  assert.deepEqual(opens, [], 'press alone never activates')
  dock.handleMouse(pointer(row, x, width, 'release'))
  assert.deepEqual(opens, [], 'release alone never activates')
  dock.handleMouse(pointer(row, x, width, 'click'))
  assert.deepEqual(opens, ['occ-2'], 'the Host occurrence id is the preselection hint')
})

test('a client-local sending echo opens Browse without a fabricable occurrence id', () => {
  const { dock, opens } = harness(model({
    rows: [{ id: 'req-1', text: 'queued locally', local: true }],
  }))
  const width = 80
  const lines = dock.render(width)
  assert.ok(plain(lines[0]!).includes('Queue · 0'), 'a local echo is not counted as a Host occurrence')
  const row = lines.findIndex(line => plain(line).includes('queued locally'))
  assert.ok(row > 0)
  dock.handleMouse(pointer(row, 2, width, 'press'))
  dock.handleMouse(pointer(row, 2, width, 'release'))
  dock.handleMouse(pointer(row, 2, width, 'click'))
  assert.deepEqual(opens, [undefined], 'no fabricated Host id from a local echo')
})

test('a repaint between press and release cannot retarget the click', () => {
  const { dock, opens } = harness(model())
  const width = 80
  const lines = dock.render(width)
  const row = lines.findIndex(line => plain(line).includes('check the API compatibility'))
  assert.ok(row > 0)
  dock.handleMouse(pointer(row, 2, width, 'press'))
  dock.handleMouse(pointer(row, 2, width, 'release'))
  // The Host queue changed and the pane repainted the same physical row.
  dock.setModel(model({
    rows: [{ id: 'occ-9', text: 'a different message', local: false }],
  }))
  dock.render(width)
  dock.handleMouse(pointer(row, 2, width, 'click'))
  assert.deepEqual(opens, [], 'the press identity is gone, so the click is refused')
})

test('a stale-width pointer event and a click outside a target are ignored', () => {
  const { dock, opens } = harness(model())
  const width = 80
  dock.render(width)
  assert.equal(dock.handleMouse(pointer(1, 2, 120, 'press')), undefined)
  // The hint row (last painted) is inert.
  const lines = dock.render(width)
  assert.equal(dock.handleMouse(pointer(lines.length - 1, 0, width, 'press')), undefined)
  assert.deepEqual(opens, [])
})

test('an empty queue paints nothing (no permanent chrome row)', () => {
  const { dock } = harness(model({ rows: [] }))
  assert.deepEqual(dock.render(80), [])
  assert.equal(dock.hasRows(), false)
})




test('a subagent viewer paints no Manage affordance and every painted row is inert', () => {
  const { dock, opens } = harness(model({
    viewer: true,
    rows: [
      { id: 'occ-1', text: 'a long queued message that must be truncated at the narrow width', local: false },
      { id: 'occ-2', text: 'local echo', local: true },
      { id: 'occ-3', text: 'run the whole suite', local: false },
    ],
  }))
  for (const width of [120, 80, 44]) {
    const lines = dock.render(width)
    assert.ok(lines.length > 0)
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `row fits ${width}:\n${line}`)
    const plainLines = lines.map(plain)
    assert.ok(plainLines[0]!.includes('Queue · 2'), `counts only Host occurrences at ${width}:\n${plainLines[0]}`)
    assert.ok(plainLines.some(line => line.includes('ctrl+s to steer')), 'the steer hint stays')
    assert.ok(!plainLines.some(line => line.includes('Manage')), 'viewer paints no Manage affordance')
    assert.ok(!plainLines.some(line => line.includes('Alt+I')), 'viewer paints no queue-manager key')
    assert.ok(!plainLines.some(line => line.includes('recall')), 'viewer hides the editable recall hint')
  }

  const width = 80
  const lines = dock.render(width)
  for (let y = 0; y < lines.length; y += 1) {
    for (const type of ['press', 'release', 'click'] as const) {
      assert.equal(dock.handleMouse(pointer(y, 0, width, type)), undefined, `row ${y} ${type} is inert`)
    }
  }
  assert.deepEqual(opens, [], 'no header or row click opens the manager in a viewer')
})

test('an idle stopped queue points non-viewers to Queue while a viewer keeps the plain parked hint', () => {
  const nonViewer = harness(model({ running: false }))
  const hint = plain(nonViewer.dock.render(120).at(-1)!)
  assert.ok(hint.includes('waiting for the next prompt — open Queue to resume or send a message'),
    `the idle non-viewer hint names the Queue entry:\n${hint}`)
  assert.ok(hint.includes('alt+up to recall all'), 'the non-viewer recall hint stays')

  const viewer = harness(model({ running: false, viewer: true }))
  const viewerHint = plain(viewer.dock.render(120).at(-1)!)
  assert.ok(viewerHint.includes('waiting for the next prompt — send a message to continue'),
    `the viewer keeps the plain next-prompt hint:\n${viewerHint}`)
  assert.ok(!viewerHint.includes('open Queue to resume'), 'a viewer never advertises the unavailable Queue resume')
  assert.ok(!viewerHint.includes('recall'), 'the viewer still hides the editable recall hint')
})

test('Host control sequences in a queued row never reach the terminal', () => {
  const evil = 'safe\u001b[2J \u001b]52;c;ZXZpbA==\u0007 \u009b31m file\u001b[31m.bin'
  const { dock, opens } = harness(model({ rows: [{ id: 'evil', text: evil, local: false }] }))
  const width = 80
  const lines = dock.render(width)
  const painted = lines.join('\n')
  assert.equal(painted.includes('\u001b[2J'), false, 'a CSI clear sequence is removed')
  assert.equal(painted.includes(']52;'), false, 'an OSC 52 payload is removed')
  assert.equal(painted.includes('\u009b'), false, 'a C1 CSI is removed')
  assert.equal(painted.includes('\u001b[31m'), false, 'a raw SGR from content is removed')
  // The row stays a valid click target after sanitization.
  const row = lines.findIndex(line => plain(line).includes('safe'))
  assert.ok(row > 0)
  dock.handleMouse(pointer(row, 2, width, 'press'))
  dock.handleMouse(pointer(row, 2, width, 'release'))
  dock.handleMouse(pointer(row, 2, width, 'click'))
  assert.deepEqual(opens, ['evil'])
})

function acceptedRows(count: number): DockQueueModel['rows'] {
  return Array.from({ length: count }, (_, index) => ({
    id: `occ-${index + 1}`,
    text: `queued message ${index + 1}`,
    local: false,
  }))
}

test('a 20-item queue previews only the three FIFO-head rows and reports +17 overflow', () => {
  const { dock, opens } = harness(model({ rows: acceptedRows(20) }))
  const width = 80
  const lines = dock.render(width)
  assert.equal(lines.length, 5, 'header + 3 preview rows + steer/recall hint')
  const header = plain(lines[0]!)
  assert.ok(header.includes('Queue · 20'), `accepted count stays whole:\n${header}`)
  assert.ok(header.includes('+17'), `hidden accepted rows are reported separately:\n${header}`)
  assert.ok(header.includes('Manage [Alt+I]'))
  const plainLines = lines.map(plain)
  assert.ok(plainLines.some(line => line.includes('queued message 1')))
  assert.ok(plainLines.some(line => line.includes('queued message 3')))
  assert.ok(!plainLines.some(line => line.includes('queued message 4')), 'row 4 is hidden by bounding')
  // The three visible rows share the exact clickable target; hidden rows are
  // not painted and therefore never hit-testable.
  const row3 = lines.findIndex(line => plain(line).includes('queued message 3'))
  dock.handleMouse(pointer(row3, 2, width, 'press'))
  dock.handleMouse(pointer(row3, 2, width, 'release'))
  dock.handleMouse(pointer(row3, 2, width, 'click'))
  assert.deepEqual(opens, ['occ-3'])
  assert.equal(dock.handleMouse(pointer(lines.length, 2, width, 'press')), undefined)
})

test('sending counts stay separate from accepted and overflow counts for local-only and mixed queues', () => {
  const localOnly = harness(model({
    rows: [{ id: 'req-1', text: 'local queued', local: true }],
  }))
  const oneLine = plain(localOnly.dock.render(80)[0]!)
  assert.ok(oneLine.includes('Queue · 0'), `local echo is not an accepted occurrence:\n${oneLine}`)
  assert.ok(oneLine.includes('1 sending…'), `local-only summary names the sending count:\n${oneLine}`)
  assert.ok(oneLine.includes('Manage [Alt+I]'))
  const singleRow = localOnly.dock.render(80).find(line => plain(line).includes('local queued'))!
  assert.ok(plain(singleRow).includes('sending…'), 'the visible local row keeps its suffix')

  const hiddenLocal = harness(model({ rows: acceptedRows(2).map(row => ({ ...row, local: false })).concat([
    { id: 'req-2', text: 'local queued 2', local: true },
    { id: 'req-3', text: 'local queued 3', local: true },
  ]), maxRows: 3 }))
  const hiddenHeader = plain(hiddenLocal.dock.render(80)[0]!)
  assert.ok(hiddenHeader.includes('Queue · 2'), hiddenHeader)
  assert.ok(hiddenHeader.includes('2 sending…'), `hidden local echoes report their own count:\n${hiddenHeader}`)
  assert.ok(!/\+\d/u.test(hiddenHeader), 'accepted overflow is not fabricated when only local rows are hidden')
  const hiddenLines = hiddenLocal.dock.render(80).map(plain)
  assert.ok(!hiddenLines.some(line => line.includes('local queued 2')), 'hidden local rows are never painted')

  const mixed = harness(model({
    rows: [
      { id: 'occ-1', text: 'accepted one', local: false },
      { id: 'req-a', text: 'local one', local: true },
      { id: 'req-b', text: 'local two', local: true },
      { id: 'occ-2', text: 'accepted two', local: false },
    ],
    maxRows: 3,
  }))
  const mixedHeader = plain(mixed.dock.render(80)[0]!)
  assert.ok(mixedHeader.includes('Queue · 2'), mixedHeader)
  assert.ok(mixedHeader.includes('1 sending…'), mixedHeader)
  assert.ok(mixedHeader.includes('+1'), 'the hidden accepted occurrence is reported separately')
  const mixedLines = mixed.dock.render(80).map(plain)
  assert.ok(mixedLines.some(line => line.includes('accepted one')))
  assert.ok(mixedLines.some(line => line.includes('local one')))
  assert.ok(!mixedLines.some(line => line.includes('local two')), 'hidden local row is absent')
  assert.ok(!mixedLines.some(line => line.includes('accepted two')), 'hidden accepted row is absent')
})

test('the tight row-budget ladder drops the ordinary hint before shrinking preview rows', () => {
  for (const maxRows of [5, 4, 3, 2, 1, 0]) {
    const { dock } = harness(model({ rows: acceptedRows(20), maxRows }))
    const lines = dock.render(80).map(plain)
    assert.equal(lines.length, maxRows, `exact row budget ${maxRows}`)
    if (maxRows === 0) continue
    const previews = lines.filter(line => line.includes('queued message ')).length
    const hints = lines.filter(line => line.includes('to steer') || line.includes('to recall')).length
    const expectedPreviews = maxRows === 5 ? 3 : maxRows - 1
    assert.equal(previews, expectedPreviews, `preview count at maxRows=${maxRows}:\n${lines.join('\n')}`)
    assert.equal(hints, maxRows === 5 ? 1 : 0, `ordinary hint drops first at maxRows=${maxRows}`)
    const header = lines[0]!
    assert.ok(header.includes('Queue · 20'))
    assert.ok(header.includes(`+${20 - previews}`), `overflow is exact at maxRows=${maxRows}:\n${header}`)
  }
})

test('the parked recovery hint outranks preview rows and folds paused into the one-row summary', () => {
  const expected = [
    { maxRows: 5, previews: 3, hint: true },
    { maxRows: 4, previews: 2, hint: true },
    { maxRows: 3, previews: 1, hint: true },
    { maxRows: 2, previews: 0, hint: true },
    { maxRows: 1, previews: 0, hint: false },
    { maxRows: 0, previews: 0, hint: false },
  ] as const
  for (const { maxRows, previews: expectedPreviews, hint } of expected) {
    const { dock } = harness(model({ rows: acceptedRows(20), running: false, maxRows }))
    const lines = dock.render(80).map(plain)
    assert.equal(lines.length, maxRows, `exact parked row budget ${maxRows}`)
    if (maxRows === 0) continue
    const previews = lines.filter(line => line.includes('queued message ')).length
    const parkedHints = lines.filter(line => line.includes('waiting for the next prompt')).length
    assert.equal(previews, expectedPreviews, `parked previews at maxRows=${maxRows}:\n${lines.join('\n')}`)
    assert.equal(parkedHints, hint ? 1 : 0, `parked hint at maxRows=${maxRows}`)
    if (maxRows === 1) {
      assert.ok(lines[0]!.includes('paused'), `one-row parked summary folds the paused cue:\n${lines[0]}`)
    }
  }
  const twoRow = harness(model({ rows: acceptedRows(20), running: false, maxRows: 2 })).dock.render(80).map(plain)
  assert.ok(twoRow[1]!.includes('waiting for the next prompt'), 'maxRows=2 keeps header + parked hint')
})

test('modal-inert mode paints one summary line and refuses every pointer target', () => {
  const { dock, opens } = harness(model({
    rows: acceptedRows(2).concat([{ id: 'req-m', text: 'local', local: true }]),
    running: false,
    modalInert: true,
    viewer: true,
    viewerInspect: true,
  }))
  const width = 44
  const lines = dock.render(width)
  assert.equal(lines.length, 1)
  const header = plain(lines[0]!)
  assert.ok(header.includes('Queue · 2'), header)
  assert.ok(header.includes('1 sending…'), header)
  assert.ok(header.includes('paused'), header)
  assert.ok(!header.includes('Manage') && !header.includes('Inspect'), 'no action affordance is painted')
  assert.ok(!header.includes('steer') && !header.includes('recall'), 'no ordinary hint is painted')
  assert.ok(visibleWidth(lines[0]!) <= width)
  assert.equal(dock.handleMouse(pointer(0, 2, width, 'press')), undefined)
  assert.equal(dock.handleMouse(pointer(0, 2, width, 'click')), undefined)
  assert.deepEqual(opens, [])
})

test('viewerInspect paints Inspect [Key] and makes only the visible rows clickable', () => {
  const { dock, opens } = harness(model({
    rows: acceptedRows(20),
    viewer: true,
    viewerInspect: true,
    manageKey: 'Alt+I',
    maxRows: 5,
  }))
  const width = 80
  const lines = dock.render(width).map(plain)
  assert.ok(lines[0]!.includes('Inspect [Alt+I]'), `viewer advertises Inspect, not Manage:\n${lines[0]}`)
  assert.ok(!lines[0]!.includes('Manage'))
  assert.ok(lines[0]!.includes('+17'))
  for (let y = 4; y <= 6; y += 1) {
    assert.equal(dock.handleMouse(pointer(y, 2, width, 'press')), undefined, `hidden/no-row y=${y} is not a target`)
  }
  const header = dock.render(width)
  const headerX = plain(header[0]!).indexOf('Inspect')
  dock.handleMouse(pointer(0, headerX, width, 'press'))
  dock.handleMouse(pointer(0, headerX, width, 'release'))
  dock.handleMouse(pointer(0, headerX, width, 'click'))
  assert.deepEqual(opens, [undefined], 'Inspect opens the read-only inspector without a preselection')

  const row = header.findIndex(line => plain(line).includes('queued message 2'))
  dock.handleMouse(pointer(row, 2, width, 'press'))
  dock.handleMouse(pointer(row, 2, width, 'release'))
  dock.handleMouse(pointer(row, 2, width, 'click'))
  assert.deepEqual(opens, [undefined, 'occ-2'], 'visible viewer rows pass their exact occurrence id')

  const disabled = harness(model({
    rows: acceptedRows(1),
    viewer: true,
    viewerInspect: true,
    manageKey: '',
  }))
  const disabledHeader = plain(disabled.dock.render(80)[0]!)
  assert.ok(disabledHeader.includes('Inspect'))
  assert.ok(!disabledHeader.includes('['), 'a disabled binding paints no dead key hint')
})
