/**
 * Remote Ctrl+R panel composition: the REAL `createRemoteHistorySeat` owner is
 * driven through a structural `HistorySearchReadPort` and a structural
 * `RemoteHistoryOpenScope`, and the real `HistoryPanel` maps its committed
 * views into the editor-seat presentation. These cases pin the Remote page/body
 * chain (first page plus More append, exact-body readiness, action admission,
 * Retry, Directory availability and async repaint); the PiTui-only pointer
 * contract is the same one the Direct panel suite pins.
 *
 * Evidence level: L3 Remote panel composition over the real seat owner, not a
 * real Host/Gateway wire (that stays with the Host and packed lanes).
 * @module @xmoon76/dsh-pi-tui/history-panel-remote.vitest
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, test, vi } from 'vitest'
import {
  createRemoteHistorySeat,
  type RemoteHistorySeat,
} from '../../src/runtime/history-search-seat.ts'
import type { RemoteHistoryDirectoryState, RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import { RemoteHistorySearchFailedError } from '../../src/runtime/remote/history-search-remote.ts'
import type {
  HistoryReadTextRequest,
  HistoryReadTextResponse,
  HistorySearchItem,
  HistorySearchRequest,
  HistorySearchResponse,
  HistorySessionRecallRequest,
  HistorySessionRecallResponse,
} from '../../src/runtime/remote/pi-tui-history-search-contract.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import {
  HistoryPanel,
  type HistorySeatGeometry,
} from '../../src/tui/panels/history-panel.ts'

const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

function item(id: string, preview: string, text: string, acceptedAt = 1, hasNonText = false): HistorySearchItem {
  return {
    sessionId: 'ses_a',
    messageId: id,
    firstEventSeq: 1,
    acceptedAt,
    effectiveCwd: '/srv/game',
    preview,
    contentLength: text.length,
    contentSha256: sha256(text),
    hasNonText,
  }
}

function geometry(columns: number, rows: number, chromeRows = 2): HistorySeatGeometry {
  return { columns: () => columns, rows: () => rows, chromeRows: () => chromeRows }
}

/** A structural Remote read port with controllable paging, exact text, failure
 *  injection and a hold gate for one async request. */
class FakeReadPort implements HistorySearchReadPort {
  readonly searchCalls: HistorySearchRequest[] = []
  readonly settledSearches: HistorySearchRequest[] = []
  readonly searchSignals: AbortSignal[] = []
  readonly readCalls: HistoryReadTextRequest[] = []
  items: HistorySearchItem[] = []
  pageSize = 2
  generation = 'gen-1'
  /** The next N search calls reject like a typed Host failure. */
  failures = 0
  /** Hold the next search call until `releaseSearch()` is called. */
  holdSearch = false
  /** Hold the next exact-text read until `releaseRead()` is called. */
  holdRead = false
  /** The next N exact-text reads reject like a typed Host failure. */
  failReads = 0
  /** The next N searches answer Host `loading`. */
  loadingSearches = 0
  /** Scripted responses consumed before the generated paged answer. */
  readonly responses: HistorySearchResponse[] = []
  private pendingSearch: (() => void) | undefined
  private pendingRead: (() => void) | undefined
  private readonly texts = new Map<string, string>()

  seed(items: readonly HistorySearchItem[], texts: ReadonlyMap<string, string>): void {
    this.items = [...items]
    for (const [key, value] of texts) this.texts.set(key, value)
  }

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.searchCalls.push(request)
    this.searchSignals.push(signal)
    try {
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      if (this.loadingSearches > 0) {
        this.loadingSearches -= 1
        return { kind: 'loading' }
      }
      if (this.failures > 0) {
        this.failures -= 1
        throw new RemoteHistorySearchFailedError(undefined, 'host search unavailable')
      }
      const scripted = this.responses.shift()
      const offset = request.cursor === undefined ? 0 : Number(request.cursor.slice('cursor-'.length))
      const next = offset + this.pageSize
      const response: HistorySearchResponse = scripted ?? {
        kind: 'ready',
        generation: this.generation,
        items: this.items.slice(offset, next),
        nextCursor: next < this.items.length ? `cursor-${String(next)}` : null,
      }
      if (this.holdSearch) {
        this.holdSearch = false
        // Hold the response from this request even if its abort is ignored.
        await new Promise<void>(resolve => { this.pendingSearch = resolve })
      }
      return response
    } finally {
      this.settledSearches.push(request)
    }
  }

  async readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse> {
    this.readCalls.push(request)
    if (this.holdRead) {
      this.holdRead = false
      await new Promise<void>((resolve) => { this.pendingRead = resolve })
    }
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (this.failReads > 0) {
      this.failReads -= 1
      throw new RemoteHistorySearchFailedError(undefined, 'host text unavailable')
    }
    const text = this.texts.get(`${request.sessionId}\u0000${request.messageId}`)
    if (text === undefined) return { kind: 'unavailable', reason: 'not-found' }
    const chunk = text.slice(request.offset, request.offset + request.limit)
    const nextOffset = request.offset + chunk.length < text.length ? request.offset + chunk.length : null
    return { kind: 'ready', chunk, nextOffset, contentLength: text.length }
  }

  async readSessionRecall(request: HistorySessionRecallRequest, signal: AbortSignal): Promise<HistorySessionRecallResponse> {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    return { kind: 'ready', sessionId: request.sessionId, items: [] }
  }

  releaseSearch(required = true): void {
    const release = this.pendingSearch
    this.pendingSearch = undefined
    if (required) assert.ok(release, 'a real search is pending')
    release?.()
  }

  releaseRead(required = true): void {
    const release = this.pendingRead
    this.pendingRead = undefined
    if (required) assert.ok(release, 'a real body read is pending')
    release?.()
  }
}

/** A structural per-open Host scope: availability and currentness are
 *  controllable, and the seat observes the same subscription the host wires. */
class FakeOpenScope implements RemoteHistoryOpenScope {
  readonly initialScope: 'session' | 'all'
  private directoryState: RemoteHistoryDirectoryState
  private disposed = false
  private current = true
  private readonly listeners = new Set<() => void>()

  constructor(initialScope: 'session' | 'all', directory: RemoteHistoryDirectoryState) {
    this.initialScope = initialScope
    this.directoryState = directory
  }

  directory(): RemoteHistoryDirectoryState {
    return this.directoryState
  }

  isCurrent(): boolean {
    return !this.disposed && this.current
  }

  setCurrent(current: boolean): void {
    this.current = current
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

interface Harness {
  panel: HistoryPanel
  seat: RemoteHistorySeat
  port: FakeReadPort
  scope: FakeOpenScope
  copied: string[]
  accepted: Array<{ id: string; content: string }>
  closed: number
  resultsChanged: number
}

interface HarnessOptions {
  items: Array<{
    id: string
    preview: string
    text: string
    acceptedAt?: number
    hasNonText?: boolean
    cwd?: string | null
  }>
  defaultScope: 'session' | 'all'
  sessionId?: string
  directory?: RemoteHistoryDirectoryState
  pointerEnabled?: () => boolean
  tenantIsCurrent?: () => boolean
  columns?: number
  rows?: number
  initialQuery?: string
  refreshMs?: number
}

const harnesses: Harness[] = []
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(async () => {
  try {
    for (const h of harnesses) {
      h.panel.dispose()
      h.seat.close()
      h.port.releaseSearch(false)
      h.port.releaseRead(false)
    }
    await vi.advanceTimersByTimeAsync(0)
  } finally {
    harnesses.length = 0
    vi.useRealTimers()
  }
})

function makeHarness(options: HarnessOptions): Harness {
  const port = new FakeReadPort()
  const items = options.items.map((entry) => {
    const base = item(entry.id, entry.preview, entry.text, entry.acceptedAt ?? 1, entry.hasNonText === true)
    return entry.cwd === undefined ? base : { ...base, effectiveCwd: entry.cwd }
  })
  port.seed(items, new Map(options.items.map(entry => [`ses_a\u0000${entry.id}`, entry.text])))
  const scope = new FakeOpenScope(options.defaultScope, options.directory ?? { available: false, reason: 'directory-unavailable' })
  const seat = createRemoteHistorySeat({
    read: port,
    diag: QUIET_DIAG,
    sessionId: options.sessionId,
    scope,
    onRetire: () => {},
    debounceMs: 1,
    refreshMs: options.refreshMs ?? 50,
  })
  const copied: string[] = []
  const accepted: Array<{ id: string; content: string }> = []
  const harness: Harness = {
    panel: undefined as unknown as HistoryPanel,
    seat,
    port,
    scope,
    copied,
    accepted,
    closed: 0,
    resultsChanged: 0,
  }
  harness.panel = new HistoryPanel({
    remote: seat,
    defaultScope: options.defaultScope,
    cwd: '/client/cwd',
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    geometry: geometry(options.columns ?? 120, options.rows ?? 40),
    pointerEnabled: options.pointerEnabled ?? (() => false),
    tenantIsCurrent: options.tenantIsCurrent ?? (() => scope.isCurrent()),
    ...(options.initialQuery === undefined ? {} : { initialQuery: options.initialQuery }),
    onAccept: (selection) => { accepted.push(selection) },
    onCopy: (text) => { copied.push(text) },
    onClose: () => { harness.closed += 1 },
    onResultsChanged: () => { harness.resultsChanged += 1 },
  })
  harnesses.push(harness)
  return harness
}

const stripAnsi = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
const plain = (lines: readonly string[]): string[] => lines.map(stripAnsi)

/** The Results/Preview divider row (the D15 seat boundary rules are the first
 *  and last rows). */
const internalDividerRow = (lines: readonly string[]): number =>
  lines.findIndex((line, index) => index > 0 && index < lines.length - 1 && /^─+$/u.test(line.trim()))

// Immediate port results and explicit virtual-clock transitions; never poll a wall clock.
async function renderUntil(
  panel: HistoryPanel,
  width: number,
  predicate: (lines: string[]) => boolean,
  label: string,
): Promise<string[]> {
  await vi.advanceTimersByTimeAsync(0)
  const lines = plain(panel.render(width))
  assert.ok(predicate(lines), label + ': ' + lines.join('\n'))
  return lines
}

function pointer(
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

/** The result labels painted in the LIST region (above the divider). */
function paintedListLabels(lines: readonly string[]): string[] {
  const divider = internalDividerRow(lines)
  const region = divider < 0 ? lines : lines.slice(0, divider)
  return region
    .filter(line => line.startsWith('> ') || line.startsWith('  '))
    .map(line => line.replace(/^ {0,2}/u, '').trim())
}

// ── first page + More append ────────────────────────────────────────────────

test('selecting the loaded tail requests one page, appends in order and clamps when exhausted', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma prompt' },
      { id: 'd', preview: 'delta prompt', text: 'delta prompt' },
      { id: 'e', preview: 'epsilon prompt', text: 'epsilon prompt' },
    ],
    defaultScope: 'session', sessionId: 'ses_a', initialQuery: 'prompt',
  })
  const { panel, port, seat } = harness
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 2 shown')), 'the first page')

  assert.equal(port.searchCalls.length, 1)
  assert.deepEqual(port.searchCalls[0], { scope: 'session', sessionId: 'ses_a', query: 'prompt', limit: 25 })

  port.holdSearch = true
  panel.handleInput('\x1b[B')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b', 'the first Down selects the loaded tail')
  assert.equal(port.searchCalls.length, 2, 'the first Down requests the next page once')
  const pending = await renderUntil(panel, 120, lines => lines.some(line => line.includes('Loading more…')), 'the tail request')
  assert.equal(port.searchCalls[1]?.cursor, 'cursor-2')
  assert.ok(pending.some(line => line.startsWith('> ') && line.includes('beta prompt')))

  panel.handleInput('\x1b[B')
  panel.handleInput('\x1b[6~')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b', 'pending navigation keeps the selected row')
  assert.equal(port.searchCalls.length, 2, 'pending navigation queues no second request')

  port.releaseSearch()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 4 shown')), 'the appended page')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b', 'More keeps the selected identity')
  assert.equal(port.searchCalls.length, 2)

  panel.handleInput('\x1b[B')
  assert.equal(panel.selected()?.id, 'ses_a\u0000c')
  assert.equal(port.searchCalls.length, 2, 'moving inside the appended page requests no More')
  port.holdSearch = true
  panel.handleInput('\x1b[B')
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Loading more…')), 'the second tail request')
  assert.equal(panel.selected()?.id, 'ses_a\u0000d')
  assert.equal(port.searchCalls.length, 3)
  assert.equal(port.searchCalls[2]?.cursor, 'cursor-4')

  port.releaseSearch()
  const exhausted = await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 5 shown')), 'the exhausted page')
  assert.equal(panel.selected()?.id, 'ses_a\u0000d', 'the second append keeps its selected identity')
  assert.deepEqual(seat.view().rows.map(row => row.messageId), ['a', 'b', 'c', 'd', 'e'])
  const labels = paintedListLabels(exhausted)
  for (const label of ['alpha prompt', 'beta prompt', 'gamma prompt', 'delta prompt', 'epsilon prompt']) {
    assert.equal(labels.filter(entry => entry.includes(label)).length, 1, `${label} appears exactly once: ${labels.join(' | ')}`)
  }

  panel.handleInput('\x1b[B')
  assert.equal(panel.selected()?.id, 'ses_a\u0000e', 'Down enters the first row of the appended page')
  assert.equal(port.searchCalls.length, 3, 'moving to the appended row requests no More')
  panel.handleInput('\x1b[B')
  panel.handleInput('\x1b[6~')
  assert.equal(panel.selected()?.id, 'ses_a\u0000e', 'exhausted Down and PageDown stay at the real tail')
  assert.equal(port.searchCalls.length, 3, 'an exhausted list starts no request')
  assert.equal(seat.view().hasMore, false)
  assert.ok(!exhausted.some(line => line.includes('More · PgDn')), 'More disappears on the last page')
})

test('PageDown that crosses visible rows requests More when it first reaches the loaded tail', async () => {
  const harness = makeHarness({
    items: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => ({ id, preview: `${id} prompt`, text: `${id} prompt` })),
    defaultScope: 'all',
  })
  const { panel, port } = harness
  port.pageSize = 5
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 5 shown')), 'the first page')

  port.holdSearch = true
  panel.handleInput('\x1b[6~')
  assert.equal(panel.selected()?.id, 'ses_a\u0000e', 'PageDown selects the loaded tail')
  assert.equal(port.searchCalls.length, 2, 'the first tail arrival requests one page')
  assert.equal(port.searchCalls[1]?.cursor, 'cursor-5')
  panel.handleInput('\x1b[6~')
  assert.equal(port.searchCalls.length, 2, 'repeated PageDown while pending starts no second page')

  port.releaseSearch()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 7 shown')), 'the appended page')
  assert.equal(panel.selected()?.id, 'ses_a\u0000e')
})

test('an upward wrap that changes the selection to the tail requests More, but a no-move upward input does not', async () => {
  const wrapped = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma prompt' },
    ],
    defaultScope: 'all',
  })
  wrapped.panel.start()
  await renderUntil(wrapped.panel, 120, lines => lines.some(line => line.includes('Results · 2 shown')), 'the first page')
  wrapped.port.holdSearch = true
  wrapped.panel.handleInput('\x1b[A')
  assert.equal(wrapped.panel.selected()?.id, 'ses_a\u0000b', 'Up wraps to the loaded tail')
  assert.equal(wrapped.port.searchCalls.length, 2, 'a real upward selection at the tail requests More')
  wrapped.port.releaseSearch()
  await renderUntil(wrapped.panel, 120, lines => lines.some(line => line.includes('Results · 3 shown')), 'the appended page')

  const single = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
    ],
    defaultScope: 'all',
    rows: 10,
  })
  single.port.pageSize = 1
  single.panel.start()
  await renderUntil(single.panel, 120,
    lines => lines.some(line => line.includes('alpha prompt')) && lines.some(line => line.includes('More · PgDn')),
    'the single loaded row')
  assert.equal(single.port.searchCalls.length, 1, 'initial automatic selection requests no More')
  single.panel.handleInput('\x1b[A')
  assert.equal(single.panel.selected()?.id, 'ses_a\u0000a')
  assert.equal(single.port.searchCalls.length, 1, 'a no-move upward input requests no More')
  single.port.holdSearch = true
  single.panel.handleInput('\x1b[B')
  assert.equal(single.port.searchCalls.length, 2, 'an explicit Down on the single loaded tail requests More')
  single.port.releaseSearch()
  await renderUntil(single.panel, 120, () => single.seat.view().rows.length === 2, 'the appended row')
  assert.equal(single.seat.view().rows.length, 2)
})

test('reaching the visible viewport bottom before the loaded tail requests no More', async () => {
  const harness = makeHarness({
    items: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map(id => ({ id, preview: `${id} prompt`, text: `${id} prompt` })),
    defaultScope: 'all',
    rows: 10,
  })
  const { panel, port, seat } = harness
  port.pageSize = 8
  panel.start()
  const first = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('a prompt')) && lines.some(line => line.includes('More · PgDn')),
    'the first page')
  assert.equal(paintedListLabels(first).filter(line => line.includes('prompt')).length, 1, 'the short viewport paints one result row')
  panel.handleInput('\x1b[B')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b', 'Down reaches the visible bottom')
  assert.notEqual(panel.selected()?.id, seat.view().rows.at(-1)?.id, 'the visible bottom is not the loaded tail')
  assert.equal(port.searchCalls.length, 1, 'the visible bottom requests no More')
})

test('the painted More button loads the next page through the same seat action', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma prompt' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
  })
  const { panel, port } = harness
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 2 shown')), 'the first page')
  // Wait for the selected row's body/settle so the pressed frame is current.
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Copy All [Alt+C]')), 'the exact body')
  const frame = plain(panel.render(120))
  const height = panel.render(120).length
  const footerRow = frame.findLastIndex(line => line.includes('Cancel [Esc]'))
  const moreCol = frame[footerRow]?.indexOf('More · PgDn') ?? -1
  assert.ok(footerRow >= 0 && moreCol >= 0, `the More footer span must paint:\n${frame.join('\n')}`)
  port.holdSearch = true
  assert.ok(panel.handleMouse(pointer('press', moreCol, footerRow, 120, height)) !== undefined)
  assert.ok(panel.handleMouse(pointer('click', moreCol, footerRow, 120, height)) !== undefined)
  await renderUntil(panel, 120, () => port.searchCalls.length === 2, 'the pointer More request')
  assert.equal(panel.selected()?.id, 'ses_a\u0000a', 'More keeps the painted selection')
  // A real result-row click while More is pending must be refused by the ONE
  // owner and leave the painted row/Preview anchor untouched.
  const pendingFrame = plain(panel.render(120))
  const betaRow = pendingFrame.findIndex(line => line.includes('beta prompt'))
  assert.ok(betaRow >= 0, `the second painted row must be available:\n${pendingFrame.join('\n')}`)
  panel.handleMouse(pointer('press', 5, betaRow, 120, pendingFrame.length))
  panel.handleMouse(pointer('click', 5, betaRow, 120, pendingFrame.length))
  assert.equal(panel.selected()?.id, 'ses_a\u0000a',
    'the More-pending row click cannot diverge from the owner-painted selection')
  port.releaseSearch()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 3 shown')), 'the appended page')
  assert.equal(port.searchCalls.length, 2, 'the pointer More started exactly one page request')
  assert.equal(port.searchCalls[1]?.cursor, 'cursor-2')
  assert.equal(panel.selected()?.id, 'ses_a\u0000a', 'the appended page keeps the original row')
})

test('a narrow Remote footer keeps More visible', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma prompt' },
    ],
    defaultScope: 'all',
    columns: 44,
    rows: 20,
  })
  harness.panel.start()
  const lines = await renderUntil(harness.panel, 44,
    frame => frame.some(line => line.includes('Results · 2 shown')) && frame.some(line => line.includes('More · PgDn')),
    'the narrow footer with More')
  assert.ok(lines.some(line => line.includes('More · PgDn')), lines.join('\n'))
  assert.ok(lines.some(line => line.includes('Esc cancel')), 'Cancel stays painted with More')
})

// ── preview -> exact body ───────────────────────────────────────────────────

test('a bounded preview becomes the hash-verified exact body; Copy/Restore refuse until then', async () => {
  const exactText = '  Exact full text\nsecond line 中文 with trailing spaces  '
  const harness = makeHarness({
    items: [{ id: 'm1', preview: '  Exact full text…', text: exactText, acceptedAt: 1, hasNonText: true }],
    defaultScope: 'session',
    sessionId: 'ses_a',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
  })
  const { panel, port, copied } = harness
  port.holdRead = true
  panel.start()
  const loading = await renderUntil(
    panel,
    120,
    lines => lines.some(line => line.includes('Loading full text…')),
    'the bounded preview while the exact body is in flight',
  )
  assert.ok(loading.some(line => line.includes('  Exact full text…')), 'the bounded preview is readable')
  assert.ok(!loading.some(line => line.includes('Copy All [Alt+C]')), 'Copy is not advertised before the exact body')
  assert.ok(!loading.some(line => line.includes('Use Selected [Enter]')), 'Restore is not advertised before the exact body')
  assert.equal(panel.canAccept(), false, 'Enter/Restore is refused before the exact body')
  panel.handleInput('\x1bc') // Alt+C
  panel.handleInput('\r') // Enter
  assert.deepEqual(copied, [], 'Copy never sends the bounded preview')
  assert.deepEqual(harness.accepted, [], 'Restore never sends the bounded preview')
  // The bounded preview is readable but not a drag-copy target.
  const loadingPreviewRow = loading.findIndex(line => line.includes('Preview')) + 1
  assert.equal(
    panel.handleMouse(pointer('press', 0, loadingPreviewRow, 120, panel.render(120).length)),
    undefined,
    'a Preview drag is refused before the exact body',
  )

  port.releaseRead()
  const ready = await renderUntil(
    panel,
    120,
    lines => lines.some(line => line.includes('Copy All [Alt+C]') && line.includes('Use Selected [Enter]')),
    'the verified exact body',
  )
  assert.ok(!ready.some(line => line.includes('Loading full text…')), 'the loading marker is gone once exact')
  assert.ok(ready.some(line => line.includes('Text only')), 'a hasNonText body states the text-only restore contract')
  assert.equal(panel.selected()?.content, exactText, 'the Preview source IS the exact verified text')

  panel.handleInput('\x1bc') // Alt+C
  assert.deepEqual(copied, [exactText], 'Copy All sends exactly body.text, never the preview')
  panel.handleInput('\r') // Enter
  assert.deepEqual(harness.accepted, [{ id: 'ses_a\u0000m1', content: exactText }],
    'Restore sends exactly body.text with the row identity')
  assert.equal(harness.closed, 0, 'copy/restore admission keeps its own seat lifecycle')
})

test('a same-open transport loss refuses a painted Copy and Restore', async () => {
  const exactText = 'exact body that must not be restored after loss'
  const harness = makeHarness({
    items: [{ id: 'a', preview: 'exact body…', text: exactText }],
    defaultScope: 'all',
    pointerEnabled: () => true,
  })
  const { panel, scope, copied, accepted } = harness
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Copy All [Alt+C]')),
    'the verified exact body')
  assert.equal(panel.canAccept(), true)
  scope.setCurrent(false)
  assert.equal(panel.canAccept(), false, 'the painted Restore refuses after the transport token changed')
  panel.handleInput('\x1bc')
  panel.handleInput('\r')
  assert.deepEqual(copied, [], 'the painted Copy sends nothing')
  assert.deepEqual(accepted, [], 'the painted Restore sends nothing')
})

test('a ready empty body offers no action and states why', async () => {
  const harness = makeHarness({
    items: [{ id: 'empty', preview: 'preview only', text: '', cwd: null }],
    defaultScope: 'all',
  })
  harness.panel.start()
  const lines = await renderUntil(
    harness.panel,
    120,
    frame => frame.some(line => line.includes('No text to restore')),
    'the empty exact body',
  )
  assert.ok(!lines.some(line => line.includes('Copy All [Alt+C]')), 'an empty body paints no Copy action')
  assert.ok(lines.some(line => line.includes('Directory: Unknown')), 'an unproven event-time cwd is stated, never guessed')
  harness.panel.handleInput('\x1bc')
  harness.panel.handleInput('\r')
  assert.deepEqual(harness.copied, [], 'an empty body copies nothing')
  assert.deepEqual(harness.accepted, [], 'an empty body restores nothing')
})

// ── failure + Retry ─────────────────────────────────────────────────────────

test('a failed Host search offers Retry from the pointer and from PageDown', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
  })
  const { panel, port } = harness
  port.failures = 2
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('History request failed')),
    'the first failed page')
  assert.ok(plain(panel.render(120)).some(line => line.includes('Retry · PgDn')), 'the failure paints the Retry action')
  assert.equal(panel.canAccept(), false, 'a failed page accepts nothing')

  // Pointer Retry: press and click the SAME painted action. The second search
  // also fails, so the failure state is still the committed state.
  const frame = plain(panel.render(120))
  const height = panel.render(120).length
  const footerRow = frame.findLastIndex(line => line.includes('Cancel [Esc]'))
  const retryCol = frame[footerRow]?.indexOf('Retry · PgDn') ?? -1
  assert.ok(footerRow >= 0 && retryCol >= 0, `the Retry footer span must paint:\n${frame.join('\n')}`)
  assert.ok(panel.handleMouse(pointer('press', retryCol, footerRow, 120, height)) !== undefined)
  assert.ok(panel.handleMouse(pointer('click', retryCol, footerRow, 120, height)) !== undefined)
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('History request failed')),
    'the second failed page')
  assert.equal(port.searchCalls.length, 2, 'the pointer Retry started exactly one new search')

  // Keyboard Retry: Down on a rowless failure page.
  const failed = plain(panel.render(120))
  assert.ok(failed.some(line => line.includes('History request failed')))
  panel.handleInput('\x1b[6~')
  const recovered = await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 2 shown')),
    'the recovered first page')
  assert.equal(port.searchCalls.length, 3, 'PageDown Retry started exactly one new search')
  assert.ok(!recovered.some(line => line.includes('History request failed')), 'the recovered page clears the failure message')
  assert.ok(recovered.some(line => line.startsWith('> ') && line.includes('alpha prompt')))
  panel.handleInput('\r')
  assert.deepEqual(harness.accepted, [{ id: 'ses_a\u0000a', content: 'alpha prompt' }])
})

test('a Host-loading page offers PageDown Retry', async () => {
  const harness = makeHarness({ items: [{ id: 'a', preview: 'alpha', text: 'alpha' }], defaultScope: 'all' })
  const { panel, port } = harness
  port.loadingSearches = 1
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Loading history…')),
    'the Host-loading state')
  assert.ok(plain(panel.render(120)).some(line => line.includes('Retry · PgDn')),
    'the loading page paints the Retry action')
  panel.handleInput('\x1b[6~')
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 1 shown')),
    'the recovered page')
  assert.equal(port.searchCalls.length, 2, 'PageDown retried the Host-loading page exactly once')
})

test('stable viewport: loading / partial / ready / failed Remote pages keep identical seat boundaries', async () => {
  const boundary = (lines: readonly string[]): {
    readonly height: number
    readonly header: number
    readonly query: number
    readonly divider: number
    readonly preview: number
    readonly footer: number
  } => ({
    height: lines.length,
    header: lines.findIndex(line => line.includes('Input History')),
    query: lines.findIndex(line => line.trimStart().startsWith('Search:')),
    divider: internalDividerRow(lines),
    preview: lines.findIndex((line, index) => index > 0 && line.trimStart().startsWith('Preview')),
    footer: lines.findLastIndex((line, index) => index > 0 && index < lines.length - 1 && !/^─+$/u.test(line.trim())),
  })

  const loadingHarness = makeHarness({ items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }], defaultScope: 'all' })
  loadingHarness.port.loadingSearches = 1
  loadingHarness.panel.start()
  const loading = await renderUntil(loadingHarness.panel, 120,
    lines => lines.some(line => line.includes('Loading history…')), 'the Host-loading state')

  const partialHarness = makeHarness({ items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }], defaultScope: 'all' })
  partialHarness.port.responses.push({
    kind: 'partial',
    items: [item('a', 'alpha prompt', 'alpha prompt', 1, false)],
    progress: { settled: 1, total: 2 },
  })
  partialHarness.panel.start()
  const partial = await renderUntil(partialHarness.panel, 120,
    lines => lines.some(line => line.includes('Indexing')), 'the partial first-cold state')

  const readyHarness = makeHarness({ items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }], defaultScope: 'all' })
  readyHarness.panel.start()
  const ready = await renderUntil(readyHarness.panel, 120,
    lines => lines.some(line => line.includes('Results · 1 shown')), 'the ready state')

  const failedHarness = makeHarness({ items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }], defaultScope: 'all' })
  failedHarness.port.failures = 1
  failedHarness.panel.start()
  const failed = await renderUntil(failedHarness.panel, 120,
    lines => lines.some(line => line.includes('History request failed')), 'the failed state')

  const expected = boundary(loading)
  assert.ok(expected.divider > 0 && expected.preview > expected.divider && expected.footer > expected.preview)
  for (const [state, lines] of Object.entries({ partial, ready, failed })) {
    assert.deepEqual(boundary(lines), expected, `${state}: physical seat boundaries must not move`)
  }
  assert.equal(partial.some(line => line.startsWith('> ')), true, 'partial keeps its real selectable row')
  assert.equal(ready.some(line => line.startsWith('> ')), true)
  assert.equal(failed.some(line => line.startsWith('> ')), false, 'a failed page paints no actionable result')
})

// ── in-flight More / stale action admission ─────────────────────────────────

test('a More-loading seat disables actions; a stale More click and repeated PageDown start no request', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma prompt' },
      { id: 'd', preview: 'delta prompt', text: 'delta prompt' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
  })
  const { panel, port, seat } = harness
  panel.start()
  await renderUntil(
    panel,
    120,
    lines => lines.some(line => line.includes('Results · 2 shown'))
      && lines.some(line => line.includes('Preview') && line.includes('Copy All [Alt+C]')),
    'the exact body of the non-tail selected row',
  )
  port.holdSearch = true

  // Arm the painted More span, then let the seat start the page WITHOUT a
  // repaint: the pressed frame is now stale while its cells still say More.
  const frame = plain(panel.render(120))
  const height = panel.render(120).length
  const footerRow = frame.findLastIndex(line => line.includes('Cancel [Esc]'))
  const moreCol = frame[footerRow]?.indexOf('More · PgDn') ?? -1
  assert.ok(footerRow >= 0 && moreCol >= 0, `the More footer span must paint:\n${frame.join('\n')}`)
  assert.ok(panel.handleMouse(pointer('press', moreCol, footerRow, 120, height)) !== undefined)
  seat.more()
  assert.equal(port.searchCalls.length, 2, 'the seat started the page')
  assert.equal(panel.handleMouse(pointer('click', moreCol, footerRow, 120, height)), undefined,
    'a More click against the pre-loading frame does nothing')

  // More is in flight: no action is advertised or admitted.
  const loading = await renderUntil(panel, 120, lines => lines.some(line => line.includes('Loading more…')), 'the more-loading state')
  assert.ok(!loading.some(line => line.includes('More · PgDn')), 'More disappears while its page is in flight')
  assert.ok(!loading.some(line => line.includes('Copy All [Alt+C]')), 'Copy is not advertised while More is in flight')
  assert.ok(!loading.some(line => line.includes('Use Selected [Enter]')), 'Restore is not advertised while More is in flight')
  assert.equal(panel.canAccept(), false, 'More-loading disables Restore')
  panel.handleInput('\x1bc')
  panel.handleInput('\r')
  assert.deepEqual(harness.copied, [], 'More-loading refuses Copy All')
  assert.deepEqual(harness.accepted, [], 'More-loading refuses Restore')
  panel.handleInput('\x1b[6~')
  assert.equal(port.searchCalls.length, 2, 'repeated PageDown during More-loading starts no second request')

  port.releaseSearch()
  const appended = await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 4 shown')), 'the appended page')
  assert.equal(port.searchCalls.length, 2, 'the released page appended once')
  assert.equal(panel.selected()?.id, 'ses_a\u0000a', 'More preserves the selection through the in-flight state')
  assert.ok(appended.some(line => line.startsWith('> ') && line.includes('alpha prompt')))
  assert.equal(new Set(paintedListLabels(appended)).size, 4, `no duplicate/lost rows: ${paintedListLabels(appended).join(' | ')}`)
})

// ── scope availability ──────────────────────────────────────────────────────

test('Directory unavailable at open is omitted from the tabs and the cycle', async () => {
  const harness = makeHarness({
    items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }],
    defaultScope: 'all',
  })
  const { panel, port } = harness
  panel.start()
  const lines = await renderUntil(panel, 120, frame => frame.some(line => line.includes('alpha prompt')), 'the sessionless page')
  const header = lines.find(line => line.includes('Input History'))
  assert.ok(header !== undefined, `the header must paint:\n${lines.join('\n')}`)
  assert.ok(header.includes('[All Directories]'), header)
  assert.ok(!header.includes('Current Directory') && !header.includes('[Directory]'),
    'no Directory tab without a proven Host path')
  assert.ok(!header.includes('Session'), 'a sessionless open paints no Session tab')
  panel.handleInput('\t')
  await vi.advanceTimersByTimeAsync(1)
  panel.render(120)
  assert.equal(port.searchCalls.length, 1, 'Tab on a one-scope ring starts no search')
  assert.ok(port.searchCalls.every(call => call.scope === 'all'), 'Directory is never requested without proof')
})

test('an available Directory joins the Session/All ring while a sessionless open lacks both', async () => {
  const harness = makeHarness({
    items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }],
    defaultScope: 'session',
    sessionId: 'ses_a',
    directory: { available: true, cwd: '/srv/game' },
  })
  const { panel, port } = harness
  panel.start()
  const first = await renderUntil(panel, 120, frame => frame.some(line => line.includes('alpha prompt')), 'the session page')
  const header = first.find(line => line.includes('Input History'))
  assert.ok(header?.includes('[Current Session]'), header)
  assert.ok(header?.includes('Current Directory'), 'the proven Directory is offered')
  panel.handleInput('\t')
  await renderUntil(panel, 120, frame => frame.some(line => line.includes('Scope: directory')), 'the Directory scope')
  assert.equal(port.searchCalls.at(-1)?.scope, 'directory')
  assert.equal((port.searchCalls.at(-1) as { cwd?: string }).cwd, '/srv/game')
  panel.handleInput('\t')
  await renderUntil(panel, 120, frame => frame.some(line => line.includes('Scope: all')), 'the All scope')
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'all', query: '', limit: 25 })
  panel.handleInput('\t')
  await renderUntil(panel, 120, frame => frame.some(line => line.includes('Scope: session')), 'the Session scope')
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'session', sessionId: 'ses_a', query: '', limit: 25 })
})

// ── async commit repaint ────────────────────────────────────────────────────

test('an async seat page repaints the panel without further input', async () => {
  const harness = makeHarness({
    items: [{ id: 'a', preview: 'async alpha', text: 'async alpha' }],
    defaultScope: 'all',
    initialQuery: 'async',
  })
  const { panel, port } = harness
  port.holdSearch = true
  panel.start()
  assert.equal(port.searchCalls[0]?.query, 'async', 'the initial query is handed to the one seat')
  const searching = plain(panel.render(120))
  assert.ok(searching.some(line => line.includes('Searching…')), searching.join('\n'))
  const before = harness.resultsChanged
  port.releaseSearch()
  const committed = await renderUntil(panel, 120, lines => lines.some(line => line.includes('async alpha')), 'the async page')
  assert.ok(harness.resultsChanged > before, 'the async completion asks the host to repaint')
  assert.ok(committed.some(line => line.includes('Results · 1 shown')))
})

// ── host-provided currentness only ──────────────────────────────────────────

test('a host predicate that turns stale refuses actions without closing the panel', async () => {
  let current = true
  const harness = makeHarness({
    items: [{ id: 'a', preview: 'alpha prompt', text: 'alpha prompt' }],
    defaultScope: 'all',
    pointerEnabled: () => true,
    tenantIsCurrent: () => current,
  })
  const { panel } = harness
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('alpha prompt')), 'the live page')
  const before = plain(panel.render(120))
  assert.ok(before.some(line => line.includes('Copy All [Alt+C]')))
  current = false
  assert.equal(panel.canAccept(), false)
  panel.handleInput('\r')
  panel.handleInput('\x1bc')
  assert.deepEqual(harness.copied, [], 'a stale subject copies nothing')
  assert.deepEqual(harness.accepted, [], 'a stale subject restores nothing')
  assert.equal(harness.closed, 0, 'the host owns the seat lifecycle; the panel never closes itself')
})

// ── exact-body failure ──────────────────────────────────────────────────────

test('Down at a failed tail continues without a hidden body retry, while an explicit result press reselects it', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
  })
  const { panel, port } = harness
  port.pageSize = 1
  port.failReads = 2
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('History text failed')), 'the failed selected body')
  assert.equal(port.readCalls.length, 1)

  port.holdSearch = true
  panel.handleInput('\x1b[B')
  assert.equal(port.searchCalls.length, 2, 'Down at the failed tail requests More')
  assert.equal(port.readCalls.length, 1, 'Down does not become an implicit body Retry')
  port.releaseSearch()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 2 shown')), 'the appended page')

  const frame = plain(panel.render(120))
  const alphaRow = frame.findIndex(line => line.includes('alpha prompt'))
  assert.ok(alphaRow >= 0)
  panel.handleMouse(pointer('press', 5, alphaRow, 120, frame.length))
  panel.handleMouse(pointer('click', 5, alphaRow, 120, frame.length))
  await renderUntil(panel, 120, () => port.readCalls.length === 2, 'the explicit body reselection')
  assert.equal(port.searchCalls.length, 2, 'pressing the selected non-tail row starts no More')
})

test('a failed exact-text read keeps the bounded preview and offers Retry', async () => {
  const exactText = 'verified text after retry'
  const harness = makeHarness({
    items: [{ id: 'm1', preview: 'bounded preview', text: exactText }],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
  })
  const { panel, port } = harness
  port.failReads = 2
  panel.start()
  const failed = await renderUntil(panel, 120, lines => lines.some(line => line.includes('History text failed')),
    'the body failure')
  assert.ok(failed.some(line => line.includes('bounded preview')), 'the bounded preview stays readable')
  assert.ok(failed.some(line => line.includes('Retry · PgDn')), 'the body failure offers Retry')
  assert.equal(panel.canAccept(), false, 'a failed body accepts nothing')
  panel.handleInput('\x1bc')
  panel.handleInput('\r')
  assert.deepEqual(harness.copied, [], 'a failed body copies nothing')
  assert.deepEqual(harness.accepted, [], 'a failed body restores nothing')

  const frame = plain(panel.render(120))
  const height = panel.render(120).length
  const footerRow = frame.findLastIndex(line => line.includes('Cancel [Esc]'))
  const retryCol = frame[footerRow]?.indexOf('Retry · PgDn') ?? -1
  assert.ok(footerRow >= 0 && retryCol >= 0, `the Retry footer span must paint:\n${frame.join('\n')}`)
  assert.ok(panel.handleMouse(pointer('press', retryCol, footerRow, 120, height)) !== undefined)
  assert.ok(panel.handleMouse(pointer('click', retryCol, footerRow, 120, height)) !== undefined)
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('History text failed')),
    'the second failed body')
  assert.equal(port.searchCalls.length, 2, 'the pointer body Retry started exactly one new page')

  // The same failure state is retryable from the keyboard via PiTui PgDn.
  panel.handleInput('\x1b[6~')
  const recovered = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Copy All [Alt+C]')), 'the recovered exact body')
  assert.equal(port.searchCalls.length, 3, 'PageDown body Retry started exactly one new page')
  assert.equal(panel.selected()?.content, exactText)
  assert.ok(!recovered.some(line => line.includes('History text failed')))
  panel.handleInput('\x1bc')
  assert.deepEqual(harness.copied, [exactText])
})

// ── construction invariant ──────────────────────────────────────────────────

test('the panel requires exactly one of a Direct source and a Remote seat', () => {
  assert.throws(() => new HistoryPanel({
    cwd: '/work/a',
    onAccept: () => {},
    onClose: () => {},
  }), /exactly one of source\/remote/u)
  const harness = makeHarness({ items: [], defaultScope: 'all' })
  assert.throws(() => new HistoryPanel({
    remote: harness.seat,
    source: { search: async () => ({ results: [], exhausted: true }) },
    cwd: '/work/a',
    onAccept: () => {},
    onClose: () => {},
  }), /exactly one of source\/remote/u)
})


test('a first cold partial paints progress, keeps the selected body and clears on ready', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
  })
  const { panel, port } = harness
  const a = item('a', 'alpha prompt', 'alpha prompt')
  const b = item('b', 'beta prompt', 'beta prompt')
  port.responses.push({ kind: 'partial', items: [a, b], progress: { settled: 1, total: 3 } })
  port.responses.push({ kind: 'partial', items: [b, a], progress: { settled: 2, total: 3 } })
  port.responses.push({ kind: 'ready', generation: 'g1', items: [b, a], nextCursor: null })
  panel.start()
  const partial = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Results · 2 shown · Indexing 1/3 (33%)')), 'the partial page')
  assert.ok(!partial.some(line => line.includes('More · PgDn')), 'a partial page never offers More')
  const narrow = plain(panel.render(44))
  assert.ok(narrow.some(line => line.includes('Indexing 1/3 (33%)')),
    `the narrow partial keeps the indexing word:\n${narrow.join('\n')}`)
  const bodyReads = port.readCalls.length
  const selected = panel.selected()?.id
  assert.ok(selected !== undefined)
  await vi.advanceTimersByTimeAsync(50)
  const reordered = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Indexing 2/3 (66%)')), 'the reordered partial page')
  assert.equal(panel.selected()?.id, selected, 'the same complete row identity keeps the selection')
  assert.equal(port.readCalls.length, bodyReads, 'a progress-only refresh never re-reads the exact body')
  assert.ok(reordered.some(line => line.includes('beta prompt')) && reordered.some(line => line.includes('alpha prompt')))
  await vi.advanceTimersByTimeAsync(50)
  const ready = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Results · 2 shown')) && !lines.some(line => line.includes('Indexing')), 'the ready page')
  assert.ok(!ready.some(line => line.includes('More · PgDn')), 'the exhausted ready page has no More')
  // The shared seat owns the refresh timer stop proof.
})

test('a partial tail stays inert until a ready refresh, then the next downward intent requests More', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
      { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma prompt' },
      { id: 'd', preview: 'delta prompt', text: 'delta prompt' },
    ],
    defaultScope: 'all',
  })
  const { panel, port } = harness
  const a = item('a', 'alpha prompt', 'alpha prompt')
  const b = item('b', 'beta prompt', 'beta prompt')
  port.generation = 'g1'
  port.responses.push({ kind: 'partial', items: [a, b], progress: { settled: 1, total: 3 } })
  port.responses.push({ kind: 'ready', generation: 'g1', items: [a, b], nextCursor: 'cursor-2' })
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Indexing 1/3')), 'the partial page')
  panel.handleInput('\x1b[B')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b')
  assert.equal(port.searchCalls.length, 1, 'a partial tail has no continuation to request')

  await vi.advanceTimersByTimeAsync(50)
  const ready = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Results · 2 shown')) && lines.some(line => line.includes('More · PgDn')),
    'the ready page with a continuation')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b', 'the ready refresh retains the selected tail')
  assert.equal(port.searchCalls.length, 2, 'the ready refresh does not chain another page')
  assert.ok(ready.some(line => line.startsWith('> ') && line.includes('beta prompt')))

  port.holdSearch = true
  panel.handleInput('\x1b[B')
  assert.equal(port.searchCalls.length, 3, 'the next explicit Down requests the ready continuation')
  assert.equal(port.searchCalls[2]?.cursor, 'cursor-2')
  port.releaseSearch()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 4 shown')), 'the appended page')
})

test('a query change retires an automatic More request and its late settlement cannot pollute the new chain', async () => {
  const harness = makeHarness({
    items: ['a', 'b', 'c', 'd'].map(id => ({ id, preview: `${id} prompt`, text: `${id} prompt` })),
    defaultScope: 'all',
  })
  const { panel, port, seat } = harness
  panel.start()
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 2 shown')), 'the first page')
  port.holdSearch = true
  panel.handleInput('\x1b[B')
  assert.equal(port.searchCalls.length, 2, 'the tail selection starts the held More request')

  panel.handleInput('x')
  port.seed(
    ['x', 'y', 'z', 'w'].map(id => item(id, `${id === 'x' ? 'xi' : id} prompt`, `${id} prompt`)),
    new Map(['x', 'y', 'z', 'w'].map(id => [`ses_a\u0000${id}`, `${id} prompt`])),
  )
  assert.equal(port.searchSignals[1]?.aborted, true)
  await vi.advanceTimersByTimeAsync(1)
  await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('xi prompt')) && lines.some(line => line.includes('y prompt')),
    'the replacement query page')
  assert.equal(port.searchCalls.length, 3, 'the query starts one fresh first page')
  assert.equal(seat.view().query, 'x')
  assert.deepEqual(seat.view().rows.map(row => row.messageId), ['x', 'y'])

  port.releaseSearch()
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(port.settledSearches.length, 3, 'the retired More request actually settled')
  assert.deepEqual(seat.view().rows.map(row => row.messageId), ['x', 'y'], 'the late old page cannot append into the new query')
  assert.equal(port.searchCalls.length, 3, 'the retired request starts no recovery or chained page')
  assert.equal(panel.selected()?.id, 'ses_a\u0000x')

  panel.handleInput('\x1b[B')
  await renderUntil(panel, 120, lines => lines.some(line => line.includes('Results · 4 shown')), 'the new chain continuation')
  assert.deepEqual(seat.view().rows.map(row => row.messageId), ['x', 'y', 'z', 'w'])
  assert.equal(port.searchCalls.length, 4, 'only the new explicit tail intent requests More')
})

test('an automatic Remote refresh cannot be acted on through its old painted frame', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha exact' },
      { id: 'b', preview: 'beta prompt', text: 'beta exact' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma exact' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
    refreshMs: 500,
  })
  const { panel, port, accepted, copied } = harness
  const a = item('a', 'alpha prompt', 'alpha exact')
  const b = item('b', 'beta prompt', 'beta exact')
  const c = item('c', 'gamma prompt', 'gamma exact')
  port.responses.push({ kind: 'partial', items: [a, b], progress: { settled: 1, total: 3 } })
  port.responses.push({ kind: 'partial', items: [b, c], progress: { settled: 2, total: 3 } })
  panel.start()
  await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Indexing 1/3 (33%)')) && lines.some(line => line.includes('Copy All [Alt+C]')),
    'the painted initial partial page')
  assert.equal(panel.selected()?.id, 'ses_a\u0000a')

  // The seat's one warmup tick commits B as the new selected row (A left the
  // page) and reads B's exact body. Deliberately DO NOT render: the visible
  // frame still shows A selected.
  await vi.advanceTimersByTimeAsync(500)
  const body = harness.seat.view().body
  assert.equal(body.kind, 'ready')
  assert.equal(body.row.id, 'ses_a\u0000b')
  assert.equal(panel.selected()?.id, 'ses_a\u0000b', 'the committed selection is B')
  assert.equal(panel.canAccept(), false, 'B is not accepted through A\'s old painted frame')
  panel.handleInput('\r') // Enter
  panel.handleInput('\x1bc') // Alt+C
  assert.deepEqual(accepted, [], 'stale Enter sends no restored row')
  assert.deepEqual(copied, [], 'stale Alt+C copies no row')

  // One real repaint publishes the current generation; the same actions now
  // act on exactly B's verified body.
  const repainted = plain(panel.render(120))
  assert.ok(repainted.some(line => line.includes('beta prompt')), repainted.join('\n'))
  panel.handleInput('\r')
  panel.handleInput('\x1bc')
  assert.deepEqual(accepted, [{ id: 'ses_a\u0000b', content: 'beta exact' }])
  assert.deepEqual(copied, ['beta exact'])
})

test('a stale painted pointer row cannot select a different row after an automatic refresh', async () => {
  const harness = makeHarness({
    items: [
      { id: 'a', preview: 'alpha prompt', text: 'alpha exact' },
      { id: 'b', preview: 'beta prompt', text: 'beta exact' },
      { id: 'c', preview: 'gamma prompt', text: 'gamma exact' },
    ],
    defaultScope: 'all',
    pointerEnabled: () => true,
    columns: 120,
    rows: 40,
    refreshMs: 500,
  })
  const { panel, port } = harness
  const a = item('a', 'alpha prompt', 'alpha exact')
  const b = item('b', 'beta prompt', 'beta exact')
  const c = item('c', 'gamma prompt', 'gamma exact')
  port.responses.push({ kind: 'partial', items: [a, b], progress: { settled: 1, total: 3 } })
  port.responses.push({ kind: 'partial', items: [c, b], progress: { settled: 2, total: 3 } })
  panel.start()
  const painted = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('Indexing 1/3 (33%)')) && lines.some(line => line.includes('beta prompt')),
    'the initial painted page')
  const staleRow = painted.findIndex(line => line.includes('beta prompt'))
  assert.ok(staleRow >= 0, painted.join('\n'))
  await vi.advanceTimersByTimeAsync(500)
  const body = harness.seat.view().body
  assert.equal(body.kind, 'ready')
  assert.equal(body.row.id, 'ses_a\u0000c')
  assert.equal(panel.selected()?.id, 'ses_a\u0000c')
  assert.equal(panel.handleMouse(pointer('press', 2, staleRow, 120, painted.length)), undefined,
    'the old row hit is not resolved against the new page')
  assert.equal(panel.selected()?.id, 'ses_a\u0000c', 'the current selected row stays C')
  const fresh = plain(panel.render(120))
  const beta = fresh.findIndex(line => line.includes('beta prompt'))
  assert.ok(beta >= 0)
  assert.ok(panel.handleMouse(pointer('press', 2, beta, 120, fresh.length)) !== undefined)
  assert.equal(panel.selected()?.id, 'ses_a\u0000b')
})

test('a partial empty page is distinct from ready empty and auto-refresh paints it without input', async () => {
  const harness = makeHarness({ items: [], defaultScope: 'all' })
  const { panel, port } = harness
  port.responses.push({ kind: 'partial', items: [], progress: { settled: 1, total: 2 } })
  port.responses.push({ kind: 'ready', generation: 'g1', items: [], nextCursor: null })
  panel.start()
  const partial = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('No matches yet — indexing…')), 'the partial empty page')
  assert.ok(partial.some(line => line.includes('No matches yet — indexing… (1/2)')), partial.join('\n'))
  const before = harness.resultsChanged
  await vi.advanceTimersByTimeAsync(50)
  const ready = await renderUntil(panel, 120,
    lines => lines.some(line => line.includes('No matches')) && !lines.some(line => line.includes('indexing')), 'the ready empty page')
  assert.ok(!ready.some(line => line.includes('No matches yet')), 'ready empty is not the partial empty state')
  assert.ok(harness.resultsChanged > before, 'automatic refresh requested a repaint')
})


test('a short partial frame keeps a visible indexing fact and the required row/actions', async () => {
  for (const [columns, rows] of [[80, 10], [44, 20]] as const) {
    const harness = makeHarness({
      items: [
        { id: 'a', preview: 'alpha prompt', text: 'alpha prompt' },
        { id: 'b', preview: 'beta prompt', text: 'beta prompt' },
      ],
      defaultScope: 'all',
      columns,
      rows,
    })
    const { panel, port } = harness
    port.responses.push({ kind: 'partial', items: [item('a', 'alpha prompt', 'alpha prompt'), item('b', 'beta prompt', 'beta prompt')], progress: { settled: 1, total: 3 } })
    panel.start()
    const frame = await renderUntil(panel, columns,
      lines => lines.some(line => line.includes('alpha prompt')), `the ${columns}x${rows} partial frame`)
    const text = frame.join('\n')
    assert.ok(text.includes('Indexing'), `the short frame must keep an indexing word:\n${text}`)
    assert.ok(text.includes('Alt+C copy') || text.includes('Copy All'), `the short frame keeps a required action:\n${text}`)
    assert.ok(text.includes('alpha prompt'), `the short frame keeps at least one result:\n${text}`)
  }
})
