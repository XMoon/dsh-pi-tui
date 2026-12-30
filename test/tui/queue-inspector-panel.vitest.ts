/**
 * Pure read-only Queue Inspector overlay (PR1 A2): full accepted + local
 * `sending…` inspection, multiline full-text detail scrolling, narrow-width
 * safety, untrusted-text sanitization, stale preselection honesty, and the
 * geometry/view-key pointer fence.
 *
 * @module @xmoon76/dsh-pi-tui/tui/queue-inspector-panel.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences, visibleWidth, type TUI, type TuiMouseEvent } from '@xmoon76/pi-tui'
import {
  QueueInspectorPanel,
  type QueueInspectorItem,
  type QueueInspectorModel,
} from '../../src/tui/queue/queue-inspector-panel.ts'

function plain(text: string): string {
  return stripTerminalSequences(text)
}

function item(id: string, text: string, local = false): QueueInspectorItem {
  return local
    ? { key: `local:${id}`, text, local: true }
    : { key: `occ:${id}`, id, text, local: false }
}

interface Harness {
  readonly panel: QueueInspectorPanel
  readonly model: QueueInspectorModel
  readonly screen: { readonly terminal: { columns: number; rows: number } }
  readonly closes: () => number
  readonly render: (width?: number) => string[]
  readonly rows: () => string[]
}

function harness(options: {
  readonly items: QueueInspectorItem[]
  readonly running?: boolean
  readonly initialItemId?: string
  readonly maxRows?: number
}): Harness {
  const screen = { terminal: { columns: 80, rows: 24 } }
  const model: QueueInspectorModel = {
    items: options.items,
    running: options.running ?? true,
    subjectLabel: 'child research',
  }
  let closes = 0
  let painted: string[] = []
  const panel = new QueueInspectorPanel({
    readModel: () => model,
    ...(options.initialItemId === undefined ? {} : { initialItemId: options.initialItemId }),
    requestRender: () => {},
    screen: () => screen as unknown as TUI,
    close: () => { closes += 1 },
    isToggleAction: (data) => data === '\x1bi',
  })
  panel.setMaxRows(options.maxRows ?? 16)
  const render = (width = 80): string[] => {
    painted = panel.render(width)
    return painted
  }
  return {
    panel,
    model,
    screen,
    closes: () => closes,
    render,
    rows: () => painted,
  }
}

function pointer(
  y: number,
  x: number,
  width: number,
  type: 'press' | 'click' | 'release',
  height = 16,
): TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

function wheel(
  y: number,
  x: number,
  width: number,
  height: number,
  delta: number,
): TuiMouseEvent {
  return {
    type: 'wheel',
    button: 'none',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: delta,
  }
}

function clickAt(h: Harness, y: number, x: number, width: number, height = 16): void {
  h.panel.handleMouse(pointer(y, x, width, 'press', height))
  h.panel.handleMouse(pointer(y, x, width, 'release', height))
  h.panel.handleMouse(pointer(y, x, width, 'click', height))
}

test('the inspector lists accepted and local sending items read-only and reaches every full text', () => {
  const items = [
    ...Array.from({ length: 20 }, (_, index) => item(`occ-${index + 1}`, `accepted body ${index + 1}`)),
    item('req-1', 'local echo one', true),
    item('req-2', 'local echo two', true),
  ]
  const h = harness({ items, maxRows: 16 })
  const lines = h.render(80).map(plain)
  const header = lines[0]!
  assert.ok(header.includes('Queue'), header)
  assert.ok(header.includes('[read-only]'), `the read-only state chip is painted:\n${header}`)
  assert.ok(header.includes('20 queued'), `accepted count excludes local echoes:\n${header}`)
  assert.ok(header.includes('2 sending…'), `local echoes keep their own sending count:\n${header}`)
  const actionBar = lines.at(-1)!
  assert.ok(actionBar.includes('↑↓ select'))
  assert.ok(actionBar.includes('Esc close'))
  assert.ok(!/\b(Edit|Delete|Resume|Recall|Steer)\b/u.test(lines.join('\n')), 'zero write affordances')

  const seen = new Set<string>()
  const captureDetail = (): void => {
    const rendered = h.render(80).map(plain)
    const divider = rendered.findIndex(line => line.includes('─'))
    const detail = divider >= 0
      ? rendered.slice(divider + 1, -1).join('\n')
      : rendered.join('\n')
    for (let index = 1; index <= 20; index += 1) {
      if (detail.includes(`accepted body ${index}`)) seen.add(`accepted:${index}`)
    }
    if (detail.includes('local echo one')) seen.add('local:1')
    if (detail.includes('local echo two')) seen.add('local:2')
  }
  captureDetail()
  for (let index = 0; index < 25; index += 1) {
    h.panel.handleInput('\x1b[B')
    captureDetail()
  }
  assert.equal(seen.size, 22, `every accepted and local item was reachable:\n${[...seen].join(',')}`)
  const end = h.render(80).map(plain)
  assert.ok(end.some(line => line.includes('22.') && line.includes('local echo two') && line.includes('sending…')),
    `the local row keeps its FIFO position and sending tag:\n${end.join('\n')}`)
  assert.ok(end.at(-1)!.includes('Esc close'))
  h.panel.handleInput('\x1b[H')
  assert.ok(h.render(80).map(plain).join('\n').includes('accepted body 1'))
  h.panel.handleInput('\x1b[B')
  assert.ok(h.render(80).map(plain).join('\n').includes('accepted body 2'))
  h.panel.handleInput('\x1b[A')
  assert.ok(h.render(80).map(plain).join('\n').includes('accepted body 1'))
})

test('the full multiline detail wraps all text and scrolls by PageUp/PageDown and wheel', () => {
  const long = `first line\nsecond line\n${Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ')}\nFINAL_LINE`
  const h = harness({ items: [item('occ-long', long)], maxRows: 12 })
  let lines = h.render(60).map(plain)
  assert.ok(lines[0]!.includes('Queue'))
  assert.ok(lines.join('\n').includes('first line'), 'explicit first line is visible')
  assert.ok(lines.at(-1)!.includes('PgUp/PgDn scroll'), 'overflowing detail advertises scroll keys')
  assert.ok(lines.some(line => /rows \d+-\d+\/\d+/u.test(line)), `scroll indicator is painted:\n${lines.join('\n')}`)
  const before = lines.join('\n')
  h.panel.handleInput('\x1b[6~')
  lines = h.render(60).map(plain)
  const after = lines.join('\n')
  assert.notEqual(after, before, 'PageDown scrolls the detail')
  assert.ok(/\bword\d+/u.test(after), 'detail still shows wrapped content')
  let reachedFinal = after.includes('FINAL_LINE')
  for (let step = 0; step < 30 && !reachedFinal; step += 1) {
    h.panel.handleInput('\x1b[6~')
    reachedFinal = h.render(60).map(plain).join('\n').includes('FINAL_LINE')
  }
  assert.ok(reachedFinal, 'PageDown reaches the final explicit line through the full wrapped text')
  h.panel.handleInput('\x1b[5~')
  assert.ok(!h.render(60).map(plain).join('\n').includes('FINAL_LINE'), 'PageUp scrolls back up')

  // Wheel over the detail pane scrolls the same full-text viewport.
  const wheelHarness = harness({ items: [item('occ-long', long)], maxRows: 12 })
  const wheelLines = wheelHarness.render(60).map(plain)
  const dividerRow = wheelLines.findIndex(line => line.includes('─'))
  assert.ok(dividerRow > 0)
  const detailRow = dividerRow + 1
  assert.ok(detailRow > 0, 'detail row is painted')
  const beforeWheel = wheelHarness.rows().map(plain).join('\n')
  assert.deepEqual(
    wheelHarness.panel.handleMouse(wheel(detailRow, 2, 60, 12, 1)),
    { handled: true },
  )
  assert.notEqual(
    wheelHarness.render(60).map(plain).join('\n'),
    beforeWheel,
    'wheel over detail scrolls it',
  )
  wheelHarness.panel.handleMouse(wheel(detailRow, 2, 60, 12, -1))
  assert.equal(
    wheelHarness.render(60).map(plain).join('\n'),
    beforeWheel,
    'wheel up restores the detail start',
  )
})

test('list wheel scrolls the list independently while a row click selects that row', () => {
  const items = Array.from({ length: 20 }, (_, index) => item(`occ-${index + 1}`, `accepted body ${index + 1}`))
  const h = harness({ items, maxRows: 10 })
  let lines = h.render(60).map(plain)
  assert.ok(lines.some(line => line.includes('1. accepted body 1')), lines.join('\n'))
  assert.ok(!lines.some(line => line.includes('4. accepted body 4')), 'list is windowed')
  const listRow = lines.findIndex(line => line.includes('1. accepted body 1'))
  assert.deepEqual(h.panel.handleMouse(wheel(listRow, 2, 60, 10, 1)), { handled: true })
  lines = h.render(60).map(plain)
  assert.ok(lines.some(line => line.includes('4. accepted body 4')), 'wheel down scrolls the list window')
  assert.ok(!lines.some(line => line.includes('1. accepted body 1')), 'the scrolled-out row is not painted')
  assert.ok(lines.join('\n').includes('accepted body 1'), 'selection stays on the previously selected item')

  const row5 = h.render(60).map(plain).findIndex(line => line.includes('5. accepted body 5'))
  assert.ok(row5 > 0)
  clickAt(h, row5, 2, 60, 10)
  lines = h.render(60).map(plain)
  assert.ok(lines.some(line => /^>\s*5\./u.test(line.trim())), `clicked row shows the > cursor:\n${lines.join('\n')}`)
  assert.ok(lines.join('\n').includes('accepted body 5'))
})

test('a lost preselection states it and never silently selects a different occurrence', () => {
  const h = harness({
    items: [item('occ-a', 'first body'), item('occ-b', 'second body')],
    initialItemId: 'occ-gone',
  })
  let lines = h.render(80).map(plain)
  assert.ok(lines.join('\n').includes('This message is no longer queued'), lines.join('\n'))
  assert.ok(!lines.some(line => /^>\s/u.test(line.trim())), 'no row is silently selected')
  assert.ok(lines.join('\n').includes('Select a queued message'), 'detail shows the selection placeholder')

  h.panel.handleInput('\x1b[B')
  lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*1\./u.test(line.trim())), 'explicit navigation selects a live row')
  assert.ok(!lines.join('\n').includes('This message is no longer queued'))
  assert.ok(lines.join('\n').includes('first body'))

  h.panel.selectOccurrence('occ-gone')
  lines = h.render(80).map(plain)
  assert.ok(lines.join('\n').includes('This message is no longer queued'))
  assert.ok(!lines.some(line => /^>\s/u.test(line.trim())), 'a vanished Dock click clears the selection')
  h.panel.selectOccurrence('occ-b')
  lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*2\./u.test(line.trim())))
  assert.ok(lines.join('\n').includes('second body'))
  assert.ok(!lines.join('\n').includes('This message is no longer queued'))

  const duplicate = harness({
    items: [item('occ-x', 'same text'), item('occ-y', 'same text')],
    initialItemId: 'occ-y',
  })
  const duplicateLines = duplicate.render(80).map(plain)
  assert.ok(duplicateLines.some(line => /^>\s*2\./u.test(line.trim())), 'exact occurrence id wins over text')
  duplicate.panel.selectOccurrence('occ-x')
  assert.ok(duplicate.render(80).map(plain).some(line => /^>\s*1\./u.test(line.trim())))
})

test('a stale resize or repaint press is rejected and a fresh gesture still activates', () => {
  const h = harness({
    items: [item('occ-1', 'first body'), item('occ-2', 'second body'), item('occ-3', 'third body')],
    maxRows: 10,
  })
  let lines = h.render(80).map(plain)
  assert.ok(lines.join('\n').includes('first body'))
  let row2 = lines.findIndex(line => line.includes('2. second body'))
  assert.ok(row2 > 0)
  h.panel.handleMouse(pointer(row2, 2, 80, 'press', 10))
  // A terminal resize that keeps the same 80-column content width still
  // invalidates the unfinished gesture through the painted screen identity.
  h.screen.terminal.columns = 120
  h.screen.terminal.rows = 40
  h.render(80)
  h.panel.handleMouse(pointer(row2, 2, 80, 'release', 10))
  assert.equal(h.panel.handleMouse(pointer(row2, 2, 80, 'click', 10)), undefined)
  lines = h.render(80).map(plain)
  assert.ok(lines.join('\n').includes('first body'), 'the stale click never retargets another row')
  h.screen.terminal.columns = 80
  h.screen.terminal.rows = 24
  h.render(80)
  clickAt(h, row2, 2, 80, 10)
  assert.ok(h.render(80).map(plain).join('\n').includes('second body'))

  // A content repaint changes the view-key fence.
  lines = h.render(80).map(plain)
  h.panel.handleInput('\x1b[H')
  lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*1\./u.test(line.trim())))
  row2 = lines.findIndex(line => line.includes('2. second body'))
  h.panel.handleMouse(pointer(row2, 2, 80, 'press', 10))
  const changed = { key: 'occ-2', id: 'occ-2', text: 'changed body', local: false }
  ;(h.model.items as QueueInspectorItem[])[1] = changed
  h.render(80)
  assert.equal(h.panel.handleMouse(pointer(row2, 2, 80, 'click', 10)), undefined,
    'a repaint between press and click rejects the press identity')
  lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*1\./u.test(line.trim())), 'selection remains on the first occurrence')
  const divider = lines.findIndex(line => line.includes('─'))
  assert.ok(lines.slice(divider + 1, -1).join('\n').includes('first body'),
    'the rejected click never opened the changed row detail')
})

test('live item updates keep a present selection, clamp a vanished one to the same/previous index, and show the empty state', () => {
  const h = harness({
    items: [
      item('occ-a', 'first body'),
      item('occ-b', 'second body'),
      item('occ-c', 'third body'),
    ],
    maxRows: 10,
  })
  h.render(80)
  h.panel.handleInput('\x1b[B')
  assert.ok(h.render(80).map(plain).join('\n').includes('second body'))

  // Removing the selected item clamps to the item now at the same index.
  ;(h.model as unknown as { items: QueueInspectorItem[] }).items = [
    item('occ-a', 'first body'),
    item('occ-c', 'third body'),
  ]
  let lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*2\./u.test(line.trim())), lines.join('\n'))
  assert.ok(lines.join('\n').includes('third body'))

  // Removing the last item clamps to the previous row.
  ;(h.model as unknown as { items: QueueInspectorItem[] }).items = [item('occ-a', 'first body')]
  lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*1\./u.test(line.trim())), lines.join('\n'))
  assert.ok(lines.join('\n').includes('first body'))

  // An empty list shows the Role 16 empty state; a new item restores selection.
  ;(h.model as unknown as { items: QueueInspectorItem[] }).items = []
  lines = h.render(80).map(plain)
  assert.ok(lines.join('\n').includes('No queued messages'), lines.join('\n'))
  ;(h.model as unknown as { items: QueueInspectorItem[] }).items = [item('occ-new', 'new body')]
  lines = h.render(80).map(plain)
  assert.ok(lines.some(line => /^>\s*1\./u.test(line.trim())), lines.join('\n'))
  assert.ok(lines.join('\n').includes('new body'))
})

test('the toggle action and Esc close the inspector while unrelated keys are inert', () => {
  const h = harness({ items: [item('occ-a', 'body')] })
  h.panel.handleInput('q')
  assert.equal(h.closes(), 0)
  h.panel.handleInput('\x1bi')
  assert.equal(h.closes(), 1, 'the effective app.queue.open toggle closes it')
  h.panel.handleInput('\x1b')
  assert.equal(h.closes(), 2, 'Esc closes it')
})

test('the 44-column narrow floor keeps rows bounded and Esc close clickable', () => {
  const items = Array.from({ length: 20 }, (_, index) => item(
    `occ-${index + 1}`,
    `queued message ${index + 1} with a long trailing description for narrow width`,
  )).concat([item('req-1', 'local echo with long text', true)])
  for (const width of [44, 40]) {
    const h = harness({ items, maxRows: 16 })
    const lines = h.render(width)
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `every inspector row obeys width ${width}: ${JSON.stringify(line)}`)
    }
    const plainLines = lines.map(plain)
    assert.ok(plainLines[0]!.includes('Queue'))
    assert.ok(plainLines[0]!.includes('[read-only]'))
    const barRow = plainLines.findIndex(line => line.includes('Esc close'))
    assert.ok(barRow >= 0, `Esc close stays painted at width ${width}:\n${plainLines.join('\n')}`)
    const x = plainLines[barRow]!.indexOf('Esc close') + 2
    clickAt(h, barRow, x, width, 16)
    assert.equal(h.closes(), 1, `the Esc close span is clickable at width ${width}`)
  }
})

test('untrusted ANSI/OSC content is sanitized in both the list preview and the detail', () => {
  const evil = 'safe\u001b[2J \u001b]52;c;ZXZpbA==\u0007 \u009b31m file\u001b[31m.bin\nSECOND-MARKER'
  const h = harness({ items: [item('evil', evil)] })
  const raw = h.render(80).join('\n')
  assert.equal(raw.includes('\u001b[2J'), false, 'a CSI clear sequence is removed')
  assert.equal(raw.includes(']52;'), false, 'an OSC 52 payload is removed')
  assert.equal(raw.includes('\u009b'), false, 'a C1 CSI is removed')
  assert.equal(raw.includes('\u001b[31m'), false, 'a raw SGR from content is removed')
  const plainLines = h.render(80).map(plain)
  assert.ok(plainLines.join('\n').includes('safe'))
  assert.ok(plainLines.join('\n').includes('file.bin'))
  assert.ok(plainLines.join('\n').includes('SECOND-MARKER'))
  assert.ok(plainLines.some(line => line.trim() === 'SECOND-MARKER'),
    'the detail preserves the explicit newline after sanitization')
})

test('an empty queue renders the Role 16 placeholder without crashing navigation or wheel', () => {
  const h = harness({ items: [], maxRows: 8 })
  const lines = h.render(80).map(plain)
  assert.ok(lines.join('\n').includes('No queued messages'))
  h.panel.handleInput('\x1b[B')
  h.panel.handleInput('\x1b[6~')
  h.panel.handleMouse(wheel(1, 2, 80, 8, 1))
  h.render(80)
  assert.ok(h.render(80).map(plain).join('\n').includes('No queued messages'))
})
