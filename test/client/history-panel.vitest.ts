/**
 * Headless tests for the Ctrl+R History EDITOR-SEAT panel: the pure seat row
 * allocator, the vertical list+Preview presentation, the query/scope/selection
 * lifecycle, Preview navigation, Copy All, the F2 presentation toggle, the
 * responsive sizes and the exact original-source selection mapping the
 * Fullscreen Preview drag resolves against.
 *
 * The official Remote History seat is composed over an inline structural
 * `HistorySearchReadPort` and `RemoteHistoryOpenScope`; mounted SGR pointer and
 * app integration journeys live in `history-seat-mouse.vitest.ts`,
 * `history-panel-remote.vitest.ts` and `ctrl-r.vitest.ts`.
 * @module @xmoon76/dsh-pi-tui/history-panel.vitest
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import {
  formatRelativeAge,
  HistoryPanel,
  planHistorySeatLayout,
  type HistorySeatGeometry,
} from '../../src/tui/panels/history-panel.ts'
import {
  buildSourceTextVisualLayout,
  sourceTextPointOffset,
  sourceTextSelectionRange,
} from '../../src/tui/components/source-text-layout.ts'
import type { RemoteHistoryDirectoryState, RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import {
  createRemoteHistorySeat,
  type RemoteHistorySeat,
} from '../../src/runtime/history-search-seat.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type {
  HistoryReadTextRequest,
  HistoryReadTextResponse,
  HistorySearchItem,
  HistorySearchRequest,
  HistorySearchResponse,
  HistorySessionRecallRequest,
  HistorySessionRecallResponse,
} from '../../src/runtime/history-search-dto.ts'
import { RemoteHistorySearchFailedError } from '../../src/runtime/remote/history-search-remote.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { color, setTheme } from '../../src/tui/theme/runtime.ts'
import { darkColors, type ColorPalette } from '../../src/domain/display/theme.ts'

const visibleWidthOf = visibleWidth

const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

interface Entry {
  readonly id: string
  readonly content: string
  readonly ts: number
  readonly cwd: string
}

function row(content: string, ts: number, cwd = '/a', id = content): Entry {
  return { id, content, cwd, ts }
}

function itemOf(entry: Entry, sessionId: string): HistorySearchItem {
  return {
    sessionId,
    messageId: entry.id,
    firstEventSeq: 1,
    acceptedAt: entry.ts,
    effectiveCwd: entry.cwd,
    preview: entry.content.split('\n')[0] ?? entry.content,
    contentLength: entry.content.length,
    contentSha256: sha256(entry.content),
    hasNonText: false,
  }
}

class FixtureReadPort implements HistorySearchReadPort {
  readonly searchCalls: HistorySearchRequest[] = []
  readonly readCalls: HistoryReadTextRequest[] = []
  entries: Entry[]
  failures = 0
  private readonly sessionId: string

  constructor(entries: readonly Entry[], sessionId: string) {
    this.entries = [...entries]
    this.sessionId = sessionId
  }

  itemFor(entry: Entry): HistorySearchItem {
    return itemOf(entry, this.sessionId)
  }

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.searchCalls.push(request)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (this.failures > 0) {
      this.failures -= 1
      throw new RemoteHistorySearchFailedError(undefined, 'host search unavailable')
    }
    return {
      kind: 'ready',
      generation: 'fixture-generation',
      items: this.entries.slice(0, request.limit).map(entry => this.itemFor(entry)),
      nextCursor: null,
    }
  }

  async readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse> {
    this.readCalls.push(request)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const entry = this.entries.find(candidate =>
      itemOf(candidate, this.sessionId).messageId === request.messageId
      && request.sessionId === this.sessionId)
    if (entry === undefined) return { kind: 'unavailable', reason: 'not-found' }
    const text = entry.content
    const chunk = text.slice(request.offset, request.offset + request.limit)
    const nextOffset = request.offset + chunk.length < text.length ? request.offset + chunk.length : null
    return { kind: 'ready', chunk, nextOffset, contentLength: text.length }
  }

  async readSessionRecall(
    request: HistorySessionRecallRequest,
    signal: AbortSignal,
  ): Promise<HistorySessionRecallResponse> {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    return { kind: 'ready', sessionId: request.sessionId, items: [] }
  }
}

class FixtureScope implements RemoteHistoryOpenScope {
  readonly initialScope: 'session' | 'all'
  private readonly directoryState: RemoteHistoryDirectoryState
  private disposed = false
  private readonly listeners = new Set<() => void>()

  constructor(initialScope: 'session' | 'all', directory: RemoteHistoryDirectoryState) {
    this.initialScope = initialScope
    this.directoryState = directory
  }

  directory(): RemoteHistoryDirectoryState {
    return this.directoryState
  }

  isCurrent(): boolean {
    return !this.disposed
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  dispose(): void {
    this.disposed = true
    this.listeners.clear()
  }
}

/** One injected seat geometry (`chromeRows` defaults to a bare frame). */
function seatGeometry(columns: number, rows: number, chromeRows = 0): HistorySeatGeometry {
  return { columns: () => columns, rows: () => rows, chromeRows: () => chromeRows }
}

interface PanelFixtureOptions {
  readonly sessionId?: string
  readonly defaultScope?: 'session' | 'all'
  readonly directory?: RemoteHistoryDirectoryState
  readonly geometry?: HistorySeatGeometry
  readonly pointerEnabled?: () => boolean
  readonly tenantIsCurrent?: () => boolean
  readonly initialQuery?: string
  readonly expanded?: boolean
}

interface PanelHarness {
  panel: HistoryPanel
  port: FixtureReadPort
  scope: FixtureScope
  seat: RemoteHistorySeat
  accepted: () => { id: string; content: string } | undefined
  closed: () => number
  copied: string[]
  resultsChanged: () => number
}

const harnesses: PanelHarness[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(async () => {
  try {
    for (const harness of harnesses) {
      harness.panel.dispose()
      harness.seat.close()
    }
    await vi.advanceTimersByTimeAsync(0)
  } finally {
    harnesses.length = 0
    vi.useRealTimers()
  }
})

function makePanel(entries: readonly Entry[], opts: PanelFixtureOptions = {}): PanelHarness {
  let accepted: { id: string; content: string } | undefined
  let closed = 0
  let resultsChanged = 0
  const copied: string[] = []
  const sessionId = opts.sessionId
  const defaultScope = opts.defaultScope ?? (sessionId !== undefined ? 'session' : 'all')
  const port = new FixtureReadPort(entries, sessionId ?? 'ses_remote')
  const scope = new FixtureScope(
    defaultScope,
    opts.directory ?? { available: false, reason: 'directory-unavailable' },
  )
  const seat = createRemoteHistorySeat({
    read: port,
    diag: QUIET_DIAG,
    sessionId,
    scope,
    onRetire: () => {},
    debounceMs: 1,
    refreshMs: 50,
  })
  const panel = new HistoryPanel({
    remote: seat,
    defaultScope,
    ...(sessionId === undefined ? {} : { sessionId }),
    geometry: opts.geometry ?? seatGeometry(100, 30),
    pointerEnabled: opts.pointerEnabled ?? (() => false),
    tenantIsCurrent: opts.tenantIsCurrent ?? (() => true),
    ...(opts.initialQuery === undefined ? {} : { initialQuery: opts.initialQuery }),
    ...(opts.expanded === undefined ? {} : { expanded: opts.expanded }),
    onAccept: (selection) => { accepted = selection },
    onClose: () => { closed += 1 },
    onCopy: (text) => { copied.push(text) },
    onResultsChanged: () => { resultsChanged += 1 },
  })
  const harness: PanelHarness = {
    panel,
    port,
    scope,
    seat,
    accepted: () => accepted,
    closed: () => closed,
    copied,
    resultsChanged: () => resultsChanged,
  }
  harnesses.push(harness)
  return harness
}

/** Strip ANSI so the assertions read the plain text the user sees. */
const plain = (lines: readonly string[]): string[] => lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, ''))

/** The INTERNAL Results/Preview divider row: skips the two Owner-decision D15
 *  boundary rules at the first and last seat rows. */
const internalDividerRow = (lines: readonly string[]): number =>
  lines.findIndex((line, index) => index > 0 && index < lines.length - 1 && /^─+$/u.test(line.trim()))

/** Advance the seat's debounce/microtasks, render, and require the predicate on
 *  the plain frame; returns the raw styled lines for token assertions. */
async function renderUntil(
  panel: HistoryPanel,
  width: number,
  predicate: (lines: string[]) => boolean,
  label: string,
): Promise<string[]> {
  await vi.advanceTimersByTimeAsync(1)
  let raw = panel.render(width)
  let lines = plain(raw)
  if (!predicate(lines)) {
    await vi.advanceTimersByTimeAsync(0)
    raw = panel.render(width)
    lines = plain(raw)
  }
  assert.ok(predicate(lines), label + ': ' + lines.join('\n'))
  return raw
}

/** One minimal pointer event at a frame's exact grant. */
function historyPointer(
  type: 'press' | 'click',
  x: number,
  y: number,
  width: number,
  height: number,
): import('@xmoon76/pi-tui').TuiMouseEvent {
  return {
    type, button: 'left', x, y, screenX: x, screenY: y, width, height,
    shift: false, alt: false, ctrl: false,
  }
}

/** The footer row of the last painted frame, or -1. */
function footerRowOf(lines: readonly string[]): number {
  return lines.findLastIndex(line => line.includes('Cancel [Esc]'))
}

// ── the pure seat row allocator ─────────────────────────────────────────────

test('layout: the responsive sizes allocate header/query/footer, ≤8 result rows and the Preview remainder', () => {
  const cases = [
    // D15: at these comfortable grants BOTH boundary rules are drawn and consume
    // two content rows (the list region yields first), so each Preview is 2
    // content rows smaller than the pre-D15 plan at the wide sizes.
    { cols: 200, rows: 60, chrome: 2, expanded: false, target: 37, list: 8, preview: 21 },
    { cols: 200, rows: 60, chrome: 2, expanded: true, target: 48, list: 8, preview: 32 },
    { cols: 120, rows: 40, chrome: 2, expanded: false, target: 25, list: 8, preview: 9 },
    { cols: 120, rows: 40, chrome: 2, expanded: true, target: 32, list: 8, preview: 16 },
    { cols: 80, rows: 24, chrome: 2, expanded: false, target: 15, list: 4, preview: 3 },
  ] as const
  for (const item of cases) {
    const layout = planHistorySeatLayout(item.cols, item.rows, item.chrome, item.expanded)
    const painted = (layout.header ? 1 : 0) + (layout.query ? 1 : 0) + (layout.footer ? 1 : 0)
      + (layout.divider ? 1 : 0) + (layout.previewHeading ? 1 : 0) + (layout.metadata ? 1 : 0)
      + (layout.topRule ? 1 : 0) + (layout.bottomRule ? 1 : 0)
      + layout.resultsRows + layout.previewRows
    assert.equal(layout.grant, Math.min(item.target, item.rows - item.chrome - 1),
      `${item.cols}x${item.rows} expanded=${item.expanded} grant`)
    assert.ok(painted <= layout.grant, `${item.cols}x${item.rows} must never paint more than its grant`)
    assert.equal(layout.resultsRows, item.list, `${item.cols}x${item.rows} list allocation`)
    assert.equal(layout.previewRows, item.preview, `${item.cols}x${item.rows} preview content rows`)
    assert.equal(layout.resultRows + (layout.resultsRows >= 2 ? 1 : 0), layout.resultsRows)
    assert.equal(layout.acceptEnabled, true)
    assert.equal(layout.topRule, true, `${item.cols}x${item.rows} top boundary rule`)
    assert.equal(layout.bottomRule, true, `${item.cols}x${item.rows} bottom boundary rule`)
  }
})

test('layout: the tiny sizes keep the mandatory chrome and never paint an unpainted acceptance', () => {
  // 80x10 / 80x8 / 44x8 with a real two-row chrome: query + hint survive and the
  // Preview (metadata, heading, divider) yields BEFORE the mandatory rows.
  const tiny = planHistorySeatLayout(80, 8, 2, false)
  assert.equal(tiny.grant, 5)
  assert.deepEqual(
    [tiny.header, tiny.query, tiny.footer], [true, true, true],
    'the header, the query and the honest Esc hint stay painted',
  )
  assert.equal(tiny.previewRows, 0, 'no Preview fits at 80x8')
  assert.equal(tiny.resultsRows, 2, 'the visible selected result rows win')
  assert.equal(tiny.acceptEnabled, true)

  const narrow = planHistorySeatLayout(44, 8, 2, false)
  assert.equal(narrow.grant, 5)
  assert.equal(narrow.resultsRows, 2)
  assert.equal(narrow.previewRows, 0)

  // A grant too small for the body: chrome only, and NO acceptance.
  const empty = planHistorySeatLayout(80, 4, 0, false)
  assert.equal(empty.grant, 2)
  assert.equal(empty.header, true)
  assert.equal(empty.query, true)
  assert.equal(empty.footer, false)
  assert.equal(empty.resultsRows, 0)
  assert.equal(empty.acceptEnabled, false)

  // Zero grant (the chrome alone exceeds the terminal): the panel paints nothing.
  const none = planHistorySeatLayout(80, 3, 4, false)
  assert.equal(none.grant, 0)
  assert.equal(none.header, false)
  assert.equal(none.resultsRows + none.previewRows, 0)
})

test('layout: a non-positive/NaN geometry never produces a negative allocation', () => {
  for (const [cols, rows, chrome] of [[0, 0, 0], [-5, -5, -5], [Number.NaN, Number.NaN, Number.NaN]] as const) {
    const layout = planHistorySeatLayout(cols, rows, chrome, false)
    assert.ok(layout.width >= 1)
    assert.ok(layout.grant >= 0)
    assert.ok(layout.resultsRows >= 0 && layout.previewRows >= 0)
  }
})

test('boundary rules: the bottom rule yields first, leaving a witnessed TOP-only state', () => {
  // 80x12, no chrome: grant = floor(12×.63) = 7. Two rules need an 8-row grant,
  // so the bottom rule has yielded while the top rule and the full mandatory
  // chrome plus a result row stay painted.
  const topOnly = planHistorySeatLayout(80, 12, 0, false)
  assert.equal(topOnly.grant, 7)
  assert.equal(topOnly.topRule, true, 'the top boundary rule survives')
  assert.equal(topOnly.bottomRule, false, 'the bottom boundary rule yielded first')
  assert.deepEqual([topOnly.header, topOnly.query, topOnly.footer], [true, true, true],
    'the mandatory chrome is untouched by the rule budget')
  assert.ok(topOnly.resultRows >= 1, 'a real result row stays painted')
  assert.ok(topOnly.previewRows >= 1, 'the Preview is not what yielded for the rule')

  // One row narrower: both rules have yielded, still with the mandatory chrome.
  const none = planHistorySeatLayout(80, 11, 0, false)
  assert.equal(none.grant, 6)
  assert.equal(none.topRule, false)
  assert.equal(none.bottomRule, false)
  assert.deepEqual([none.header, none.query, none.footer], [true, true, true])
})

test('boundary rules: they may compress Results/Preview but never to zero rows', () => {
  // The rules really take rows from the body (the allocation matrix above pins
  // the pre-D15 vs D15 numbers, e.g. 200x60 preview 23 -> 21), yet a real result
  // row and a real Preview content row always survive them.
  for (const [rows, chrome] of [[24, 2], [30, 0], [40, 2], [50, 0], [60, 2]] as const) {
    const layout = planHistorySeatLayout(100, rows, chrome, false)
    if (layout.topRule || layout.bottomRule) {
      assert.ok(layout.resultRows >= 1, `${rows}x${chrome}: a result row survives the rules`)
      assert.ok(layout.previewRows >= 1, `${rows}x${chrome}: a Preview content row survives the rules`)
    }
  }
  // At the exact boundary the budget removes a rule rather than zeroing the
  // Preview: 80x12 -> grant 7 -> top only (the bottom rule is removed first)
  // while >=1 result row and >=1 Preview row stay painted.
  const topOnly = planHistorySeatLayout(80, 12, 0, false)
  assert.equal(topOnly.topRule, true)
  assert.equal(topOnly.bottomRule, false)
  assert.ok(topOnly.resultRows >= 1 && topOnly.previewRows >= 1,
    'removing the bottom rule is what protects the one-row Preview floor')
})

test('history preview mapping: tabs, spaces, CJK, combining marks, emoji, hard breaks and controls survive byte for byte', () => {
  const slice = (source: string, width: number, anchor: [number, number], focus: [number, number]): string | undefined => {
    const layout = buildSourceTextVisualLayout(source, width)
    const range = sourceTextSelectionRange(layout, { row: anchor[0], col: anchor[1] }, { row: focus[0], col: focus[1] })
    return range === undefined ? undefined : source.slice(range.start, range.end)
  }
  const endOffset = (source: string, width: number, row: number, col: number): number | undefined =>
    sourceTextPointOffset(buildSourceTextVisualLayout(source, width), { row, col }, 'end')
  // Hard breaks keep their original bytes in both directions.
  assert.equal(slice('ab\ncd', 80, [0, 0], [1, 1]), 'ab\ncd')
  assert.equal(slice('ab\ncd', 80, [1, 1], [0, 0]), 'ab\ncd')
  // TAB paints three cells but maps ONE `\t`.
  assert.equal(slice('a\tb', 80, [0, 0], [0, 4]), 'a\tb')
  // Leading/trailing spaces have their own offsets (never trimmed).
  assert.equal(slice('  ab  ', 80, [0, 0], [0, 6]), '  ab  ')
  // CJK / combining marks / emoji are never split mid-grapheme: the cell that
  // carries them maps the WHOLE grapheme.
  assert.equal(slice('中文abc', 80, [0, 0], [0, 2]), '中文')
  assert.equal(endOffset('e\u0301x', 80, 0, 0), 2, 'the combining mark rides the base character')
  assert.equal(endOffset('😀x', 80, 0, 0), 2, 'the astral emoji is one grapheme')
  assert.equal(slice('e\u0301x', 80, [0, 0], [0, 1]), 'e\u0301x')
  // A soft wrap inserts nothing: the wrapped rows are one continuous range.
  assert.equal(slice('abcdef', 3, [0, 0], [1, 0]), 'abcd')
  // ANSI/controls are painted as safe escapes and still map their ORIGINAL
  // single character (never the escape's own bytes).
  assert.equal(slice('a\u001b[31mb', 80, [0, 0], [0, 4]), 'a\u001b')
  assert.equal(endOffset('a\u001b[31mb', 80, 0, 0), 1, 'plain text maps one character')
  assert.equal(slice('a\u0000b', 80, [0, 0], [0, 4]), 'a\u0000')
  assert.equal(endOffset('a\u0000b', 80, 0, 0), 1, 'a NUL maps one source character')
})

// ── vertical presentation and navigation ────────────────────────────────────

test('panel: the vertical presentation keeps the header, query, counter, list, divider, Preview and metadata inside the grant', async () => {
  const entries = [
    ...Array.from({ length: 8 }, (_, index) => row(`entry ${index}`, 25 - index, '/a', `id-${index}`)),
    row('long prompt first line\nsecond line\nthird line', 1, '/work/a', 'long'),
  ]
  const { panel } = makePanel(entries, { sessionId: 'ses_a' })
  panel.start()
  const raw = await renderUntil(panel, 120, lines =>
    lines.some(line => line.includes('Results · 9 shown'))
    && lines.some(line => line.includes('Enter use'))
    && lines.some(line => line.includes('entry 0')), 'the ready page')
  const lines = plain(raw)
  assert.ok(internalDividerRow(lines) > 0, 'the Results/Preview divider is painted')
  assert.ok(/^─+$/u.test(lines[0]!.trim()), 'the Owner-decision D15 top boundary rule is the first row')
  assert.ok(/^─+$/u.test(lines.at(-1)!.trim()), 'the D15 bottom boundary rule is the last row')
  assert.ok(lines[1]!.includes('Input History'), 'the header follows the top boundary rule')
  assert.ok(lines[2]!.includes('Search: '), 'the query row follows')
  assert.ok(lines.some(line => line.includes('Results · 9 shown')), 'the counter is painted')
  assert.ok(lines.some(line => line.includes('Preview ')), 'the Preview heading is painted')
  assert.ok(lines.some(line => line.includes('Scope: session')), 'the metadata row is painted')
  assert.ok(lines.some(line => line.includes('Enter use · Tab scope') && line.includes('Esc cancel')),
    'the footer hint is painted')
  assert.equal(lines.filter(line => /entry \d+/.test(line)).length, 6,
    'the list window (5 result rows) plus the one Preview content row for the selected entry')
  assert.ok(lines.length <= 18, `the render must stay within the grant (got ${lines.length})`)
  for (const line of raw) assert.ok(visibleWidthOf(line) <= 120, `line exceeds the width: ${JSON.stringify(line)}`)
})

test('panel: F2 toggles the 63%/80% presentation and the render grows', async () => {
  const entries = Array.from({ length: 8 }, (_, index) => row(`entry ${index}`, 30 - index, '/a', `id-${index}`))
  const { panel } = makePanel(entries)
  panel.start()
  await renderUntil(panel, 100, lines => lines.some(line => line.includes('Results · 8 shown')), 'the ready page')
  const normal = panel.render(100)
  assert.equal(panel.isExpanded(), false)
  panel.handleInput('\x1bOQ') // F2
  assert.equal(panel.isExpanded(), true)
  const expanded = panel.render(100)
  assert.ok(expanded.length > normal.length, 'the expanded presentation must grant more rows')
  assert.ok(plain(expanded).find(line => line.includes('Input History'))!.includes('F2 collapse'), 'the header advertises the toggle')
  panel.handleInput('\x1bOQ')
  assert.equal(panel.isExpanded(), false)
})

test('panel: a NEW selected result resets the Preview to its top, a repaint of the SAME one keeps the scroll', async () => {
  const prompt = Array.from({ length: 40 }, (_, index) => `source line ${index}`).join('\n')
  const { panel } = makePanel([row(prompt, 2, '/a', 'p1'), row('second entry', 1, '/a', 'p2')])
  panel.start()
  await renderUntil(panel, 100, lines =>
    lines.some(line => line.includes('Enter use')) && lines.some(line => line.includes('source line 0')),
  'the exact long body')
  panel.render(100)
  panel.handleInput('\x1b[1;3B')
  panel.render(100)
  const headingOf = (): string => plain(panel.render(100)).find(line => line.includes('Preview ')) ?? ''
  const scrolled = headingOf()
  assert.ok(scrolled.includes('rows 2-'), scrolled)
  // A repaint of the SAME result keeps the anchor.
  assert.equal(headingOf(), scrolled)
  // A NEW selection resets it.
  panel.handleInput('\x1b[B')
  panel.render(100)
  assert.ok(headingOf().includes('rows 1-'), 'a new selected result starts the Preview at the top')
})

test('panel: the selection viewport FOLLOWS the cursor and PgUp/PgDn page by the PAINTED row count', async () => {
  const entries = Array.from({ length: 12 }, (_, index) => row(`entry ${index}`, 60 - index, '/a', `id-${index}`))
  const { panel } = makePanel(entries, { geometry: seatGeometry(100, 30) })
  panel.start()
  const lines = plain(await renderUntil(panel, 100, rows =>
    rows.some(line => line.includes('Results · 12 shown')) && rows.some(line => line.startsWith('> ')),
  'the ready page'))
  const dividerRow = internalDividerRow(lines)
  const selected = lines.findIndex(line => line.startsWith('> '))
  // Only the LIST region rows (above the divider) are results: the Preview
  // paints the selected entry's own text too.
  const visible = lines.slice(0, dividerRow).filter(line => /entry \d+/.test(line)).length
  assert.ok(selected > 0 && visible > 1, `the list must paint a multi-row window:\n${lines.join('\n')}`)
  panel.handleInput('\x1b[6~') // PageDown
  assert.equal(panel.selected()?.content, `entry ${visible}`)
  const scrolled = plain(panel.render(100))
  assert.ok(scrolled.some(line => line.startsWith('> ') && line.includes(`entry ${visible}`)),
    'the selected row must stay inside the viewport')
  assert.ok(!scrolled.some(line => line.includes('entry 0')), 'the window scrolled past the head')
  panel.handleInput('\x1b[5~') // PageUp
  assert.equal(panel.selected()?.content, 'entry 0')
})

test('panel: Enter with NO match and with an UNPAINTED row is a no-op', async () => {
  const empty = makePanel([])
  empty.panel.start()
  await renderUntil(empty.panel, 100, lines => lines.some(line => line.includes('No matches')), 'the empty page')
  empty.panel.handleInput('\r')
  assert.equal(empty.accepted(), undefined, 'a zero-match Enter accepts nothing')

  // A selected row that the last frame could NOT paint is never accepted.
  const entries = Array.from({ length: 8 }, (_, index) => row(`entry ${index}`, 8 - index, '/a', `id-${index}`))
  const harness = makePanel(entries)
  harness.panel.start()
  await renderUntil(harness.panel, 100, lines => lines.some(line => line.includes('Results · 8 shown')), 'the ready page')
  harness.panel.render(100) // paints the head only
  for (let step = 0; step < 6; step += 1) harness.panel.handleInput('\x1b[B')
  assert.equal(harness.panel.selected()?.content, 'entry 6')
  harness.panel.handleInput('\r')
  assert.equal(harness.accepted(), undefined, 'an unpainted selection must not be accepted')
  await renderUntil(harness.panel, 100, lines =>
    lines.some(line => line.startsWith('> ') && line.includes('entry 6'))
    && lines.some(line => line.includes('Enter use')),
  'the painted exact selection')
  harness.panel.handleInput('\r')
  assert.deepEqual(harness.accepted(), { id: 'ses_remote\u0000id-6', content: 'entry 6' },
    'after the paint the same Enter accepts the selected identity')
  assert.equal(harness.closed(), 0)
})

test('panel: Esc and Ctrl+C cancel without accepting', async () => {
  const entries = [row('entry', 1)]
  const esc = makePanel(entries)
  esc.panel.start()
  await renderUntil(esc.panel, 100, lines => lines.some(line => line.includes('entry')), 'the ready page')
  esc.panel.handleInput('\x1b')
  assert.equal(esc.closed(), 1)
  assert.equal(esc.accepted(), undefined)

  const ctrlC = makePanel(entries)
  ctrlC.panel.start()
  await renderUntil(ctrlC.panel, 100, lines => lines.some(line => line.includes('entry')), 'the ready page')
  ctrlC.panel.handleInput('\x03')
  assert.equal(ctrlC.closed(), 1)
  assert.equal(ctrlC.accepted(), undefined)
})

// ── Copy All / pointer capability / Preview scroll ──────────────────────────

test('panel: the pointer capability refuses every event when it is disabled (regular main screen)', async () => {
  const { panel } = makePanel([row('alpha', 1, '/a', 'a')]) // pointerEnabled defaults to false
  panel.start()
  await renderUntil(panel, 100, lines => lines.some(line => line.includes('alpha')), 'the ready page')
  const height = panel.render(100).length
  assert.equal(panel.handleMouse(historyPointer('press', 4, 3, 100, height)), undefined,
    'a disabled pointer capability handles nothing')
  assert.equal(panel.handleMouse(historyPointer('click', 4, 3, 100, height)), undefined)
})

test('a release outside the painted Preview cancels the drag (no copy, no surviving anchor)', async () => {
  const { panel, copied } = makePanel([row('abc\ndef', 1, '/a', 'p')], {
    geometry: seatGeometry(100, 30, 2),
    pointerEnabled: () => true,
  })
  panel.start()
  await renderUntil(panel, 100, lines =>
    lines.some(line => line.includes('Copy All [Alt+C]'))
    && lines.some(line => line.includes('Use Selected [Enter]')),
  'the exact fullscreen body')
  const painted = plain(panel.render(100))
  const height = painted.length
  const contentRow = painted.findIndex(line => line.includes('Preview ')) + 1
  const event = (
    type: 'press' | 'drag' | 'release',
    x: number,
    y: number,
    width = 100,
    eventHeight = height,
  ): import('@xmoon76/pi-tui').TuiMouseEvent => ({
    type, button: 'left', x, y, screenX: x, screenY: y, width, height: eventHeight,
    shift: false, alt: false, ctrl: false,
  })
  panel.handleMouse(event('press', 0, contentRow))
  panel.handleMouse(event('drag', 2, contentRow + 1))
  // The release lands OUTSIDE the painted rows: safely CANCEL.
  panel.handleMouse(event('release', 2, height + 5))
  assert.deepEqual(copied, [], 'an out-of-frame release copies nothing')
  // The cancelled gesture cannot be extended or resurrected…
  panel.handleMouse(event('drag', 3, contentRow))
  assert.deepEqual(copied, [], 'a motion-only drag after the cancel copies nothing')
  panel.handleMouse(event('release', 3, contentRow))
  assert.deepEqual(copied, [], 'a later release of the cancelled gesture copies nothing')
  // Releasing onto the result list cannot turn a Preview drag into a copy.
  const listRow = painted.findIndex(line => line.startsWith('> '))
  assert.ok(listRow >= 0)
  panel.handleMouse(event('press', 0, contentRow))
  panel.handleMouse(event('drag', 2, contentRow + 1))
  panel.handleMouse(event('drag', 5, listRow))
  panel.handleMouse(event('release', 5, listRow))
  assert.deepEqual(copied, [])
  panel.handleMouse(event('release', 2, contentRow + 1))
  assert.deepEqual(copied, [])
  // …nor can a release on a DIFFERENT painted region (the metadata row).
  panel.handleMouse(event('press', 0, contentRow))
  panel.handleMouse(event('drag', 2, contentRow + 1))
  panel.handleMouse(event('release', 2, height - 1))
  assert.deepEqual(copied, [], 'a release outside the painted Preview cancels too')
  // A query that commits while the drag is live re-anchors the page: its
  // release is stale and cancels.
  copied.length = 0
  panel.handleMouse(event('press', 0, contentRow))
  panel.handleMouse(event('drag', 2, contentRow + 1))
  panel.handleInput('x')
  await vi.advanceTimersByTimeAsync(1) // the debounced search commits (a new generation)
  panel.render(100) // an async repaint at the SAME size
  panel.handleMouse(event('release', 2, contentRow + 1))
  assert.deepEqual(copied, [], 'a release of a gesture the async repaint invalidated copies nothing')
  await renderUntil(panel, 100, lines => lines.some(line => line.includes('Copy All [Alt+C]')),
    'the exact body after the query commit')
  // A width change between press and release cancels as well.
  const tall = panel.render(100).length
  panel.handleMouse(event('press', 0, contentRow))
  panel.handleMouse(event('drag', 2, contentRow + 1))
  panel.render(70) // rewrap: every painted cell moved
  panel.handleMouse(event('release', 2, contentRow + 1, 70, tall))
  assert.deepEqual(copied, [], 'a release against a frame whose width moved cancels')
  // …and the next REAL press+drag still works (row 0 col 0 → row 1 col 0).
  panel.render(100)
  panel.handleMouse(event('press', 0, contentRow))
  panel.handleMouse(event('drag', 0, contentRow + 1))
  panel.handleMouse(event('release', 0, contentRow + 1))
  assert.deepEqual(copied, ['abc\nd'], 'a fresh gesture still copies its own range')
})

test('Copy All of a 2000-line prompt is the whole original source, and the Preview reaches its last row', async () => {
  const huge = Array.from({ length: 2000 }, (_, index) => `line ${index}`).join('\n')
  const { panel, copied } = makePanel([
    row('other entry', 2, '/a', 'other'),
    row(huge, 1, '/a', 'huge'),
  ], { geometry: seatGeometry(100, 30, 2) })
  panel.start()
  await renderUntil(panel, 100, lines => lines.some(line => line.includes('other entry')), 'the initial page')
  panel.handleInput('\x1b[A') // select the last result
  const head = plain(await renderUntil(panel, 100, lines =>
    lines.some(line => line.includes('line 0'))
    && lines.some(line => line.includes('/2000'))
    && lines.some(line => line.includes('Enter use')),
  'the huge exact body'))
  assert.ok(head.some(line => line.includes('line 0')))
  assert.ok(head.some(line => line.includes('/2000')))
  panel.handleInput('\x1bc') // Alt+C
  assert.deepEqual(copied, [huge], 'Copy All equals the entire original source, byte for byte')
  panel.handleInput('\x1b[1;3F') // Alt+End
  const lines = plain(panel.render(100))
  assert.ok(lines.some(line => line.includes('line 1999')), `the Preview reaches the last source row:\n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.includes('… more')), 'no truncation marker is ever painted')
  assert.equal(panel.selected()?.id, 'ses_remote\u0000huge', 'Preview navigation never changes the result selection')
})

test('currentness: the pointer and acceptance entries refuse a stale subject', async () => {
  let current = true
  const { panel, accepted, copied, closed } = makePanel([row('alpha prompt', 1, '/a', 'id-a')], {
    geometry: seatGeometry(100, 30, 2),
    pointerEnabled: () => true,
    tenantIsCurrent: () => current,
  })
  panel.start()
  await renderUntil(panel, 100, lines =>
    lines.some(line => line.includes('Use Selected [Enter]'))
    && lines.some(line => line.includes('Copy All [Alt+C]')),
  'the exact fullscreen body')
  const painted = plain(panel.render(100))
  const height = painted.length
  const contentRow = painted.findIndex(line => line.includes('Preview ')) + 1
  assert.equal(panel.canAccept(), true, 'the live subject may accept')
  current = false
  assert.equal(panel.canAccept(), false, 'a stale subject may not accept')
  panel.handleInput('\r')
  assert.equal(accepted(), undefined, 'a stale Enter is inert')
  panel.handleInput('\x1bc') // Alt+C
  assert.deepEqual(copied, [], 'a stale Copy All copies nothing')
  assert.equal(panel.handleMouse(historyPointer('press', 4, contentRow, 100, height)), undefined,
    'the pointer entry refuses a stale subject')
  assert.equal(closed(), 0, 'refusing an action never closes the panel by itself')
})

test('a resize keeps the Preview on the same SOURCE text (real re-wrap, ASCII and CJK)', async () => {
  // Each source LINE is 80 cells: it paints ONE visual row at 100 columns and
  // TWO at 40, so a raw visual-row anchor would land on a different passage.
  const ascii = (index: number): string => `L${String(index).padStart(2, '0')}${'-'.repeat(77)}`
  let columns = 100
  const { panel } = makePanel([row(Array.from({ length: 40 }, (_, index) => ascii(index)).join('\n'), 1, '/a', 'p')], {
    geometry: { columns: () => columns, rows: () => 30, chromeRows: () => 2 },
  })
  panel.start()
  await renderUntil(panel, 100, lines => lines.some(line => line.includes('Enter use')), 'the exact body')
  const firstPreviewRow = (): string => {
    const lines = plain(panel.render(columns))
    const heading = lines.findIndex(line => line.includes('Preview '))
    return lines[heading + 1] ?? ''
  }
  panel.render(100)
  assert.equal(firstPreviewRow(), ascii(0), 'the Preview starts at the first source line')
  for (let step = 0; step < 10; step += 1) panel.handleInput('\x1b[1;3B') // Alt+Down
  assert.equal(firstPreviewRow(), ascii(10), 'ten source rows down at 100 columns')
  columns = 40
  assert.equal(firstPreviewRow(), ascii(10).slice(0, 40),
    'after the re-wrap the SAME source line is at the top (not the same visual row number)')
  columns = 100
  assert.equal(firstPreviewRow(), ascii(10),
    'growing back re-derives the same source row from the anchor')

  // CJK: 60 double-width chars wrap at 50 chars (100 cells) and 20 chars
  // (40 cells) per row, so each source line is 2 rows then 3.
  const cjk = (index: number): string => `${String(index).padStart(2, '0')}${'中文行'.repeat(20)}`
  let cjkColumns = 100
  const { panel: cjkPanel } = makePanel([row(Array.from({ length: 20 }, (_, index) => cjk(index)).join('\n'), 1, '/a', 'p2')], {
    geometry: { columns: () => cjkColumns, rows: () => 30, chromeRows: () => 2 },
  })
  cjkPanel.start()
  await renderUntil(cjkPanel, 100, lines => lines.some(line => line.includes('Enter use')), 'the exact cjk body')
  const cjkFirstRow = (): string => {
    const lines = plain(cjkPanel.render(cjkColumns))
    const heading = lines.findIndex(line => line.includes('Preview '))
    return lines[heading + 1] ?? ''
  }
  cjkPanel.render(100)
  for (let step = 0; step < 10; step += 1) cjkPanel.handleInput('\x1b[1;3B') // 5 source lines = 10 rows
  const head = cjkFirstRow()
  // The row must be a REAL prefix of the anchored source line (never of the line
  // a raw visual-row reuse would have landed on).
  assert.ok(head.length >= 10 && cjk(5).startsWith(head),
    `the anchored CJK line must be at the top:\n${JSON.stringify(head)}`)
  assert.ok(!cjk(2).startsWith(head), 'the raw visual row would have shown another source line')
  cjkColumns = 40
  const wrapped = cjkFirstRow()
  assert.ok(wrapped.length >= 10 && cjk(5).startsWith(wrapped),
    `the CJK re-wrap keeps the same source line at the top:\n${JSON.stringify(wrapped)}`)
  assert.ok(!cjk(2).startsWith(wrapped), 'the re-wrap never jumps to another source line')
  assert.ok(wrapped.length < head.length, 'the narrower wrap really shortens the painted row')
})

// ── frozen design-language roles and responsive presentation ────────────────

test('visual: identity / active scope / selected row / counter / metadata carry the frozen role tokens', async () => {
  const { panel } = makePanel([
    row('alpha prompt', 3, '/work/a', 'a'),
    row('beta prompt', 2, '/work/b', 'b'),
  ], {
    sessionId: 'ses_a',
    directory: { available: true, cwd: '/work/a' },
  })
  panel.start()
  const raw = await renderUntil(panel, 100, lines =>
    lines.some(line => line.includes('Results · 2 shown'))
    && lines.some(line => line.includes('Enter use'))
    && lines.some(line => line.includes('alpha prompt')),
  'the ready page')

  const borderOpen = color.border('\u0000').split('\u0000')[0]!
  assert.ok(raw[0]!.startsWith(`${borderOpen}─`), 'the D15 top boundary rule is the first row')
  assert.ok(raw.at(-1)!.startsWith(`${borderOpen}─`), 'the D15 bottom boundary rule is the last row')
  const header = raw[1]!
  assert.ok(header.startsWith(color.textStrong(' Input History ')), `identity is bold textStrong:\n${header}`)
  assert.ok(header.includes(color.textStrong('[Current Session]', 'primary')), `the active scope is bold primary:\n${header}`)
  assert.ok(header.includes(color.textDim('Current Directory')), 'the inactive scopes are textDim')
  assert.equal(plain([header])[0]!.split('[').length - 1, 1, 'exactly ONE bracketed active scope per header')
  assert.ok(raw[2]!.includes(color.textDim('Search: ')), 'the query label is textDim')
  assert.ok(raw.some(line => line.includes(color.textDim('Results · ')) && line.includes(color.textMuted('2 shown'))),
    'the counter splits its label and count tokens')

  const selectedRow = raw.find(line => line.startsWith(color.primary('> ')))
  assert.ok(selectedRow !== undefined, 'the selected row opens with a primary `> ` gutter')
  assert.ok(selectedRow.includes(color.textStrong('alpha prompt')), 'the selected prompt is bold textStrong')
  assert.ok(selectedRow.includes(color.textDim(`${formatRelativeAge(3).padStart(3)} `)), 'the age stays textDim, never bolded with the row')
  const dimOpen = color.textDim('\u0000').split('\u0000')[0]!
  const metaLine = raw.find(line => plain([line])[0]!.startsWith('  Scope: session'))!
  assert.ok(metaLine.startsWith(`${dimOpen}  Scope: session`), 'the metadata facts are textDim')
  assert.ok(raw.some(line => line.includes(color.textMuted('F2 expand'))), 'the F2 hint is textMuted')
})

test('action bar: fixed order with Esc last, whole-segment drops, never a partial word', async () => {
  const { panel } = makePanel([row('alpha', 1, '/work/a', 'a')])
  panel.start()
  await renderUntil(panel, 120, lines =>
    lines.some(line => line.includes('Enter use')) && lines.some(line => line.includes('Alt+C copy')),
  'the exact body')

  const wide = plain(panel.render(120)).find(line => line.includes('Esc cancel'))!
  assert.equal(wide.trimEnd(),
    'Enter use · Tab scope · ↑/↓ results · Alt+↑/↓ preview · Alt+C copy · F2 expand · Esc cancel')

  const mid = plain(panel.render(80)).find(line => line.includes('Esc cancel'))!
  assert.ok(mid.includes('↑/↓') && !mid.includes('↑/↓ results'), `the short form is compacted whole:\n${mid}`)
  assert.ok(mid.trimEnd().endsWith('Esc cancel'), 'Esc stays last')

  const narrow = plain(panel.render(44)).find(line => line.includes('Esc cancel'))!
  assert.ok(narrow.trimEnd().endsWith('Esc cancel'), `Esc survives and stays last:\n${narrow}`)
  assert.ok(!narrow.includes('…'), 'a dropped segment is never a partial word')
  assert.ok(!narrow.includes('· ·') && !narrow.includes('·  ') && !narrow.trimEnd().endsWith('·'), 'no dangling separator')
})

test('narrow: the F2 hint is removed whole and the scope tabs use the short forms', async () => {
  const { panel } = makePanel([row('alpha', 1, '/work/a', 'a')], {
    sessionId: 'ses_a',
    directory: { available: true, cwd: '/work/a' },
  })
  panel.start()
  const raw = await renderUntil(panel, 44, lines => lines.some(line => line.includes('Input History')), 'the header')
  const header = plain(raw).find(line => line.includes('Input History'))!
  assert.ok(header.includes('Input History'), header)
  assert.ok(header.includes('[Session]'), `the narrow header uses the short scope label:\n${header}`)
  assert.ok(!header.includes('F2'), `the F2 hint is removed whole, never a partial F2 label:\n${header}`)
  assert.ok(!header.includes('exp'), header)
})

test('placeholders: a no-match is textDim and a failed load paints its word error', async () => {
  const empty = makePanel([])
  empty.panel.start()
  const emptyRaw = await renderUntil(empty.panel, 100, lines => lines.some(line => line.includes('No matches')),
    'initial empty history')
  assert.ok(emptyRaw.some(line => line.startsWith(color.textDim('  No matches'))),
    `an empty page is a textDim placeholder:\n${plain(emptyRaw).join('\n')}`)

  const failing = makePanel([row('never', 1, '/a', 'x')])
  failing.port.failures = 1
  failing.panel.start()
  const failedRaw = await renderUntil(failing.panel, 100, lines =>
    lines.some(line => line.includes('History request failed')),
  'failed-load placeholder')
  assert.ok(failedRaw.some(line => line.startsWith(color.error('  History request failed'))),
    `a failed load paints its word error:\n${plain(failedRaw).join('\n')}`)
  assert.ok(!failedRaw.some(line => line.startsWith(color.textDim('  History request failed'))),
    'a failure is never painted as a calm placeholder')
})

test('matrix: the seat never overflows 200x50 / 80x10 / 44x20 and keeps the action bar last', async () => {
  for (const [columns, rows] of [[200, 50], [80, 10], [44, 20]] as const) {
    const { panel } = makePanel([row('alpha prompt with a much longer body than the row', 3, '/work/a', 'a')], {
      sessionId: 'ses_a',
      geometry: { columns: () => columns, rows: () => rows, chromeRows: () => 0 },
    })
    panel.start()
    const raw = await renderUntil(panel, columns, lines =>
      lines.some(line => line.includes('alpha'))
      && lines.some(line => line.includes('Enter use')),
    `${columns}x${rows} ready page`)
    for (const line of raw) {
      assert.ok(visibleWidthOf(line) <= columns, `${columns}x${rows}: a row exceeds the frame: ${JSON.stringify(line)}`)
    }
    const layout = planHistorySeatLayout(columns, rows, 0, false)
    if (layout.grant >= 3) {
      const plainLines = plain(raw)
      const last = plainLines[plainLines.length - 1]!
      if (layout.bottomRule) {
        assert.ok(/^─+$/u.test(last.trim()), `${columns}x${rows}: the D15 bottom rule is the last row:\n${last}`)
      }
      const actionBar = layout.bottomRule ? plainLines[plainLines.length - 2]! : last
      assert.ok(actionBar.includes('use') && actionBar.includes('cancel'),
        `${columns}x${rows}: the action bar is the last CONTENT row:\n${actionBar}`)
    }
  }
})

test('degenerate width: a frame below the frozen matrix never overflows', async () => {
  const { panel } = makePanel([row('alpha prompt', 1, '/work/a', 'a')], {
    sessionId: 'ses_a',
    geometry: { columns: () => 12, rows: () => 20, chromeRows: () => 0 },
  })
  panel.start()
  const raw = await renderUntil(panel, 12, lines => lines.length > 0, 'the degenerate frame')
  for (const line of raw) {
    assert.ok(visibleWidthOf(line) <= 12, `a degenerate-width row exceeds the frame: ${JSON.stringify(line)}`)
  }
})

// ── theme: dark / light / custom ─────────────────────────────────────────────

test('theme: dark/light/custom resolve the frozen role tokens live and never overflow', async () => {
  const { panel } = makePanel([row('alpha prompt', 3, '/work/a', 'a')], { sessionId: 'ses_a' })
  panel.start()
  await renderUntil(panel, 100, lines =>
    lines.some(line => line.includes('Results · 1 shown'))
    && lines.some(line => line.includes('Enter use')),
  'the ready page')
  const custom: ColorPalette = {
    ...darkColors,
    primary: '#123456',
    textStrong: '#abcdef',
    textDim: '#111111',
    textMuted: '#222222',
    border: '#333333',
    error: '#ff0000',
  }
  const cases: Array<{ name: string; apply: () => void; cursorAnsi?: string }> = [
    { name: 'dark', apply: () => setTheme('dark') },
    { name: 'light', apply: () => setTheme('light') },
    // 0x12,0x34,0x56 → the truecolor SGR the custom primary must really emit.
    { name: 'custom', apply: () => setTheme('custom', custom), cursorAnsi: '\x1b[38;2;18;52;86m' },
  ]
  try {
    for (const themeCase of cases) {
      themeCase.apply()
      const raw = panel.render(100)
      const header = raw.find(line => line.includes('Input History'))!
      assert.ok(header.startsWith(color.textStrong(' Input History ')),
        `${themeCase.name}: identity is bold textStrong`)
      assert.ok(header.includes(color.textStrong('[Current Session]', 'primary')),
        `${themeCase.name}: the active scope is bold primary`)
      const selected = raw.find(line => line.startsWith(color.primary('> ')))
      assert.ok(selected !== undefined && selected.includes(color.textStrong('alpha prompt')),
        `${themeCase.name}: the selected row uses the live primary cursor + bold textStrong label`)
      assert.ok(raw.some(line => line.includes(color.textMuted('F2 expand'))),
        `${themeCase.name}: the F2 hint is textMuted`)
      assert.ok(raw.some(line => line.includes(color.textDim('Results · ')) && line.includes(color.textMuted('1 shown'))),
        `${themeCase.name}: the counter splits its tokens`)
      if (themeCase.cursorAnsi !== undefined) {
        assert.ok(selected!.includes(themeCase.cursorAnsi),
          `${themeCase.name}: the custom palette's primary really reaches the cursor (no cached ink)`)
      }
      for (const line of raw) {
        assert.ok(visibleWidthOf(line) <= 100, `${themeCase.name}: a row exceeds the frame`)
      }
    }
  } finally {
    setTheme('dark')
  }
})

// ── Fullscreen pointer actions and hit-map admission ────────────────────────

test('panel: the Fullscreen footer Scope/Expand/Cancel spans run the ORIGINAL seat transitions', async () => {
  const { panel, closed } = makePanel([row('alpha prompt', 1, '/a', 'id-a')], {
    sessionId: 'ses_a',
    geometry: seatGeometry(120, 40, 2),
    pointerEnabled: () => true,
  })
  panel.start()
  const lines = plain(await renderUntil(panel, 120, rows =>
    rows.some(line => line.includes('Use Selected [Enter]'))
    && rows.some(line => line.includes('alpha prompt')),
  'the exact fullscreen page'))
  const footerRow = footerRowOf(lines)
  assert.ok(footerRow >= 0, `the fullscreen footer paints its actions:\n${lines.join('\n')}`)
  const footer = lines[footerRow]!
  assert.ok(footer.includes('Scope [Tab]') && footer.includes('Expand [F2]'), footer)
  const rawFooter = panel.render(120)[footerRow]!
  assert.ok(rawFooter.includes(color.primary('Scope [Tab]'))
    && rawFooter.includes(color.primary('Expand [F2]'))
    && rawFooter.includes(color.primary('Cancel [Esc]')),
  `the Footer affordances keep Role 14 primary ink: ${JSON.stringify(rawFooter)}`)
  assert.ok(!footer.includes('Use [Enter]') && !footer.includes('Copy All [Alt+C]'),
    `the painted heading owns Use/Copy, so the footer adds no duplicate sink:\n${footer}`)
  const clickFooter = (text: string): boolean => {
    const painted = panel.render(120)
    const frame = plain(painted)
    const height = painted.length
    const row = footerRowOf(frame)
    const col = frame[row]!.indexOf(text)
    assert.ok(row >= 0 && col >= 0, `'${text}' must be painted:\n${frame.join('\n')}`)
    const press = panel.handleMouse(historyPointer('press', col, row, 120, height))
    if (press === undefined) return false
    return panel.handleMouse(historyPointer('click', col, row, 120, height)) !== undefined
  }
  // Scope: changes the seat-local query range, never writes.
  assert.equal(clickFooter('Scope [Tab]'), true)
  await renderUntil(panel, 120, rows =>
    rows.some(line => line.includes('Scope: all'))
    && rows.some(line => line.includes('Use Selected [Enter]')),
  'the all-scope ready page')
  assert.ok(plain(panel.render(120)).some(line => line.includes('Scope: all')), 'the scope really changed')
  // Expand: the LOCAL F2 presentation preference only.
  assert.equal(panel.isExpanded(), false)
  assert.equal(clickFooter('Expand [F2]'), true)
  assert.equal(panel.isExpanded(), true)
  assert.equal(clickFooter('Collapse [F2]'), true)
  assert.equal(panel.isExpanded(), false)
  assert.equal(closed(), 0, 'seat-local actions never close the seat')
  // Cancel: the ONE existing close route.
  assert.equal(clickFooter('Cancel [Esc]'), true)
  assert.equal(closed(), 1)
})

test('scope-tabs: a narrow sessionless header keeps Directory/All, preserves the query and never targets title/gap/F2/clipped text', async () => {
  const entries = [row('alpha prompt', 1, '/a', 'id-a')]
  const directory = { available: true, cwd: '/work/a' } as const
  const h = makePanel(entries, {
    geometry: seatGeometry(44, 20, 2),
    pointerEnabled: () => true,
    directory,
  })
  h.panel.start()
  const initial = plain(await renderUntil(h.panel, 44, rows =>
    rows.some(line => line.includes('alpha prompt')),
  'the initial sessionless page'))
  const headerRow = initial.findIndex(line => line.includes('Input History'))
  assert.ok(headerRow >= 0, `the header must paint:\n${initial.join('\n')}`)
  assert.ok(initial[headerRow]!.includes('[All]') && initial[headerRow]!.includes('Directory'), initial[headerRow]!)
  assert.ok(!initial[headerRow]!.includes('Session'), 'a sessionless History never paints a Session tab')
  h.panel.handleInput('alp')
  await renderUntil(h.panel, 44, rows => rows.some(line => line.includes('alpha prompt')), 'the query result')
  const before = h.port.searchCalls.length
  const height = h.panel.render(44).length
  const click = (label: string): boolean => {
    const frame = plain(h.panel.render(44))
    const row = frame.findIndex(line => line.includes('Input History'))
    const col = frame[row]!.indexOf(label)
    assert.ok(row >= 0 && col >= 0, `'${label}' must paint:\n${frame[row]}`)
    const press = h.panel.handleMouse(historyPointer('press', col, row, 44, height))
    if (press === undefined) return false
    return h.panel.handleMouse(historyPointer('click', col, row, 44, height)) !== undefined
  }
  assert.equal(click('Directory'), true)
  await renderUntil(h.panel, 44, rows =>
    rows.some(line => line.includes('[Directory]'))
    && rows.some(line => line.includes('alpha prompt')),
  'the selected Directory scope')
  assert.deepEqual(h.port.searchCalls.at(-1), {
    scope: 'directory', cwd: '/work/a', query: 'alp', limit: 25,
  })
  assert.equal(h.port.searchCalls.length, before + 1, 'the Directory click started exactly one query-preserving search')
  // The active label is a strict no-op.
  const afterJump = h.port.searchCalls.length
  assert.equal(click('[Directory]'), true)
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(h.port.searchCalls.length, afterJump, 'a same-scope click starts no search')
  // Title/blank/F2 are inert at a comfortable width.
  const wide = makePanel(entries, {
    geometry: seatGeometry(100, 30, 2),
    pointerEnabled: () => true,
    directory,
  })
  wide.panel.start()
  const wideRaw = await renderUntil(wide.panel, 100, rows =>
    rows.some(line => line.includes('Input History'))
    && rows.some(line => line.includes('alpha prompt')),
  'the wide header')
  const wideFrame = plain(wideRaw)
  const wideRow = wideFrame.findIndex(line => line.includes('Input History'))
  const wideHeight = wide.panel.render(100).length
  for (const x of [0, wideFrame[wideRow]!.indexOf('F2 ')]) {
    if (x < 0) continue
    assert.equal(wide.panel.handleMouse(historyPointer('press', x, wideRow, 100, wideHeight)), undefined,
      'title/blank/F2 header cells are inert')
  }
  // A clipped narrow header publishes no hit for the clipped tail.
  const clipped = makePanel(entries, {
    geometry: seatGeometry(30, 20, 2),
    pointerEnabled: () => true,
    directory,
  })
  clipped.panel.start()
  const clippedRaw = await renderUntil(clipped.panel, 30, rows =>
    rows.some(line => line.includes('Input History')),
  'the clipped header')
  const clippedFrame = plain(clippedRaw)
  const clippedRow = clippedFrame.findIndex(line => line.includes('Input History'))
  const clippedHeight = clipped.panel.render(30).length
  assert.equal(clipped.panel.handleMouse(historyPointer('press', 28, clippedRow, 30, clippedHeight)), undefined,
    'a clipped label tail is not a pointer target')
})

test('a Footer Use pressed before an async page replacement never accepts the replacement', async () => {
  const h = makePanel([row('alpha prompt', 1, '/a', 'id-a')], {
    geometry: seatGeometry(44, 20, 2),
    pointerEnabled: () => true,
  })
  h.panel.start()
  const frame = plain(await renderUntil(h.panel, 44, rows =>
    rows.some(line => line.includes('Use [Enter]'))
    && rows.some(line => line.includes('alpha prompt')),
  'the initial fallback page'))
  const footerRow = footerRowOf(frame)
  const col = frame[footerRow]!.indexOf('Use [Enter]')
  assert.ok(footerRow >= 0 && col >= 0, `the Use fallback is painted:\n${frame.join('\n')}`)
  const height = h.panel.render(44).length
  assert.ok(h.panel.handleMouse(historyPointer('press', col, footerRow, 44, height)) !== undefined)
  // The page is replaced under the SAME painted cells before the release.
  h.port.entries = [row('BETA prompt', 2, '/a', 'id-b')]
  h.panel.handleInput('x')
  await renderUntil(h.panel, 44, rows =>
    rows.some(line => line.includes('BETA prompt'))
    && rows.some(line => line.includes('Use [Enter]')),
  'the replaced page')
  h.panel.handleMouse(historyPointer('click', col, footerRow, 44, height))
  assert.equal(h.accepted(), undefined, 'a fallback pressed for A must never accept B')
})
