/**
 * Mounted History seat pointer dispatch.
 *
 * A0 (the plan's mandatory preflight): the pinned `TuiAltScreen` must deliver
 * press / release / wheel / drag to the History component INSIDE the editor
 * seat through the EXISTING consumer dispatch — no parallel parser, no second
 * listener, no vendored-fork change. Every case here drives the REAL `TuiApp` +
 * `VirtualTerminal` + native SGR bytes; the panel is reached the same way a user
 * reaches it (Ctrl+R), and the assertions read the PAINTED frame.
 *
 * A0 ALSO pins the negative half of the contract: the regular main screen must
 * gain NO application mouse. Opening/closing History there writes no
 * mouse-enable sequence, and the panel refuses every pointer event.
 *
 * @module @xmoon76/dsh-pi-tui/test/history-seat-mouse
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import type { RemoteHistoryDirectoryState, RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import {
  createRemoteHistorySeat,
  type RemoteHistorySeatOptions,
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
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const rawView = (vt: VirtualTerminal): string[] => vt.getViewport().map(stripTerminalSequences)
const view = (vt: VirtualTerminal): string => rawView(vt).join('\n')
const rowOf = (vt: VirtualTerminal, needle: string): number =>
  rawView(vt).findIndex(line => line.includes(needle))

/** Bounded observation loop for an authoritative async fact: the poll keeps
 * the turn responsive and the deadline is the failure bound (never a blind
 * fixed sleep). */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (predicate()) return
    assert.ok(Date.now() - start <= timeoutMs, `timed out waiting for ${label}`)
    await new Promise<void>(resolve => setTimeout(resolve, 2))
  }
}

/** One native SGR left-button gesture (1-based terminal cells). */
const press = (vt: VirtualTerminal, row: number, col: number): void => {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}
const drag = (vt: VirtualTerminal, row: number, col: number): void => {
  vt.sendInput(`\x1b[<32;${col + 1};${row + 1}M`)
}
const release = (vt: VirtualTerminal, row: number, col: number): void => {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}
const wheelUp = (vt: VirtualTerminal, row: number, col: number): void => {
  vt.sendInput(`\x1b[<64;${col + 1};${row + 1}M`)
}
const wheelDown = (vt: VirtualTerminal, row: number, col: number): void => {
  vt.sendInput(`\x1b[<65;${col + 1};${row + 1}M`)
}

interface MouseRow {
  readonly id: string
  readonly content: string
  readonly cwd: string
  readonly ts: number
  readonly sessionId?: string
}

function row(content: string, ts: number, cwd = '/work/a', id = content): MouseRow {
  return { id, content, cwd, ts }
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly copied: string[]
  readonly notices: string[]
  /** The MUTABLE live result page the Remote read port serves. */
  readonly rows: MouseRow[]
  /** EVERY terminal write chunk, in order (the mode-sequence witness). */
  readonly writes: string[]
  /** Every editor submit (an accept must NEVER submit). */
  readonly submitted: string[]
  /** How many searches the Remote read port has been asked to run. */
  readonly searches: () => number
  readonly port: RemoteMouseReadPort
}

type MountedMouseApp = Pick<Harness, 'vt' | 'app'>

function remoteScope(options: {
  readonly initialScope: 'session' | 'all'
  readonly directory: RemoteHistoryDirectoryState
  readonly isCurrent?: () => boolean
}): RemoteHistoryOpenScope {
  const listeners = new Set<() => void>()
  return {
    initialScope: options.initialScope,
    directory: () => options.directory,
    isCurrent: options.isCurrent ?? (() => true),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {},
  }
}

/** Structural Host read over a mutable mounted page: every search returns the
 *  current page as real HistorySearchItems, exact body reads serve the same
 *  row content, and scripted partial responses drive real seat refreshes. */
class RemoteMouseReadPort implements HistorySearchReadPort {
  readonly searchCalls: HistorySearchRequest[] = []
  readonly responses: HistorySearchResponse[] = []
  readonly rows: MouseRow[]
  readonly sessionId: string

  constructor(rows: MouseRow[], sessionId: string) {
    this.rows = rows
    this.sessionId = sessionId
  }

  itemOf(entry: MouseRow): HistorySearchItem {
    const sessionId = entry.sessionId ?? this.sessionId
    return {
      sessionId,
      messageId: entry.id,
      firstEventSeq: 1,
      acceptedAt: entry.ts,
      effectiveCwd: entry.cwd,
      preview: entry.content.split('\n')[0] ?? entry.content,
      contentLength: entry.content.length,
      contentSha256: remoteSha256(entry.content),
      hasNonText: false,
    }
  }

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.searchCalls.push(request)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const scripted = this.responses.shift()
    if (scripted !== undefined) return scripted
    return {
      kind: 'ready',
      generation: REMOTE_MOUSE_GENERATION,
      items: this.rows.map(entry => this.itemOf(entry)),
      nextCursor: null,
    }
  }

  async readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse> {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const entry = this.rows.find((candidate) => {
      const item = this.itemOf(candidate)
      return item.sessionId === request.sessionId && item.messageId === request.messageId
    })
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

interface StartAppOptions {
  readonly directory?: RemoteHistoryDirectoryState
  readonly onExit?: () => void
  readonly refreshMs?: number
}

/** The REAL app with a recording clipboard capability and an owned runner that
 *  really executes (so the payload chain stays real). The official Remote seat
 *  reads a mutable page through a structural HistorySearchReadPort, so a test
 *  can commit a DIFFERENT result set under the same painted cells. */
function startApp(
  rows: MouseRow[],
  columns = 100,
  terminalRows = 30,
  sessionId?: string,
  options: StartAppOptions = {},
): Harness {
  const vt = new VirtualTerminal(columns, terminalRows)
  // Record the PHYSICAL byte stream the surface writes: the regular-root
  // negative must prove that no mouse mode was ever enabled, and the viewport
  // text alone cannot witness that.
  const writes = vt.writes
  const copied: string[] = []
  const notices: string[] = []
  const submitted: string[] = []
  const page = [...rows]
  const port = new RemoteMouseReadPort(page, sessionId ?? REMOTE_MOUSE_SESSION)
  const directory = options.directory ?? { available: true, cwd: '/work/a' }
  const app = new TuiApp(vt, {
    onSubmit: (text: string) => { submitted.push(text) },
    onExit: options.onExit ?? (() => {}),
    runOwned: (_label, task, runOptions) => {
      void Promise.resolve()
        .then(() => task())
        .then(result => runOptions.onResult?.(result), error => runOptions.onError?.(error))
    },
  }, {
    captureHistoryScope: () => {
      const isCurrent = () => true
      return {
        sessionId,
        isCurrent,
        remote: remoteScope({
          initialScope: sessionId === undefined ? 'all' : 'session',
          directory,
          isCurrent,
        }),
      }
    },
    historySearchRead: port,
    historySearchDiag: QUIET_DIAG,
    historySeatFactory: (seatOptions: RemoteHistorySeatOptions) => createRemoteHistorySeat({
      ...seatOptions,
      debounceMs: 1,
      refreshMs: options.refreshMs ?? 50,
    }),
    copySelection: async (text: string) => {
      copied.push(text)
      return true
    },
  })
  app.start()
  startedApps.add(app)
  const originalNotify = app.notify.bind(app)
  app.notify = (text: string, kind?: 'info' | 'error'): void => {
    notices.push(text)
    originalNotify(text, kind)
  }
  return { vt, app, copied, notices, rows: page, writes, submitted, searches: () => port.searchCalls.length, port }
}

const REMOTE_MOUSE_SESSION = 'ses_mouse'
const REMOTE_MOUSE_GENERATION = 'remote-mouse-generation'
const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

const remoteSha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

function remoteItem(index: number, text: string, preview = text.split('\n')[0] ?? text): HistorySearchItem {
  return {
    sessionId: REMOTE_MOUSE_SESSION,
    messageId: `message-${String(index)}`,
    firstEventSeq: index + 1,
    acceptedAt: 10_000 - index,
    effectiveCwd: '/work/a',
    preview,
    contentLength: text.length,
    contentSha256: remoteSha256(text),
    hasNonText: false,
  }
}

/** The narrow structural Host read used by the mounted Remote journey. Only a
 *  continuation can be held; exact-body reads remain ordinary immediate reads. */
class RemoteTailReadPort implements HistorySearchReadPort {
  readonly searchCalls: HistorySearchRequest[] = []
  holdMore = false
  moreSignal: AbortSignal | undefined
  private readonly firstPage: readonly HistorySearchItem[]
  private readonly secondPage: readonly HistorySearchItem[]
  private readonly texts = new Map<string, string>()
  private pendingMore: (() => void) | undefined

  constructor(items: readonly HistorySearchItem[], texts: readonly string[]) {
    this.firstPage = items.slice(0, 25)
    this.secondPage = items.slice(25)
    assert.equal(this.firstPage.length, 25)
    assert.equal(this.secondPage.length, 2)
    assert.equal(texts.length, items.length)
    for (const [index, item] of items.entries()) {
      this.texts.set(`${item.sessionId}\u0000${item.messageId}`, texts[index]!)
    }
  }

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.searchCalls.push(request)
    if (request.cursor !== undefined && this.holdMore) {
      this.holdMore = false
      this.moreSignal = signal
      await new Promise<void>((resolve) => {
        const finish = () => { signal.removeEventListener('abort', finish); resolve() }
        this.pendingMore = finish
        signal.addEventListener('abort', finish, { once: true })
        if (signal.aborted) finish()
      })
    }
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (request.cursor === undefined) {
      return { kind: 'ready', generation: REMOTE_MOUSE_GENERATION, items: this.firstPage, nextCursor: 'cursor-25' }
    }
    assert.equal(request.cursor, 'cursor-25', 'the journey must not invent another continuation')
    return { kind: 'ready', generation: REMOTE_MOUSE_GENERATION, items: this.secondPage, nextCursor: null }
  }

  async readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse> {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const text = this.texts.get(`${request.sessionId}\u0000${request.messageId}`)
    if (text === undefined) return { kind: 'unavailable', reason: 'not-found' }
    const chunk = text.slice(request.offset, request.offset + request.limit)
    const nextOffset = request.offset + chunk.length < text.length ? request.offset + chunk.length : null
    return { kind: 'ready', chunk, nextOffset, contentLength: text.length }
  }

  async readSessionRecall(
    _request: HistorySessionRecallRequest,
    signal: AbortSignal,
  ): Promise<HistorySessionRecallResponse> {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    return { kind: 'ready', sessionId: REMOTE_MOUSE_SESSION, items: [] }
  }

  releaseMore(): void {
    const release = this.pendingMore
    this.pendingMore = undefined
    assert.ok(release, 'the held continuation must exist before releaseMore()')
    release()
  }
}

const remoteTailText = [
  'tail page first prompt',
  ...Array.from({ length: 40 }, (_, index) => `tail detail line ${String(index).padStart(2, '0')}`),
].join('\n')

const freshRemoteScope = (): RemoteHistoryOpenScope => remoteScope({
  initialScope: 'session',
  directory: { available: false, reason: 'directory-unavailable' },
})

type RemoteTailHarness = MountedMouseApp & {
  readonly port: RemoteTailReadPort
  readonly submitted: string[]
  readonly exits: () => number
}

function startRemoteTailApp(): RemoteTailHarness {
  const texts = [
    ...Array.from({ length: 25 }, (_, index) => `first page prompt ${String(index).padStart(2, '0')}`),
    remoteTailText,
    'tail page second prompt',
  ]
  const items = texts.map((text, index) => remoteItem(index, text,
    index === 25 ? 'tail page first prompt' : undefined))
  const port = new RemoteTailReadPort(items, texts)
  const vt = new VirtualTerminal(100, 30)
  const submitted: string[] = []
  let exits = 0
  const app = new TuiApp(vt, {
    onSubmit: (text: string) => { submitted.push(text) },
    onExit: () => { exits += 1 },
  }, {
    captureHistoryScope: () => ({
      sessionId: REMOTE_MOUSE_SESSION,
      isCurrent: () => true,
      remote: freshRemoteScope(),
    }),
    historySearchRead: port,
    historySearchDiag: QUIET_DIAG,
    historySeatFactory: (options: RemoteHistorySeatOptions) => createRemoteHistorySeat(options),
  })
  app.start()
  startedApps.add(app)
  return { vt, app, port, submitted, exits: () => exits }
}

/** Trigger a real debounced query and observe its source dispatch before reading the frame. */
async function research(h: Harness): Promise<void> {
  const before = h.searches()
  h.vt.sendInput('x')
  await waitFor(() => h.searches() === before + 1, 'the replacement query')
  await h.vt.waitForRender()
}

/** The painted column of the first occurrence of `needle` on one row. */
const colOf = (vt: VirtualTerminal, row: number, needle: string): number => {
  const index = rawView(vt)[row]?.indexOf(needle) ?? -1
  return index
}

/** Enter Transcript Fullscreen and open History through the real Ctrl+R. */
async function openFullscreenHistory(h: MountedMouseApp): Promise<void> {
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  h.vt.sendInput('\x12')
  await h.vt.waitForRender()
}

/** Wait until the selected Remote row's exact body is verified and painted with
 *  its operable actions (exact-body reads settle asynchronously after the page). */
async function waitForExactBody(h: MountedMouseApp, label?: string): Promise<void> {
  await waitFor(() => {
    const lines = rawView(h.vt)
    const selected = lines.find(line => line.startsWith('> ')) ?? ''
    const actions = lines.some(line =>
      line.includes('Copy All [Alt+C]') || line.includes('Alt+C copy'))
    return actions && (label === undefined || selected.includes(label))
  }, `the exact Remote body${label === undefined ? '' : ` for ${label}`}`)
  await h.vt.waitForRender()
}

test('fullscreen seat: padded and empty reserve rows are inert, and a stale press cannot act after replacement', async () => {
  const h = startApp([row('alpha prompt', 3, '/work/a', 'id-a')])
  await openFullscreenHistory(h)
  await waitFor(() => rowOf(h.vt, 'alpha prompt') >= 0, 'the initial alpha result')
  await waitForExactBody(h, 'alpha prompt')
  const frame = (): string[] => rawView(h.vt)
  const alphaRow = rowOf(h.vt, 'alpha prompt')
  const col = frame()[alphaRow]?.indexOf('alpha') ?? 0
  assert.ok(alphaRow >= 0 && col > 0, `the only result must paint:\n${view(h.vt)}`)
  const dividerRow = frame().findIndex((line, index) => index > alphaRow && /^─+$/u.test(line.trim()))
  const boundary = (): Record<string, number> => ({
    header: rowOf(h.vt, 'Input History'),
    divider: dividerRow,
    preview: rowOf(h.vt, 'Preview'),
    footer: frame().findIndex(line => line.includes('Cancel')),
  })
  const readyBoundary = boundary()
  // The padded reserve below the one real row: a real SGR press/release there
  // selects nothing and never accepts a fabricated entry.
  const blankRow = alphaRow + 2
  assert.ok(dividerRow > blankRow, `the padded row must sit inside the list:\n${view(h.vt)}`)
  assert.equal(frame()[blankRow]?.trim(), '', 'the picked row must be blank reserve')
  press(h.vt, blankRow, 4)
  release(h.vt, blankRow, 4)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'a padded blank press never accepts')
  assert.ok(rowOf(h.vt, 'Input History') >= 0, 'a padded blank press never closes the seat')

  // A press on the real result, then a MATERIAL page replacement before the
  // release: the old cell is now blank reserve and the gesture must be inert.
  press(h.vt, alphaRow, col)
  h.rows.length = 0
  await research(h)
  await waitFor(() => rowOf(h.vt, 'No matches') >= 0, 'the empty Remote page')
  release(h.vt, alphaRow, col)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'a stale press cannot accept a replacement/blank target')
  assert.deepEqual(h.submitted, [], 'a History gesture never submits')
  assert.ok(rowOf(h.vt, 'Input History') >= 0, 'the seat remains open after the stale gesture')

  // The empty page paints the SAME physical boundaries, and its status row /
  // padded reserve are both inert.
  assert.deepEqual(boundary(), readyBoundary, 'empty and ready pages keep identical seat boundaries')
  const statusRow = rowOf(h.vt, 'No matches')
  assert.ok(statusRow >= 0, `the empty status must paint:\n${view(h.vt)}`)
  press(h.vt, statusRow, 4)
  release(h.vt, statusRow, 4)
  press(h.vt, statusRow + 1, 4)
  release(h.vt, statusRow + 1, 4)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'an empty status/blank target never accepts')
  assert.deepEqual(h.submitted, [], 'an empty seat gesture never submits')
  assert.ok(rowOf(h.vt, 'Input History') >= 0, 'an empty-page gesture never closes the seat')
})

test('fullscreen seat: wheel scrolls the region under the pointer only', async () => {
  const long = Array.from({ length: 200 }, (_, index) => `source line ${index}`).join('\n')
  const h = startApp([
    ...Array.from({ length: 20 }, (_, index) => row(`entry ${index}`, 30 - index, '/work/a', `id-${index}`)),
    row(long, 1, '/work/a', 'long'),
  ])
  await openFullscreenHistory(h)
  // Select the long entry through the list.
  const longRow = rowOf(h.vt, 'entry 0')
  assert.ok(longRow >= 0, `the list must paint:\n${view(h.vt)}`)
  h.vt.sendInput('\x1b[A') // up wraps to the LAST result (the long prompt)
  await waitFor(() => {
    const lines = rawView(h.vt)
    return (lines.find(line => line.startsWith('> ')) ?? '').includes('source line 0')
      && lines.some(line => line.includes('Preview ') && line.includes('/200'))
      && lines.some(line => line.includes('Use Selected [Enter]'))
  }, 'the long exact body Preview')
  await h.vt.waitForRender()
  const headingBefore = rawView(h.vt).find(line => line.includes('Preview ') && line.includes('/')) ?? ''
  assert.ok(headingBefore.includes('1-'), `the Preview starts at its first row: ${headingBefore}`)
  // The FIRST Preview CONTENT row: the row directly under the painted heading
  // (the selected entry's own first line also appears in the list label, so the
  // row is located from the frame rather than by content).
  const previewRow = rowOf(h.vt, 'Preview ') + 1
  const listRow = rawView(h.vt).findIndex(line => /entry \d+/.test(line) && !line.startsWith('> '))
  assert.ok(rowOf(h.vt, 'source line 0') >= 0, `the Preview content must paint:\n${view(h.vt)}`)
  assert.ok(listRow >= 0, `the results list must paint:\n${view(h.vt)}`)
  const listSelectionBefore = rawView(h.vt).find(line => line.startsWith('> ')) ?? ''
  // Wheel over the PREVIEW scrolls only the Preview…
  wheelDown(h.vt, previewRow, 4)
  await h.vt.waitForRender()
  const headingAfter = rawView(h.vt).find(line => line.includes('Preview ') && line.includes('/')) ?? ''
  assert.notEqual(headingAfter, headingBefore, 'the Preview wheel must move the Preview viewport')
  assert.equal(rawView(h.vt).find(line => line.startsWith('> ')) ?? '', listSelectionBefore,
    'the Preview wheel must not move the results selection')
  // …and the wheel over the LIST moves only the selection.
  const previewAfterListWheel = rawView(h.vt).find(line => line.includes('Preview ') && line.includes('/')) ?? ''
  wheelUp(h.vt, listRow, 4)
  await h.vt.waitForRender()
  assert.notEqual(rawView(h.vt).find(line => line.startsWith('> ')) ?? '', listSelectionBefore,
    'the list wheel must move the results selection')
  assert.notEqual(rawView(h.vt).find(line => line.includes('Preview ') && line.includes('/')) ?? '',
    previewAfterListWheel, 'a NEW selected result resets the Preview to its top')
})

test('fullscreen seat: the Preview drag copies the exact original substring', async () => {
  const prompt = 'first line\nsecond line with trailing  \nthird'
  const h = startApp([row(prompt, 1, '/work/a', 'p1')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'first line')
  // The row directly under the painted Preview heading.
  const first = rowOf(h.vt, 'Preview ') + 1
  assert.ok(rowOf(h.vt, 'first line') >= 0, `the Preview must paint the source:\n${view(h.vt)}`)
  // Drag from column 0 of the first source row to the end of "second" on the
  // next painted Preview row.
  press(h.vt, first, 0)
  drag(h.vt, first + 1, 2)
  release(h.vt, first + 1, 5)
  await waitFor(() => h.copied.length === 1, 'preview clipboard dispatch')
  await h.vt.waitForRender()
  assert.deepEqual(h.copied, ['first line\nsecond'], 'the drag must copy the EXACT original substring')
  // The pointer gesture must not cost the tenant its keyboard ownership: the
  // panel is still the physical focus owner after a press/drag/release.
  h.vt.sendInput('z')
  await h.vt.waitForRender()
  assert.ok(rawView(h.vt).some(line => line.includes('Search: > z')),
    `the seat must keep the keyboard after a pointer gesture:\n${view(h.vt)}`)
})

test('fullscreen seat: a result press resolves by ID, and a page that moved under it never transfers the selection', async () => {
  // press A → an automatic Remote refresh replaces the page so the PRESSED CELL
  // now holds B (A moved to another row and stays selected by its stable id) →
  // release+click must not move the selection to B, and must not accept anything.
  const alpha = row('alpha prompt', 1, '/work/a', 'id-a')
  const extra = row('extra prompt', 2, '/work/a', 'id-x')
  const beta = row('BETA prompt', 9, '/work/a', 'id-b')
  const h = startApp([alpha, extra], 100, 30, undefined, { refreshMs: 500 })
  const port = h.port
  // The refresh page owns both rows' exact body texts.
  h.rows.length = 0
  h.rows.push(beta, alpha)
  port.responses.push(
    {
      kind: 'partial',
      items: [alpha, extra].map(entry => port.itemOf(entry)),
      progress: { settled: 1, total: 2 },
    },
    {
      kind: 'partial',
      items: [beta, alpha].map(entry => port.itemOf(entry)),
      progress: { settled: 2, total: 2 },
    },
  )
  await openFullscreenHistory(h)
  await waitFor(() => rowOf(h.vt, 'alpha prompt') >= 0, 'the initial partial result')
  await waitForExactBody(h, 'alpha prompt')
  const pressedRow = rowOf(h.vt, 'alpha prompt')
  assert.ok(pressedRow >= 0, `alpha must paint:\n${view(h.vt)}`)
  press(h.vt, pressedRow, 4)
  await h.vt.waitForRender()
  assert.ok(rawView(h.vt).some(line => line.startsWith('> ') && line.includes('alpha prompt')),
    'the press selects the pressed result')
  // The page is REFRESHED: BETA takes the pressed cells, alpha moves below it.
  await waitFor(() => rowOf(h.vt, 'BETA prompt') >= 0, 'the refreshed page')
  const betaRow = rowOf(h.vt, 'BETA prompt')
  const alphaRow = rowOf(h.vt, 'alpha prompt')
  assert.ok(betaRow >= 0 && alphaRow >= 0 && alphaRow > betaRow,
    `the replacement page must paint BETA above alpha:\n${view(h.vt)}`)
  const marker = (): string => rawView(h.vt).find(line => line.startsWith('> ')) ?? ''
  assert.ok(marker().includes('alpha prompt'), 'the stable id keeps the pressed result selected')
  // release + the synthesized click land on the SAME painted cell, now BETA.
  release(h.vt, betaRow, 4)
  await h.vt.waitForRender()
  assert.ok(marker().includes('alpha prompt'),
    `the click must not transfer the selection to whatever moved into the pressed cell:\n${view(h.vt)}`)
  assert.equal(h.app.getDraft(), '', 'a result click never accepts')
})

test('negative: the regular main screen writes no mouse mode and honors no pointer action', async () => {
  // TWO rows, so a pointer action that WERE interpreted would visibly move the
  // selection to the second one.
  const h = startApp([
    row('alpha prompt', 3, '/work/a', 'id-a'),
    row('beta prompt', 2, '/work/a', 'id-b'),
  ], 80, 24)
  await h.vt.waitForRender()
  h.writes.length = 0 // only the regular-root History section is asserted
  h.vt.sendInput('\x12')
  await waitFor(() => rowOf(h.vt, 'alpha prompt') >= 0 && rowOf(h.vt, 'beta prompt') >= 0,
    'the regular-root results')
  await h.vt.waitForRender()
  const alphaRow = rowOf(h.vt, 'alpha prompt')
  const betaRow = rowOf(h.vt, 'beta prompt')
  assert.ok(alphaRow >= 0 && betaRow >= 0, `History must open in the regular root:\n${view(h.vt)}`)
  // The seat is keyboard-only here: no mouse buttons, and the ordinary footer
  // region stays reachable.
  assert.equal(rowOf(h.vt, 'Copy All [Alt+C]'), -1, 'the regular root must not paint fullscreen-only mouse buttons')
  const markerBefore = rawView(h.vt).find(line => line.startsWith('> ')) ?? ''
  assert.ok(markerBefore.includes('alpha prompt'), 'the first result is selected')
  // Send a REAL SGR press/click on the OTHER row: with no application mouse it
  // must change nothing at all.
  press(h.vt, betaRow, 4)
  release(h.vt, betaRow, 4)
  await h.vt.waitForRender()
  assert.equal(rawView(h.vt).find(line => line.startsWith('> ')) ?? '', markerBefore,
    'a regular-root SGR click must not move the History selection')
  assert.ok(rowOf(h.vt, 'Input History') >= 0, 'the click must not close the seat')
  assert.equal(h.app.getDraft(), '', 'a regular-root press must never accept')
  // NO application mouse mode was ever enabled (1000/1002/1003/1006), and the
  // regular root never entered the alternate screen: the terminal keeps its own
  // selection/scrollback and its native mouse reporting.
  const mouseMode = /\x1b\[\?100[0236][hl]/
  const altScreen = /\x1b\[\?1049[hl]/
  const offending = h.writes.filter(chunk => mouseMode.test(chunk) || altScreen.test(chunk))
  assert.deepEqual(offending, [],
    `the regular root must write no mouse/alternate-screen mode:\n${JSON.stringify(offending)}`)
  // Keyboard actions still work in the same section.
  h.vt.sendInput('a')
  await h.vt.waitForRender()
  assert.ok(rawView(h.vt).some(line => line.includes('Search: > a')),
    `the regular-root History stays fully keyboard-driven:\n${view(h.vt)}`)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(rowOf(h.vt, 'Input History') < 0, 'Esc must still close the regular-root History')
})

test('fullscreen actions: Copy All [Alt+C] copies the EXACT entry bytes (newline/CJK/trailing spaces)', async () => {
  const prompt = '  leading\n中文行 with trailing  \nlast'
  const h = startApp([row(prompt, 1, '/work/a', 'p1')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'leading')
  const headingRow = rowOf(h.vt, 'Copy All [Alt+C]')
  assert.ok(headingRow >= 0, `the action heading must paint:\n${view(h.vt)}`)
  const col = colOf(h.vt, headingRow, 'Copy All [Alt+C]')
  press(h.vt, headingRow, col + 'Copy All [Alt+C]'.length - 1)
  release(h.vt, headingRow, col + 'Copy All [Alt+C]'.length - 1)
  await waitFor(() => h.notices.at(-1) === 'Copy sent', 'clipboard settlement')
  await h.vt.waitForRender()
  assert.deepEqual(h.copied, [prompt], 'Copy All sends the ORIGINAL stored prompt byte for byte')
  assert.equal(h.notices.at(-1), 'Copy sent')
  assert.equal(h.app.getDraft(), '', 'a copy must never accept into the editor')
})

test('fullscreen actions: Use Selected [Enter] accepts the pressed entry; a page that moved under it refuses', async () => {
  const h = startApp([row('result A', 1, '/work/a', 'id-a')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'result A')
  const headingRow = rowOf(h.vt, 'Use Selected [Enter]')
  const col = colOf(h.vt, headingRow, 'Use Selected [Enter]')
  assert.ok(headingRow >= 0 && col >= 0, `the Use action must paint:\n${view(h.vt)}`)
  press(h.vt, headingRow, col + 1)
  await h.vt.waitForRender()
  // The page is replaced under the SAME painted cells before the release.
  h.rows.length = 0
  h.rows.push(row('result B', 2, '/work/a', 'id-b'))
  await research(h)
  await waitForExactBody(h, 'result B')
  release(h.vt, headingRow, col + 1)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'a button pressed for A must never accept B')

  // Positive control on the SAME panel: the freshly painted button accepts.
  await waitForExactBody(h, 'result B')
  const freshRow = rowOf(h.vt, 'Use Selected [Enter]')
  const freshCol = colOf(h.vt, freshRow, 'Use Selected [Enter]')
  press(h.vt, freshRow, freshCol + 'Use Selected [Enter]'.length - 1)
  release(h.vt, freshRow, freshCol + 'Use Selected [Enter]'.length - 1)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'result B', 'the same-action press+click accepts the pressed entry')
  assert.ok(rowOf(h.vt, 'Copy All [Alt+C]') < 0, 'accepting closes the History seat')
})

test('fullscreen cancellation: Esc closes the seat without exiting or interrupting', async () => {
  let exits = 0
  const h = startApp([row('alpha prompt', 1)], 100, 30, undefined, { onExit: () => { exits += 1 } })
  h.app.setDraft('my draft')
  await h.vt.waitForRender()
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  h.vt.sendInput('\x12')
  await waitFor(() => view(h.vt).includes('alpha prompt'), 'History must open')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!view(h.vt).includes('Input History'),
    `Esc must close the History seat:\n${view(h.vt)}`)
  assert.equal(exits, 0, 'Esc while History owns the seat must never reach the exit/quit admission')
  assert.equal(h.app.getDraft(), 'my draft', 'Esc must leave the draft untouched')
})

test('fullscreen cancellation: a fullscreen swap keeps the SAME panel and drops the stale gesture', async () => {
  const h = startApp([row('alpha prompt', 1, '/work/a', 'id-a'), row('beta prompt', 2, '/work/a', 'id-b')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  h.vt.sendInput('\x1b[B') // select beta
  await waitForExactBody(h, 'beta prompt')
  const actionRow = rowOf(h.vt, 'Use Selected [Enter]')
  assert.ok(actionRow >= 0)
  press(h.vt, actionRow, colOf(h.vt, actionRow, 'Use Selected [Enter]'))
  await h.vt.waitForRender()
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  assert.ok(view(h.vt).includes('Input History'), 'the SAME panel survives the round trip')
  const restoredRow = rowOf(h.vt, 'beta prompt')
  assert.ok(restoredRow >= 0, `the selected result must still paint:\n${view(h.vt)}`)
  assert.ok(rawView(h.vt).some(line => line.startsWith('> ') && line.includes('beta prompt')))
  const restoredActionRow = rowOf(h.vt, 'Use Selected [Enter]')
  assert.ok(restoredActionRow >= 0)
  release(h.vt, restoredActionRow, colOf(h.vt, restoredActionRow, 'Use Selected [Enter]'))
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'a gesture straddling a screen swap must never accept')
  await clickPainted(h, 'Use Selected [Enter]')
  assert.equal(h.app.getDraft(), 'beta prompt', 'a fresh gesture still writes the restored selection')
})

test('fullscreen actions: an action pressed before a resize never fires at the stale geometry', async () => {
  const h = startApp([row('alpha prompt', 1, '/work/a', 'id-a')], 120, 40)
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const headingRow = rowOf(h.vt, 'Use Selected [Enter]')
  const col = colOf(h.vt, headingRow, 'Use Selected [Enter]')
  assert.ok(headingRow >= 0 && col >= 0, `the Use action must paint:\n${view(h.vt)}`)
  press(h.vt, headingRow, col + 1)
  await h.vt.waitForRender()
  // The terminal grows; the stale painted cell must not fire the action (and the
  // alt screen's own liveness/placement fences reject the retargeted click).
  h.vt.resize(120, 41)
  release(h.vt, headingRow, col + 1)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'an action taken against a stale frame must never accept')
  assert.ok(rowOf(h.vt, 'Input History') >= 0, 'the seat stays open')
})

test('cancellation: a pointer press does not survive a Question park/restore round trip', async () => {
  const h = startApp([row('alpha prompt', 1, '/work/a', 'id-a')])
  await openFullscreenHistory(h)
  h.vt.sendInput('alp')
  await waitFor(() => h.searches() === 2, 'the query before park')
  await waitForExactBody(h, 'alpha prompt')
  const headingRow = rowOf(h.vt, 'Use Selected [Enter]')
  const col = colOf(h.vt, headingRow, 'Use Selected [Enter]')
  assert.ok(headingRow >= 0 && col >= 0, `the Use action must paint:\n${view(h.vt)}`)
  press(h.vt, headingRow, col + 1)
  await h.vt.waitForRender()
  const question = h.app.askQuestions([{ id: 'q1', question: 'park the pointer gesture?', options: [{ label: 'Yes' }] }])
  await h.vt.waitForRender()
  assert.ok(!view(h.vt).includes('Input History'), 'the Question parks the History seat')
  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  await question
  await h.vt.waitForRender()
  assert.ok(view(h.vt).includes('Input History'), 'the SAME History seat returns after the settle')
  assert.ok(view(h.vt).includes('Search: > alp'), 'the query survives the park')
  // The press belonged to a frame the parked seat never kept: its release/click
  // must not act.
  release(h.vt, headingRow, col + 1)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), '', 'a gesture taken before the park must never accept after it')
  assert.ok(rowOf(h.vt, 'Input History') >= 0, 'the restored seat stays open')
})

test('fullscreen mouse: a right or middle SGR button can never select, drag or activate', async () => {
  const h = startApp([
    row('alpha prompt', 3, '/work/a', 'id-a'),
    row('beta prompt', 2, '/work/a', 'id-b'),
  ])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const alphaRow = rowOf(h.vt, 'alpha prompt')
  const betaRow = rowOf(h.vt, 'beta prompt')
  const actionRow = rowOf(h.vt, 'Use Selected [Enter]')
  assert.ok(alphaRow >= 0 && betaRow >= 0 && actionRow >= 0,
    `the frame must paint results and actions:\n${view(h.vt)}`)
  const marker = (): string => rawView(h.vt).find(line => line.startsWith('> ')) ?? ''
  const markerBefore = marker()
  assert.ok(markerBefore.includes('alpha prompt'), 'the first result is selected')
  // SGR button codes: 1 = middle, 2 = right (lowercase `m` = release).
  const actionCol = colOf(h.vt, actionRow, 'Use Selected [Enter]') + 1
  for (const button of [1, 2] as const) {
    h.vt.sendInput(`\x1b[<${button};5;${betaRow + 1}M`)
    h.vt.sendInput(`\x1b[<${button};5;${betaRow + 1}m`)
    h.vt.sendInput(`\x1b[<${button};${actionCol};${actionRow + 1}M`)
    h.vt.sendInput(`\x1b[<${button};${actionCol};${actionRow + 1}m`)
    await h.vt.waitForRender()
    assert.equal(marker(), markerBefore, `button ${button} must not move the result selection`)
    assert.equal(h.app.getDraft(), '', `button ${button} must never accept`)
    assert.ok(rowOf(h.vt, 'Input History') >= 0, `button ${button} must not close the seat`)
  }
  // The LEFT button is unaffected in the same frame.
  const betaCol = colOf(h.vt, betaRow, 'beta')
  press(h.vt, betaRow, betaCol + 1)
  release(h.vt, betaRow, betaCol + 1)
  await waitFor(() => marker().includes('beta prompt'), 'the left button selection')
  await h.vt.waitForRender()
  assert.ok(marker().includes('beta prompt'), 'the left button still selects')
})

// Fullscreen footer pointer journeys

/** 0-based row of the first occurrence of `needle`. */
const rowOfText = (vt: VirtualTerminal, needle: string): number =>
  rawView(vt).findIndex(line => line.includes(needle))

/** One real SGR press+release on the FIRST painted cell of `text`. */
async function clickPainted(h: MountedMouseApp, text: string): Promise<void> {
  const row = rowOfText(h.vt, text)
  assert.ok(row >= 0, `the frame must paint '${text}':\n${view(h.vt)}`)
  const col = rawView(h.vt)[row]!.indexOf(text)
  assert.ok(col >= 0)
  press(h.vt, row, col)
  release(h.vt, row, col)
  await h.vt.waitForRender()
}

test('a pure-mouse Scope → result → Use journey replaces the draft and never submits', async () => {
  const h = startApp([
    row('alpha prompt', 3, '/work/a', 'id-a'),
    row('beta prompt', 2, '/work/a', 'id-b'),
  ])
  h.app.setDraft('keep this draft')
  await h.vt.waitForRender()
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  // Scope: the Fullscreen footer's complete span toggles the search scope.
  await clickPainted(h, 'Scope [Tab]')
  await waitFor(() => h.searches() >= 2, 'the scope-triggered search')
  await h.vt.waitForRender()
  assert.ok(h.app.getDraft() === 'keep this draft', 'Scope must never touch the draft')
  await waitForExactBody(h, 'alpha prompt')
  // A result row click only selects.
  const betaRow = rowOf(h.vt, 'beta prompt')
  assert.ok(betaRow >= 0, `the results must paint after the scope change:\n${view(h.vt)}`)
  const betaCol = rawView(h.vt)[betaRow]!.indexOf('beta prompt')
  press(h.vt, betaRow, betaCol)
  release(h.vt, betaRow, betaCol)
  await waitForExactBody(h, 'beta prompt')
  assert.ok(rawView(h.vt).some(line => line.startsWith('> ') && line.includes('beta prompt')))
  assert.equal(h.app.getDraft(), 'keep this draft', 'a result click never accepts')
  // The heading's Use action accepts into the EDITOR without submitting.
  await clickPainted(h, 'Use Selected [Enter]')
  assert.equal(h.app.getDraft(), 'beta prompt', 'the pointer Use replaces the draft with the pressed entry')
  assert.deepEqual(h.submitted, [], 'Use must never submit the editor')
  assert.ok(rowOf(h.vt, 'Input History') < 0, 'accepting closes the History seat')
})

// This case proves the mounted headless SGR route over a structural Remote read
// port. It is not a real Host/wire or physical-mouse qualification.
test('Remote fullscreen mouse: tail wheel and tail click request one page each, narrow Use restores exact bytes, and Cancel preserves the draft', async () => {
  const h = startRemoteTailApp()
  const { vt, port } = h
  const firstLabel = (index: number): string => `first page prompt ${String(index).padStart(2, '0')}`
  const tailLabel = 'tail page first prompt'
  const selectedLine = (): string => rawView(vt).find(line => line.startsWith('> ')) ?? ''
  const useActionVisible = (): boolean => rawView(vt).some(line =>
    line.includes('Use Selected [Enter]') || line.includes('Use [Enter]'))
  const settleSelection = async (label: string): Promise<void> => {
    await waitFor(() => selectedLine().includes(label) && useActionVisible(), `exact painted selection for ${label}`)
    await vt.waitForRender()
  }

  h.app.setDraft('keep this draft')
  await vt.waitForRender()
  await openFullscreenHistory(h)
  await settleSelection(firstLabel(0))
  assert.ok(rawView(vt).some(line => line.includes('[Current Session]')
    && line.includes('All Directories')), `the Remote session scope must be distinguishable:\n${view(vt)}`)
  assert.deepEqual(port.searchCalls[0], {
    scope: 'session', sessionId: REMOTE_MOUSE_SESSION, query: '', limit: 25,
  })

  // A wheel whose pointer is at the visible list bottom only moves one real
  // selection; the loaded tail is still far outside this viewport.
  const previewRow = rowOf(vt, 'Preview ')
  const visibleListBottom = rawView(vt).reduce((last, line, index) =>
    index < previewRow && line.includes('first page prompt') ? index : last, -1)
  assert.ok(visibleListBottom >= 0, `the first page must paint a real list:\n${view(vt)}`)
  wheelDown(vt, visibleListBottom, 4)
  await settleSelection(firstLabel(1))
  assert.equal(port.searchCalls.length, 1, 'the visible viewport bottom must not request More')

  let selectedIndex = 1
  const wheelTo = async (target: number): Promise<void> => {
    while (selectedIndex < target) {
      const label = firstLabel(selectedIndex)
      const listRow = rowOf(vt, label)
      assert.ok(listRow >= 0, `the current result must be painted: ${label}\n${view(vt)}`)
      wheelDown(vt, listRow, colOf(vt, listRow, label))
      selectedIndex += 1
      await settleSelection(firstLabel(selectedIndex))
    }
  }
  await wheelTo(23)
  assert.equal(port.searchCalls.length, 1, 'navigation before the loaded tail requests no More')

  // Arm a real press, then wheel to the tail. The wheel revokes that gesture;
  // its later release/click must not replay against the newly published frame.
  const penultimateRow = rowOf(vt, firstLabel(23))
  const penultimateCol = colOf(vt, penultimateRow, firstLabel(23))
  press(vt, penultimateRow, penultimateCol)
  await vt.waitForRender()
  port.holdMore = true
  wheelDown(vt, penultimateRow, penultimateCol)
  await waitFor(() => port.searchCalls.length === 2, 'the wheel-to-tail continuation request')
  await vt.waitForRender()
  await waitFor(() => view(vt).includes('Loading more…'), 'the painted pending More state')
  assert.ok(selectedLine().includes(firstLabel(24)), 'the loaded tail stays selected while More is pending')
  assert.deepEqual(port.searchCalls[1], {
    scope: 'session', sessionId: REMOTE_MOUSE_SESSION, query: '', limit: 25, cursor: 'cursor-25',
  })

  release(vt, penultimateRow, penultimateCol)
  await vt.waitForRender()
  const pendingTailRow = rowOf(vt, firstLabel(24))
  wheelDown(vt, pendingTailRow, colOf(vt, pendingTailRow, firstLabel(24)))
  await vt.waitForRender()
  assert.equal(port.searchCalls.length, 2, 'a stale release and pending wheel start no second request')
  assert.ok(selectedLine().includes(firstLabel(24)), 'pending navigation keeps the selected tail')

  port.releaseMore()
  await waitFor(() => view(vt).includes('Results · 27 shown')
    && selectedLine().includes(firstLabel(24)) && useActionVisible(), 'the appended page')
  await vt.waitForRender()
  assert.equal(port.searchCalls.length, 2, 'the released continuation appends exactly once')

  const appendedFirstRow = rowOf(vt, tailLabel)
  assert.ok(appendedFirstRow >= 0, `the appended first row must be visible:\n${view(vt)}`)
  wheelDown(vt, appendedFirstRow, colOf(vt, appendedFirstRow, tailLabel))
  await settleSelection(tailLabel)
  assert.equal(port.searchCalls.length, 2, 'selecting inside the exhausted appended page requests no More')

  const previewHeading = (): string => rawView(vt).find(line =>
    line.includes('Preview ') && line.includes('/')) ?? ''
  const headingBefore = previewHeading()
  assert.ok(headingBefore.includes('1-'), `the long exact Preview starts at its first row: ${headingBefore}`)
  wheelDown(vt, rowOf(vt, 'Preview ') + 1, 4)
  await vt.waitForRender()
  assert.notEqual(previewHeading(), headingBefore, 'the Preview wheel scrolls the exact Preview')
  assert.ok(selectedLine().includes(tailLabel), 'the Preview wheel does not move the result selection')
  assert.equal(port.searchCalls.length, 2, 'the Preview wheel never requests More')

  // The same Remote exact-body action must survive the existing narrow Footer
  // fallback, then write the editor without submitting.
  vt.resize(44, 20)
  await waitFor(() => selectedLine().includes(tailLabel)
    && rawView(vt).some(line => line.includes('Use [Enter]')), 'the narrow Remote Use fallback')
  await vt.waitForRender()
  await clickPainted(h, 'Use [Enter]')
  assert.equal(h.app.getDraft(), remoteTailText, 'pointer Use restores the exact multi-line Remote body')
  assert.deepEqual(h.submitted, [], 'Use never submits the editor')
  assert.ok(rowOf(vt, 'Input History') < 0, 'Use closes the History seat')

  // Reopen with enough list rows to paint the tail beside the penultimate row,
  // then let the real tail click own the continuation request.
  vt.resize(80, 24)
  await vt.waitForRender()
  vt.sendInput('\x12')
  await settleSelection(firstLabel(0))
  assert.equal(port.searchCalls.length, 3, 'reopen starts one fresh first-page request')
  assert.equal(port.searchCalls[2]?.cursor, undefined)
  selectedIndex = 0
  await wheelTo(23)
  const reopenedTailRow = rowOf(vt, firstLabel(24))
  assert.ok(reopenedTailRow >= 0, `the reopened tail must be painted:\n${view(vt)}`)
  const reopenedTailCol = colOf(vt, reopenedTailRow, firstLabel(24))
  port.holdMore = true
  press(vt, reopenedTailRow, reopenedTailCol)
  await waitFor(() => port.searchCalls.length === 4, 'the reopened tail-click continuation request')
  await vt.waitForRender()
  await waitFor(() => view(vt).includes('Loading more…'), 'the reopened pending More frame')
  assert.deepEqual(port.searchCalls[3], {
    scope: 'session', sessionId: REMOTE_MOUSE_SESSION, query: '', limit: 25, cursor: 'cursor-25',
  })
  release(vt, reopenedTailRow, reopenedTailCol)
  await vt.waitForRender()
  assert.equal(port.searchCalls.length, 4, 'the tail release/click does not duplicate the press request')

  await clickPainted(h, 'Cancel [Esc]')
  assert.ok(rowOf(vt, 'Input History') < 0, 'pointer Cancel closes the pending Remote seat')
  assert.equal(h.app.getDraft(), remoteTailText, 'pointer Cancel preserves the accepted draft')
  assert.deepEqual(h.submitted, [], 'the complete pointer journey never submits')
  assert.equal(h.exits(), 0, 'pointer Cancel never reaches application exit')
  assert.equal(h.app.isDisposed(), false, 'pointer Cancel leaves the app alive')
  assert.equal(port.moreSignal?.aborted, true, 'Cancel aborts the held continuation')
  port.releaseMore()
  await vt.waitForRender()
  assert.equal(h.app.getDraft(), remoteTailText, 'the cancelled continuation cannot rewrite the draft')
  assert.equal(port.searchCalls.length, 4)
})

test('the Footer Cancel closes the empty page and keeps the draft and the app alive', async () => {
  let exits = 0
  const h = startApp([], 80, 24, undefined, { onExit: () => { exits += 1 } })
  h.app.setDraft('my draft')
  await h.vt.waitForRender()
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  h.vt.sendInput('\x12')
  await waitFor(() => view(h.vt).includes('Input History') && rawView(h.vt).some(line => line.includes('No matches')),
    'the empty History seat')
  await h.vt.waitForRender()
  await clickPainted(h, 'Cancel [Esc]')
  assert.ok(!view(h.vt).includes('Input History'), `the Footer Cancel closes the seat:\n${view(h.vt)}`)
  assert.equal(h.app.getDraft(), 'my draft', 'closing must leave the draft untouched')
  assert.equal(exits, 0, 'closing History must never exit the TUI')
})

test('the narrow Footer Use fallback accepts when the heading dropped its button', async () => {
  const h = startApp([row('narrow prompt', 1, '/work/a', 'id-n')], 44, 20)
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'narrow prompt')
  const heading = rawView(h.vt).find(line => line.includes('Preview')) ?? ''
  assert.ok(!heading.includes('Use Selected [Enter]'), `the 44-column heading drops Use:\n${heading}`)
  const footer = rawView(h.vt).find(line => line.includes('Cancel [Esc]')) ?? ''
  assert.ok(footer.includes('Use [Enter]'), `the Footer carries the same-semantics fallback:\n${footer}`)
  await clickPainted(h, 'Use [Enter]')
  assert.equal(h.app.getDraft(), 'narrow prompt', 'the fallback enters the editor through the SAME accept path')
  assert.deepEqual(h.submitted, [], 'the fallback never submits')
})

test('Expand [F2] changes only the seat presentation and the Footer verb follows', async () => {
  const h = startApp([row('alpha prompt', 1, '/work/a', 'id-a')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const before = rowOf(h.vt, 'Input History')
  assert.ok(before >= 0)
  const expand = rawView(h.vt).find(line => line.includes('Expand [F2]'))
  assert.ok(expand !== undefined, `the Footer offers the F2 expand span:\n${view(h.vt)}`)
  await clickPainted(h, 'Expand [F2]')
  const after = rowOf(h.vt, 'Input History')
  assert.ok(after >= 0 && after < before, `expanding grows the seat upward (${before} → ${after}):\n${view(h.vt)}`)
  assert.ok(rawView(h.vt).some(line => line.includes('Collapse [F2]')), 'the verb names the REAL next effect')
  assert.equal(h.app.getDraft(), '', 'a presentation toggle never writes the editor')
  await clickPainted(h, 'Collapse [F2]')
  assert.equal(rowOf(h.vt, 'Input History'), before, 'collapsing restores the normal share')
})

test('a Footer Cancel pressed before a Question park never acts after the restore', async () => {
  const h = startApp([row('alpha prompt', 1, '/work/a', 'id-a')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const footerRow = rowOf(h.vt, 'Cancel [Esc]')
  const footerCol = rawView(h.vt)[footerRow]!.indexOf('Cancel [Esc]')
  assert.ok(footerRow >= 0 && footerCol >= 0)
  press(h.vt, footerRow, footerCol)
  await h.vt.waitForRender()
  const question = h.app.askQuestions([{ id: 'q1', question: 'park the footer gesture?', options: [{ label: 'Yes' }] }])
  await h.vt.waitForRender()
  assert.ok(!view(h.vt).includes('Input History'), 'the Question parks the History seat')
  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  await question
  await h.vt.waitForRender()
  assert.ok(view(h.vt).includes('Input History'), 'the SAME History seat returns')
  release(h.vt, footerRow, footerCol)
  await h.vt.waitForRender()
  assert.ok(view(h.vt).includes('Input History'), 'the stale footer release must not close the restored seat')
  assert.equal(h.app.getDraft(), '', 'the stale release never accepts')
})

test('a pure-mouse Header scope → result → Use journey writes the editor draft without submitting', async () => {
  const h = startApp([
    row('alpha prompt', 3, '/work/a', 'id-a'),
    row('beta prompt', 2, '/work/a', 'id-b'),
  ], 100, 30, 'ses_a')
  h.app.setDraft('keep this draft')
  await h.vt.waitForRender()
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const header = rawView(h.vt).find(line => line.includes('Input History')) ?? ''
  assert.ok(header.includes('[Current Session]')
    && header.includes('Current Directory')
    && header.includes('All Directories'), `the Session header paints three labels:\n${header}`)
  const before = h.searches()
  await clickPainted(h, 'All Directories')
  await waitFor(() => h.searches() > before, 'the direct scope search')
  await waitForExactBody(h, 'alpha prompt')
  assert.ok(rawView(h.vt).some(line => line.includes('[All Directories]')),
    `the Header click selects All directly:\n${view(h.vt)}`)
  assert.equal(h.app.getDraft(), 'keep this draft', 'a scope click never touches the draft')
  // A result row click only selects; the explicit Use action is the one write.
  const betaRow = rowOf(h.vt, 'beta prompt')
  assert.ok(betaRow >= 0, `the All page paints beta:\n${view(h.vt)}`)
  press(h.vt, betaRow, colOf(h.vt, betaRow, 'beta prompt'))
  release(h.vt, betaRow, colOf(h.vt, betaRow, 'beta prompt'))
  await waitForExactBody(h, 'beta prompt')
  await clickPainted(h, 'Use Selected [Enter]')
  assert.equal(h.app.getDraft(), 'beta prompt', 'Use writes the pressed result into the draft')
  assert.deepEqual(h.submitted, [], 'the pointer journey never submits')
})

test('a Header scope press never survives resize or a Question park, while Footer Scope still cycles', async () => {
  const h = startApp([row('alpha prompt', 1, '/work/a', 'id-a')])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const header = rawView(h.vt).find(line => line.includes('Input History')) ?? ''
  assert.ok(header.includes('[All Directories]'), `a sessionless Remote open starts on All:\n${header}`)
  assert.ok(header.includes('Current Directory'), `the proven Directory stays available:\n${header}`)
  const dirRow = rowOf(h.vt, 'Current Directory')
  const dirCol = colOf(h.vt, dirRow, 'Current Directory')
  assert.ok(dirRow >= 0 && dirCol >= 0, `the Directory label must paint:\n${view(h.vt)}`)
  assert.equal(h.searches(), 1, 'the initial All search is the only request')
  press(h.vt, dirRow, dirCol)
  await h.vt.waitForRender()
  h.vt.resize(90, 30)
  await h.vt.waitForRender()
  release(h.vt, dirRow, dirCol)
  await h.vt.waitForRender()
  assert.ok(rawView(h.vt).some(line => line.includes('[All Directories]')),
    `a resize must retire the Header press:\n${view(h.vt)}`)
  assert.equal(h.searches(), 1, 'the resize-stale Header release starts no search')
  // A Question parks the seat; the restored frame must not consume the old press.
  const restoredRow = rowOf(h.vt, 'Current Directory')
  const restoredCol = colOf(h.vt, restoredRow, 'Current Directory')
  press(h.vt, restoredRow, restoredCol)
  await h.vt.waitForRender()
  const question = h.app.askQuestions([{ id: 'q1', question: 'park the header press?', options: [{ label: 'Yes' }] }])
  await h.vt.waitForRender()
  assert.ok(!view(h.vt).includes('Input History'), 'the Question parks History')
  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  await question
  await h.vt.waitForRender()
  release(h.vt, restoredRow, restoredCol)
  await h.vt.waitForRender()
  assert.ok(rawView(h.vt).some(line => line.includes('[All Directories]')),
    `the restored Header stays on All:\n${view(h.vt)}`)
  assert.equal(h.searches(), 1, 'the park-stale Header release starts no search')
  // Footer Scope [Tab] keeps the original cycle semantics All -> Directory.
  const searches = h.searches()
  await clickPainted(h, 'Scope [Tab]')
  await waitFor(() => h.searches() > searches, 'the Footer Scope search')
  await waitForExactBody(h, 'alpha prompt')
  assert.ok(rawView(h.vt).some(line => line.includes('[Current Directory]')),
    `Footer Scope still cycles:\n${view(h.vt)}`)
})

test('a real wheel between a Footer Cancel/Scope press and release is inert', async () => {
  const h = startApp([
    row('alpha prompt', 3, '/work/a', 'id-a'),
    row('beta prompt', 2, '/work/a', 'id-b'),
  ])
  await openFullscreenHistory(h)
  await waitForExactBody(h, 'alpha prompt')
  const frame = rawView(h.vt)
  const footerRow = rowOfText(h.vt, 'Cancel [Esc]')
  const footerLine = frame[footerRow]!
  const cancelCol = footerLine.indexOf('Cancel [Esc]')
  const scopeCol = footerLine.indexOf('Scope [Tab]')
  const selectedBefore = frame.find(line => line.startsWith('> ')) ?? ''
  const listRow = rowOf(h.vt, 'beta prompt')
  assert.ok(footerRow >= 0 && cancelCol >= 0 && scopeCol >= 0 && listRow >= 0)

  // Press Cancel, wheel the list, then release on the pressed footer cell.
  press(h.vt, footerRow, cancelCol)
  await h.vt.waitForRender()
  wheelDown(h.vt, listRow, 4)
  await h.vt.waitForRender()
  assert.notEqual(rawView(h.vt).find(line => line.startsWith('> ')) ?? '', selectedBefore,
    'the wheel really moved the result selection between press and release')
  release(h.vt, footerRow, cancelCol)
  await h.vt.waitForRender()
  assert.ok(view(h.vt).includes('Input History'),
    `a wheel between the Footer Cancel press and release must not close the seat:\n${view(h.vt)}`)

  // Press Scope, wheel, then release: the old scope action must not replay.
  await waitForExactBody(h, 'beta prompt')
  const scopeFrame = rawView(h.vt)
  const scopeFooter = rowOf(h.vt, 'Cancel [Esc]')
  const scopeText = scopeFrame[scopeFooter]!
  const nextScopeCol = scopeText.indexOf('Scope [Tab]')
  const scopeBefore = scopeFrame.find(line => line.includes('Scope: ')) ?? ''
  press(h.vt, scopeFooter, nextScopeCol)
  await h.vt.waitForRender()
  wheelDown(h.vt, rowOf(h.vt, 'alpha prompt'), 4)
  await h.vt.waitForRender()
  release(h.vt, scopeFooter, nextScopeCol)
  await h.vt.waitForRender()
  assert.equal(rawView(h.vt).find(line => line.includes('Scope: ')) ?? '', scopeBefore,
    'the wheel-scrolled Scope press changed no scope')

  // A fresh independent press still performs each action exactly once.
  const freshFrame = rawView(h.vt)
  const freshFooter = rowOf(h.vt, 'Cancel [Esc]')
  const freshText = freshFrame[freshFooter]!
  const freshCancelCol = freshText.indexOf('Cancel [Esc]')
  press(h.vt, freshFooter, freshCancelCol)
  release(h.vt, freshFooter, freshCancelCol)
  await h.vt.waitForRender()
  assert.ok(!view(h.vt).includes('Input History'), 'a fresh Footer Cancel click still closes the seat')
})


test('History keeps the flush editor seat, query and selected result across resize and screen rebind', async () => {
  const h = startApp([row('entry alpha', 1), row('entry beta', 2)], 120, 30)
  h.app.setTranscript([{ kind: 'assistant', turn: 0, text: 'transcript marker above the seat' }])
  await h.vt.waitForRender()
  h.vt.sendInput('original draft')
  h.vt.sendInput('\x12')
  await waitFor(() => h.searches() === 1 && rowOf(h.vt, 'entry alpha') >= 0, 'initial history results')
  const header = rowOf(h.vt, 'Input History')
  assert.ok(rowOf(h.vt, 'transcript marker above the seat') >= 0)
  assert.ok(header > rowOf(h.vt, 'transcript marker above the seat'))
  assert.ok(rawView(h.vt)[header]?.startsWith(' Input History'))
  assert.ok(view(h.vt).includes('Esc cancel'))

  h.vt.sendInput('entry')
  await waitFor(() => h.searches() === 2, 'the edited query')
  await waitFor(() => rowOf(h.vt, 'entry alpha') >= 0, 'the edited query result')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[B')
  await waitForExactBody(h, 'entry beta')
  assert.ok(rawView(h.vt).some(line => line.startsWith('> ') && line.includes('entry beta')),
    `the Down selects entry beta:\n${view(h.vt)}`)
  const assertSelection = (): void => {
    const frame = rawView(h.vt)
    assert.ok(view(h.vt).includes('Search: > entry'), view(h.vt))
    assert.ok(frame.some(line => line.includes('entry beta') && line.startsWith('> ')), view(h.vt))
    assert.equal(h.searches(), 2, 'presentation changes do not restart the query')
  }
  assertSelection()
  h.vt.resize(50, 10)
  await h.vt.waitForRender()
  assertSelection()
  assert.ok(view(h.vt).includes('Esc cancel'))
  h.vt.resize(120, 40)
  await h.vt.waitForRender()
  assertSelection()
  assert.ok(visibleWidth(rawView(h.vt)[rowOf(h.vt, 'Input History')]!.trimEnd()) > 80)
  assert.ok(view(h.vt).includes('Current Directory'))
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  assertSelection()
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  assertSelection()

  await waitForExactBody(h, 'entry beta')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'entry beta')
  assert.deepEqual(h.submitted, [])
  h.vt.sendInput('!')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'entry beta!')
})
