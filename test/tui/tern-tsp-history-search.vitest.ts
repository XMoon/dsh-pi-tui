/**
 * TSP I-E: the `Ctrl+R` input-history search seat on the REAL SDK mount.
 *
 * Every case drives the production `mountTspRenderer` with its production
 * `bindHistorySearch` install over the shipped `@stencil-hq/tern` SDK and the
 * scripted tty pane, and asserts on the WIRE: the card's own reconciled nodes,
 * the ONE controlled composer's props, the `focus`/`reveal`/`scroll` ops the
 * mount actually issued, and the bound application handlers. A key is delivered
 * as raw terminal bytes and decoded by the SDK's own keyboard; a click is a
 * pane event addressed at the node id the SDK assigned in the committed frame.
 *
 * The History authority is the official Remote accepted-history seat
 * (`createRemoteHistorySeat`) over a structural `HistorySearchReadPort` returning
 * official `HistorySearchResponse`/`HistoryReadTextResponse` DTOs and a
 * structural `RemoteHistoryOpenScope`. The retired local history source has no
 * production path here.
 *
 * Every PRESENCE claim waits an authoritative predicate (a settled Remote
 * request, a painted row, the verified exact body readiness, an op on the
 * wire); every ABSENCE claim waits one named bounded window tied to the Remote
 * seat's default 75 ms debounce. A query-round claim waits the REQUEST, never a
 * frame count.
 *
 * EVIDENCE LEVEL: SDK mount + wire. STANDS-IN: the scripted pane is not a
 * physical Tern client, the Host read port is scripted (the real Host store,
 * Remote wire and admission have their own runtime/integration/qualification
 * suites), and the application above the mount is the renderer's own bound
 * handlers (the real `SurfaceRuntime` -> mount -> seat binding and the Session
 * currentness authority are `test/app/tern-tsp-history-search-composition.vitest.ts`).
 *
 * What THIS file owns and no other lane proves: the frozen seat priority and
 * key table over the REAL SDK input route (a consumed key never reaches the
 * Composer reducer, `Enter` never submits, `Esc`/`Ctrl+C` never cancel the
 * Agent), the Select-vs-Restore/Copy pointer split, the retired-frame and
 * stale-selection refusals, the Modal park and resume of the SAME instance, the
 * Remote body-readiness gating of exact Copy/Restore on the wire, the
 * capability-negative statement and the held-submission restore refusal.
 * @module @xmoon76/dsh-pi-tui/tern-tsp-history-search.vitest
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'vitest'
import { connect, type Session } from '@stencil-hq/tern'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import type {
  HistoryReadTextRequest,
  HistoryReadTextResponse,
  HistorySearchItem,
  HistorySearchRequest,
  HistorySearchResponse,
  HistorySessionRecallRequest,
  HistorySessionRecallResponse,
} from '../../src/runtime/history-search-dto.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type {
  RemoteHistoryDirectoryState,
  RemoteHistoryOpenScope,
} from '../../src/client/history/remote-scope.ts'
import { createRemoteHistorySeat } from '../../src/runtime/history-search-seat.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import type { TspHistorySearchBinding } from '../../src/app/surface/runtime.ts'
import { emptyStatusSnapshot } from '../../src/domain/status/types.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import {
  createTspHistorySearch,
  type TspHistorySearchPorts,
  type TspHistorySearchSeat,
} from '../../src/tui/tsp/history-search.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import { clickNodeById, surfaceTexts, wireNodes } from '../support/tsp-picker-wire.ts'

/** The Remote seat's default debounce is 75 ms. The bounded absence window
 *  covers three debounce intervals plus the SDK's own input dispatch. */
const REMOTE_DEBOUNCE_MS = 75
const ABSENCE_WINDOW_MS = REMOTE_DEBOUNCE_MS * 3

const CTRL_R = '\u0012'
const ENTER = '\r'
const ESCAPE = '\u001b'
const CTRL_C = '\u0003'
const CTRL_V = String.fromCharCode(22)
const TAB = '\t'
const SHIFT_TAB = '\u001b[27;2Z'
const UP = '\u001b[A'
const LEFT = '\u001b[D'
const RIGHT = '\u001b[C'
const DOWN = '\u001b[B'
const PAGE_DOWN = '\u001b[6~'
const F2 = '\u001bOQ'
const ALT_UP = '\u001b[1;3A'
const ALT_DOWN = '\u001b[1;3B'
const ALT_C = '\u001bc'
const BACKSPACE = '\u007f'
const DELETE = '\u001b[3~'
const HOME = '\u001b[H'
const END = '\u001b[F'

const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** One seeded Host row. `ts` is absolute so a painted age never rides the clock. */
interface SeedRow {
  readonly content: string
  readonly cwd?: string | null
  readonly ts?: number
  readonly sessionId?: string
}

interface RowEntry {
  readonly content: string
  readonly item: HistorySearchItem
}

interface HeldSearch {
  readonly request: HistorySearchRequest
  readonly signal: AbortSignal
}

/** The narrow structural Host read: literal substring filter, real DTO pages,
 *  exact chunked body reads, and explicit hold/failure controls for the cases
 *  that need an observable in-flight Remote round. */
class ScriptedHistoryReadPort implements HistorySearchReadPort {
  readonly searchRequests: HistorySearchRequest[] = []
  readonly readRequests: HistoryReadTextRequest[] = []
  readonly searchSignals: AbortSignal[] = []
  private readonly initialEntries: RowEntry[] = []
  private readonly texts = new Map<string, string>()
  private nextMessageIndex = 0
  private armedHold = false
  private failures = 0
  private pendingHeld: {
    readonly request: HistorySearchRequest
    readonly signal: AbortSignal
    readonly resolve: (response: HistorySearchResponse) => void
  } | undefined

  constructor(rows: readonly SeedRow[]) {
    for (const row of rows) this.initialEntries.push(this.addEntry(row))
  }

  private addEntry(row: SeedRow): RowEntry {
    const index = this.nextMessageIndex
    this.nextMessageIndex += 1
    const sessionId = row.sessionId ?? 'ses_a'
    const messageId = `m${String(index)}`
    const content = row.content
    const contentSha256 = sha256(content)
    this.texts.set(`${sessionId}\u0000${messageId}`, content)
    return {
      content,
      item: {
        sessionId,
        messageId,
        firstEventSeq: index + 1,
        acceptedAt: row.ts ?? 1_700_000_000_000 + index * 60_000,
        effectiveCwd: row.cwd === undefined ? '/work/alpha' : row.cwd,
        preview: content.split('\n')[0] ?? '',
        contentLength: content.length,
        contentSha256,
        hasNonText: false,
      },
    }
  }

  private matches(request: HistorySearchRequest, entry: RowEntry): boolean {
    if (request.scope === 'session' && entry.item.sessionId !== request.sessionId) return false
    if (request.scope === 'directory' && entry.item.effectiveCwd !== request.cwd) return false
    return request.query === ''
      || entry.content.toLowerCase().includes(request.query.toLowerCase())
  }

  private pageFor(request: HistorySearchRequest): HistorySearchResponse {
    const matched = this.initialEntries.filter(entry => this.matches(request, entry))
    let start = 0
    if (request.cursor !== undefined) {
      const parsed = /^cursor-(\d+)$/u.exec(request.cursor)
      assert.ok(parsed, `unexpected scripted cursor ${JSON.stringify(request.cursor)}`)
      start = Number(parsed[1])
    }
    const end = Math.min(matched.length, start + request.limit)
    return {
      kind: 'ready',
      generation: 'gen-1',
      items: matched.slice(start, end).map(entry => entry.item),
      nextCursor: end < matched.length ? `cursor-${String(end)}` : null,
    }
  }

  holdNext(): void {
    this.armedHold = true
  }

  failNext(): void {
    this.failures += 1
  }

  held(): HeldSearch {
    const pending = this.pendingHeld
    assert.ok(pending, 'the seat issued the expected held Remote read')
    return { request: pending.request, signal: pending.signal }
  }

  resolveHeld(rows: readonly SeedRow[] = []): void {
    const pending = this.pendingHeld
    assert.ok(pending, 'a held Remote search exists')
    this.pendingHeld = undefined
    const entries = rows.map(row => this.addEntry(row))
    pending.resolve({
      kind: 'ready',
      generation: 'gen-1',
      items: entries.map(entry => entry.item),
      nextCursor: null,
    })
  }

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.searchRequests.push(request)
    this.searchSignals.push(signal)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (this.failures > 0) {
      this.failures -= 1
      throw new Error('simulated read failure')
    }
    if (this.armedHold || request.query === 'hold') {
      this.armedHold = false
      assert.equal(this.pendingHeld, undefined, 'only one scripted search is held at a time')
      let resolve!: (response: HistorySearchResponse) => void
      const promise = new Promise<HistorySearchResponse>((accept) => { resolve = accept })
      this.pendingHeld = { request, signal, resolve }
      return promise
    }
    return this.pageFor(request)
  }

  async readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse> {
    this.readRequests.push(request)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const text = this.texts.get(`${request.sessionId}\u0000${request.messageId}`)
    if (text === undefined) return { kind: 'unavailable', reason: 'not-found' }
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

const DEFAULT_ROWS: readonly SeedRow[] = [
  { content: 'alpha one' },
  { content: 'beta two about tern' },
  { content: 'gamma three\nwith a second line' },
]

interface TestScope {
  readonly face: RemoteHistoryOpenScope
  readonly sessionId: string | undefined
  disposeCount(): number
  subscribeCount(): number
  invalidate(): void
  setDirectory(next: RemoteHistoryDirectoryState): void
}

function createScope(
  sessionId: string | undefined,
  options: {
    readonly isCurrent?: () => boolean
    readonly directory?: RemoteHistoryDirectoryState
  } = {},
): TestScope {
  let disposed = 0
  let subscriptions = 0
  let invalidated = false
  let directory: RemoteHistoryDirectoryState = options.directory ?? {
    available: true,
    cwd: '/work/alpha',
  }
  const listeners = new Set<() => void>()
  const face: RemoteHistoryOpenScope = {
    initialScope: sessionId === undefined ? 'all' : 'session',
    directory: () => directory,
    isCurrent: () => !invalidated && disposed === 0 && (options.isCurrent?.() ?? true),
    subscribe(listener) {
      subscriptions += 1
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      disposed += 1
      listeners.clear()
    },
  }
  return {
    face,
    sessionId,
    disposeCount: () => disposed,
    subscribeCount: () => subscriptions,
    invalidate() {
      invalidated = true
      for (const listener of [...listeners]) listener()
    },
    setDirectory(next) {
      directory = next
      for (const listener of [...listeners]) listener()
    },
  }
}

interface HistoryPane {
  readonly pane: TspPane
  readonly renderer: TspRenderer
  readonly session: Session
  readonly port: ScriptedHistoryReadPort
  readonly scopes: TestScope[]
  readonly calls: Record<'submits' | 'cancels' | 'exits' | 'steers' | 'pastes' | 'notes' | 'receipts', number>
  readonly copies: string[]
  readonly requests: HistorySearchRequest[]
  holdNext(): void
  resolveHeld(rows?: readonly SeedRow[]): void
  composer(): { text: string; cursor: number }
  actionsEnabled(): boolean
  cardPainted(): boolean
  cardSerials(): string[]
  texts(): string[]
  selected(): string[]
  queryField(): { text: string; cursor: number } | undefined
  ops(kind: 'focus' | 'reveal' | 'scroll'): string[][]
  ids(match: RegExp): string[]
  roleIds(role: string): string[]
  key(bytes: string): void
  click(id: string): void
  clickRefused(id: string): void
  painted(predicate: () => boolean, label: string): Promise<void>
  observeAbsence(): Promise<void>
}

interface MountOptions {
  /** `'none'` mounts a renderer with NO History plane (the unbound negative). */
  readonly binding?: TspHistorySearchBinding | 'none'
  /** `false` advertises a pane that never negotiated the card's kinds/scroll. */
  readonly historySearch?: boolean
  readonly rows?: readonly SeedRow[]
  /** `null` = a sessionless start (no live Session identity at open). */
  readonly sessionId?: string | null
  readonly isCurrent?: () => boolean
  readonly directory?: RemoteHistoryDirectoryState
  readonly copyResult?: (text: string) => Promise<boolean>
  readonly nativeInteraction?: boolean
  readonly modelPicker?: boolean
  readonly onFatal?: (error: unknown) => void
}

async function mountHistoryPane(
  t: TestContext,
  options: MountOptions = {},
): Promise<HistoryPane> {
  const pane = installTspPane({
    composerActions: true,
    ...(options.historySearch === false ? {} : { historySearch: true }),
    ...(options.nativeInteraction === true ? { nativeInteraction: true } : {}),
    ...(options.modelPicker === true ? { modelPicker: true } : {}),
  })
  const life = testLifecycle({ after: t.onTestFinished })
  life.defer(() => pane.restore())
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session, 'the scripted pane connects through the shipped SDK')

  const port = new ScriptedHistoryReadPort(options.rows ?? DEFAULT_ROWS)
  const sessionId = options.sessionId === undefined
    ? 'ses_a'
    : options.sessionId === null ? undefined : options.sessionId
  const scopes: TestScope[] = []
  const calls = { submits: 0, cancels: 0, exits: 0, steers: 0, pastes: 0, notes: 0, receipts: 0 }
  const copies: string[] = []
  const renderer = mountTspRenderer(session, {
    copyVisual: async (text) => {
      copies.push(text)
      return options.copyResult === undefined ? true : options.copyResult(text)
    },
    requestExit: () => { calls.exits += 1 },
    onFatal: options.onFatal ?? ((error) => { throw error }),
  })
  life.defer(() => renderer.dispose())
  if (options.binding !== 'none') {
    renderer.bindHistorySearch(options.binding ?? {
      captureScope: () => {
        const scope = createScope(sessionId, {
          ...(options.isCurrent === undefined ? {} : { isCurrent: options.isCurrent }),
          ...(options.directory === undefined ? {} : { directory: options.directory }),
        })
        scopes.push(scope)
        return { sessionId, isCurrent: () => scope.face.isCurrent(), remote: scope.face }
      },
      read: port,
      diag: QUIET_DIAG,
      createRemoteSeat: createRemoteHistorySeat,
    })
  }
  renderer.bindInput({
    exit: () => { calls.exits += 1 },
    cancel: () => { calls.cancels += 1 },
    submit: () => { calls.submits += 1 },
    steer: () => { calls.steers += 1 },
    pasteMedia: () => { calls.pastes += 1 },
    pastedPath: () => { calls.receipts += 1 },
    selectPermission: () => {},
    admitPastedPathDelivery: () => true,
    shouldRememberInput: () => true,
    noteUserInput: () => { calls.notes += 1 },
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker: () => {},
    openModelQuick: () => {},
    modelPickerAvailable: () => false,
    openSessionBrowser: () => {},
    sessionBrowserAvailable: () => false, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => false,
  })
  renderer.bindStatusReader({ snapshot: () => emptyStatusSnapshot() })
  renderer.display.commitDisplaySubject({}, {}, undefined)
  // The mount's own committed frame is the readiness fact — no timed window.
  await waitUntil('the mount painted its composer editor',
    () => wireNodes(pane).some(node => node.id === 'dock.quiet-composer.composer'))

  return {
    pane,
    renderer,
    session,
    port,
    scopes,
    calls,
    copies,
    requests: port.searchRequests,
    holdNext: () => port.holdNext(),
    resolveHeld: (rows = []) => port.resolveHeld(rows),
    composer: () => {
      const node = wireNodes(pane).find(candidate => candidate.id === 'dock.quiet-composer.composer')
      return { text: String(node?.p.text ?? ''), cursor: Number(node?.p.cursor ?? 0) }
    },
    actionsEnabled: () => {
      const copy = wireNodes(pane).find(node => /-copy$/u.test(node.id))
      if (copy === undefined) return false
      const attrs = copy.p['attrs'] as Record<string, unknown> | undefined
      return attrs?.['aria-disabled'] !== 'true'
    },
    cardPainted: () => wireNodes(pane).some(node => node.id.includes('history-card')),
    cardSerials: () => [...new Set(wireNodes(pane)
      .map(node => node.id.match(/history-card-\d+/)?.[0])
      .filter((id): id is string => id !== undefined))],
    texts: () => surfaceTexts(pane, 's1'),
    selected: () => surfaceTexts(pane, 's1').filter(text => text.startsWith('›')),
    queryField: () => {
      const node = wireNodes(pane).find(candidate => /-query$/.test(candidate.id))
      if (node === undefined) return undefined
      return { text: String(node.p.text ?? ''), cursor: Number(node.p.cursor ?? 0) }
    },
    ops: (kind) => pane.frames()
      .flatMap(frame => frame.ops.filter(op => op[0] === kind))
      .map(op => op.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry ?? null))),
    ids: (match) => wireNodes(pane).map(node => node.id).filter(id => match.test(id)),
    roleIds: (role) => wireNodes(pane)
      .filter(node => node.p['role'] === role)
      .map(node => node.id),
    key(bytes: string) { pane.key(bytes) },
    click(id: string) { clickNodeById(pane, id) },
    clickRefused(id: string) { clickNodeById(pane, id) },
    async painted(predicate, label) { await waitUntil(label, predicate) },
    async observeAbsence() {
      // reason: the absence contract is "no later debounced round and no
      // repaint", which is observable only as a bounded window over the Remote
      // seat's default debounce interval plus SDK input dispatch.
      await waitFixedSlice(ABSENCE_WINDOW_MS)
    },
  }
}

interface SeatFixtureOptions {
  readonly rows?: readonly SeedRow[]
  readonly sessionId?: string | null
  readonly isCurrent?: () => boolean
  readonly directory?: RemoteHistoryDirectoryState
  readonly ports?: Partial<TspHistorySearchPorts>
}

interface SeatFixture {
  readonly seat: TspHistorySearchSeat
  readonly port: ScriptedHistoryReadPort
  readonly scopes: TestScope[]
  readonly fatal: unknown[]
  readonly secondary: Array<[unknown, unknown]>
  scope(): TestScope
}

function makeHistorySeat(t: TestContext, options: SeatFixtureOptions = {}): SeatFixture {
  const sessionId = options.sessionId === undefined
    ? 'ses_a'
    : options.sessionId === null ? undefined : options.sessionId
  const port = new ScriptedHistoryReadPort(options.rows ?? DEFAULT_ROWS)
  const scopes: TestScope[] = []
  const fatal: unknown[] = []
  const secondary: Array<[unknown, unknown]> = []
  const seat = createTspHistorySearch({
    admitted: () => true,
    requestRender: () => {},
    setFocus: () => {},
    restoreToComposer: () => {},
    composerWritable: () => true,
    copyRaw: () => {},
    reveal: () => {},
    scroll: () => {},
    reportFatal: (error) => { fatal.push(error) },
    reportSecondaryFailure: (error, second) => { secondary.push([error, second]) },
    ...options.ports,
  }, {
    captureScope: () => {
      const scope = createScope(sessionId, {
        ...(options.isCurrent === undefined ? {} : { isCurrent: options.isCurrent }),
        ...(options.directory === undefined ? {} : { directory: options.directory }),
      })
      scopes.push(scope)
      return { sessionId, isCurrent: () => scope.face.isCurrent(), remote: scope.face }
    },
    read: port,
    diag: QUIET_DIAG,
    createRemoteSeat: createRemoteHistorySeat,
  }, () => true)
  t.onTestFinished(() => { seat.retire() })
  return {
    seat,
    port,
    scopes,
    fatal,
    secondary,
    scope: () => {
      const scope = scopes.at(-1)
      assert.ok(scope, 'the seat captured one Host scope')
      return scope
    },
  }
}

// ── A. Opening the seat ──────────────────────────────────────────────────────

test('Ctrl+R opens ONE card above the ONE composer and reads the Session page at once with an empty query', async (t) => {
  const h = await mountHistoryPane(t)
  assert.equal(h.cardPainted(), false, 'no card before the chord')
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card painted')
  await h.painted(() => h.requests.length === 1, 'the initial Remote search dispatched')
  assert.equal(h.cardSerials().length, 1, 'exactly one card frame')
  const request = h.requests[0]!
  assert.equal(request.scope, 'session', 'the open uses the Session default scope')
  assert.equal('sessionId' in request ? request.sessionId : undefined, 'ses_a')
  assert.equal(request.query, '', 'the initial query is empty')
  assert.equal(request.limit, 25, 'the Remote Host page limit is requested')
  assert.equal('cwd' in request, false, 'a Session request carries no cwd')
  assert.equal('cursor' in request, false, 'the first page carries no cursor')
  await h.painted(() => h.texts().some(text => text === 'Results · 3 shown'), 'the settled counter')
  assert.ok(h.texts().includes('Input History'), 'the card names itself')
  assert.equal(h.composer().text, '', 'opening never touches the draft')
  assert.equal(wireNodes(h.pane).filter(node => node.k === 'editor').length, 1,
    'the card adds NO second editor: the ONE controlled composer stays')
  assert.ok(h.ops('focus').at(-1)?.[1]?.endsWith('-query'), 'the query field owns the hardware caret')
})

test('a sessionless start defaults to All and its Scope ring never offers Session', async (t) => {
  const h = await mountHistoryPane(t, { sessionId: null })
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the sessionless first round')
  const first = h.requests[0]!
  assert.equal(first.scope, 'all', 'no Session identity means the All default')
  assert.equal('sessionId' in first, false, 'and no session identity is sent either')
  assert.equal('cwd' in first, false, 'an All request carries no cwd')
  await h.painted(() => h.texts().includes('Scope: All ⌄'), 'the Scope control states All')
  h.key(TAB)
  await h.painted(() => h.requests.length === 2 && h.requests.at(-1)?.scope === 'directory',
    'Tab walked All → Directory')
  const directory = h.requests.at(-1)!
  assert.equal('cwd' in directory ? directory.cwd : undefined, '/work/alpha',
    'Directory carries the opened Host directory')
  assert.equal('sessionId' in directory, false)
  await h.painted(() => h.texts().includes('Scope: Directory ⌄'), 'the control reads Directory')
  h.key(TAB)
  await h.painted(() => h.requests.length === 3 && h.requests.at(-1)?.scope === 'all',
    'Tab walked Directory → All')
  assert.equal(h.requests.some(request => request.scope === 'session'), false,
    'a sessionless card never sends a Session request')
})

test('a mounted renderer with no History plane states the refusal and keeps its draft and keys', async (t) => {
  const h = await mountHistoryPane(t, { binding: 'none' })
  h.key('keep me')
  await h.painted(() => h.composer().text === 'keep me', 'the draft reached the editor')
  h.key(CTRL_R)
  await h.painted(() => h.texts().some(text => text === 'Input history search is unavailable in this Tern pane.'),
    'the missing capability is stated, not silently skipped')
  assert.equal(h.composer().text, 'keep me', 'the chord was consumed: no literal r was inserted')
  assert.equal(h.cardPainted(), false, 'and no card exists')
  assert.deepEqual(h.requests, [], 'nothing was ever queried')
})

test('a pane that never negotiated the card kinds and scroll feature gets no half UI and no read', async (t) => {
  const h = await mountHistoryPane(t, { historySearch: false })
  h.key(CTRL_R)
  await h.painted(() => h.texts().some(text => text === 'Input history search is unavailable in this Tern pane.'),
    'the same explicit refusal')
  assert.equal(h.cardPainted(), false, 'no card without the negotiated kinds and the scroll feature')
  assert.deepEqual(h.requests, [], 'the Remote port was never queried')
})

// ── B. Restore is a draft write, never a submission ──────────────────────────

test('Enter restores the selected entry as the exact stored text and the NEXT Enter is the only submit', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.actionsEnabled(), 'the Remote exact body loaded and enabled Restore')
  h.key(ENTER)
  await h.painted(() => h.composer().text !== '', 'the restore committed')
  assert.deepEqual(h.composer(), { text: 'alpha one', cursor: 9 },
    'the exact content replaced the draft with the caret at its end')
  assert.equal(h.calls.submits, 0, 'restore is never a submission')
  assert.equal(h.calls.notes, 0, 'and it is not user-input activity either')
  await h.painted(() => !h.cardPainted(), 'the card closed with the restore')
  assert.equal(h.ops('focus').at(-1)?.[1], 'dock.quiet-composer.composer', 'the caret returned to the ONE composer')
  h.key(ENTER)
  await h.painted(() => h.calls.submits === 1, 'the later Enter submitted once')
  assert.equal(h.calls.submits, 1, 'exactly one submission for one Enter')
})

test('a multi-line entry restores whole with its newline and a later arrow is ordinary editor motion', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the first row selected')
  h.key(DOWN)
  h.key(DOWN)
  await h.painted(() => h.selected()[0]?.includes('gamma three') === true, 'the third row is selected')
  await h.painted(() => h.actionsEnabled() && h.texts().some(text => text.includes('second line')),
    'the third row exact Remote body is ready')
  h.key(ENTER)
  await h.painted(() => h.composer().text.includes('second line'), 'the multi-line restore landed')
  assert.equal(h.composer().text, 'gamma three\nwith a second line', 'the FULL original text, newline included')
  assert.equal(h.calls.submits, 0, 'and the restored multi-line text was not executed')
  h.key(DOWN)
  await h.observeAbsence()
  assert.equal(h.composer().text, 'gamma three\nwith a second line', 'the arrow moved inside the draft, it never re-recalled')
  assert.equal(h.calls.submits, 0, 'and no submit either')
})

for (const [name, chord] of [['Esc', ESCAPE], ['Ctrl+C', CTRL_C]] as const) {
  test(`${name} closes only History and restores the ordinary cancel route`, async (t) => {
    const h = await mountHistoryPane(t)
    const draft = 'line one\na😀b'
    h.key(`\u001b[200~${draft}\u001b[201~`)
    await h.painted(() => h.composer().text === draft, 'the multiline draft reached the editor')
    h.key(LEFT)
    await h.painted(() => h.composer().cursor < draft.length, 'caret inside the draft')
    const before = h.composer()
    const callsBefore = { ...h.calls }
    h.key(CTRL_R)
    await h.painted(() => h.cardPainted(), 'the card opened')
    h.key(chord)
    await h.painted(() => !h.cardPainted(), 'the card closed')
    assert.deepEqual(h.composer(), before, 'draft and caret are unchanged')
    assert.deepEqual(h.calls, callsBefore, 'closing only History touches no application sink')
    h.key(CTRL_C)
    await h.painted(() => h.calls.cancels === callsBefore.cancels + 1, 'ordinary cancel works again')
    assert.equal(h.composer().text, draft)
  })
}

// ── C. The frozen key table ──────────────────────────────────────────────────

test('typing edits only the card query and refilters through the Remote read; the draft never moves', async (t) => {
  const h = await mountHistoryPane(t)
  h.key('mine')
  await h.painted(() => h.composer().text === 'mine', 'the draft reached the editor')
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('t')
  h.key('e')
  h.key('r')
  h.key('n')
  await h.painted(() => h.requests.at(-1)?.query === 'tern', 'the debounced Remote round carried the current query')
  assert.deepEqual(h.queryField(), { text: 'tern', cursor: 4 }, 'the card field holds the query with its caret')
  assert.equal(h.composer().text, 'mine', 'the composer draft is untouched')
  await h.painted(() => h.texts().some(text => text === 'Results · 1 shown'), 'only the matching row is shown')
  await h.painted(() => h.actionsEnabled(), 'the filtered exact Remote body is ready')
  h.key(ENTER)
  await h.painted(() => h.composer().text !== 'mine', 'the filtered row restored')
  assert.equal(h.composer().text, 'beta two about tern', 'the filtered row is what restored')
  assert.equal(h.calls.submits, 0, 'and the draft behind it was never executed')
})

test('Backspace edits the query on a grapheme boundary and never reaches the composer reducer', async (t) => {
  const h = await mountHistoryPane(t)
  h.key('draft')
  await h.painted(() => h.composer().text === 'draft', 'the draft reached the editor')
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('a')
  h.key('😀')
  await h.painted(() => h.requests.at(-1)?.query === 'a😀', 'the emoji query round')
  h.key(BACKSPACE)
  await h.painted(() => h.requests.at(-1)?.query === 'a', 'the shorter query re-read')
  assert.deepEqual(h.queryField(), { text: 'a', cursor: 1 }, 'one grapheme went back')
  assert.equal(h.composer().text, 'draft', 'the draft, caret and mode survived')
})

test('Ctrl+V inside the card neither pastes media nor inserts a character anywhere', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card opened')
  h.key(CTRL_V)
  await h.observeAbsence()
  assert.equal(h.calls.pastes, 0, 'the application paste owner never saw the chord')
  assert.equal(h.calls.receipts, 0, 'and no pasted-path intake was armed either')
  assert.equal(h.composer().text, '', 'the draft stayed empty')
  assert.deepEqual(h.queryField(), { text: '', cursor: 0 }, 'nor did the query gain a literal v')
})

test('Tab and Shift+Tab cycle the scope with the query preserved in the frozen order', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('o')
  h.key('n')
  h.key('e')
  await h.painted(() => h.requests.at(-1)?.scope === 'session' && h.requests.at(-1)?.query === 'one', 'the typed round')
  h.key(TAB)
  await h.painted(() => h.requests.at(-1)?.scope === 'directory' && h.requests.at(-1)?.query === 'one',
    'Tab → Directory')
  h.key(TAB)
  await h.painted(() => h.requests.at(-1)?.scope === 'all' && h.requests.at(-1)?.query === 'one',
    'Tab → All')
  assert.equal(h.requests.at(-1)?.query, 'one', 'the query string survived both switches')
  h.key(SHIFT_TAB)
  await h.painted(() => h.requests.at(-1)?.scope === 'directory' && h.requests.at(-1)?.query === 'one',
    'Shift+Tab walks back')
  await h.painted(() => h.texts().includes('Scope: Directory ⌄'), 'and the control reads it')
})

test('Up/Down walk the selection with one reveal and clamp at both ends instead of wrapping', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the first settled row starts selected')
  assert.deepEqual(h.selected(), ['›alpha one'], 'the first row starts selected')
  const before = h.ops('reveal').length
  h.key(DOWN)
  await h.painted(() => h.ops('reveal').length === before + 1, 'one real move issued exactly one reveal')
  assert.ok(h.ops('reveal').at(-1)?.[1]?.endsWith('-o1'), 'addressed at the row node of THIS frame')
  assert.deepEqual(h.selected(), ['›beta two about tern'], 'and the highlight moved down')
  h.key(UP)
  await h.painted(() => h.selected()[0]?.includes('alpha one') === true, 'back up')
  const revealsAfterUp = h.ops('reveal').length
  h.key(UP)
  await h.observeAbsence()
  assert.deepEqual(h.selected(), ['›alpha one'], 'the first row clamps — it never wraps to the last')
  assert.equal(h.ops('reveal').length, revealsAfterUp, 'a clamped move issues no reveal')
})

test('PageDown steps the selection by the page budget and clamps at the last row', async (t) => {
  const rows = Array.from({ length: 20 }, (_unused, index) => ({ content: `row ${index}` }))
  const h = await mountHistoryPane(t, { rows })
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the page settled')
  h.key(PAGE_DOWN)
  await h.painted(() => h.selected()[0]?.includes('row 6') === true, 'one page moved by the frozen page step')
  h.key(PAGE_DOWN)
  h.key(PAGE_DOWN)
  h.key(PAGE_DOWN)
  await h.painted(() => h.selected()[0]?.includes('row 19') === true, 'the last row clamps the page walk')
  assert.equal(h.composer().text, '', 'and paging never wrote the draft')
})

test('Down at the tail requests the Remote cursor once and the appended page is navigable and restorable', async (t) => {
  const rows = Array.from({ length: 26 }, (_unused, index) => ({ content: `row ${index}` }))
  const h = await mountHistoryPane(t, { rows })
  h.key(CTRL_R)
  await h.painted(() => h.texts().some(text => text === 'Results · 25 shown'), 'the first Host page painted')
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0]?.limit, 25)
  assert.equal(h.ids(/-o\d+$/).length, 25, 'every row of the Host page is a real painted cell')
  for (let step = 0; step < 4; step += 1) h.key(PAGE_DOWN)
  await h.painted(() => h.selected()[0]?.includes('row 24') === true, 'the walk reached the tail of page one')
  h.holdNext()
  h.key(DOWN)
  await h.painted(() => h.requests.length === 2 && h.requests.at(-1)?.cursor === 'cursor-25',
    'Down at the tail requested the Host cursor page')
  assert.equal(h.requests.at(-1)?.scope, 'session')
  await h.painted(() => h.texts().some(text => text.startsWith('Results · 25 shown · Loading more')),
    'the in-flight More state is painted')
  h.resolveHeld([{ content: 'second page row' }])
  await h.painted(() => h.texts().some(text => text === 'Results · 26 shown'), 'the appended page counted')
  await h.painted(() => h.texts().some(text => text.includes('second page row')), 'the appended row painted')
  h.key(DOWN)
  await h.painted(() => h.selected()[0]?.includes('second page row') === true, 'the appended row is selectable')
  await h.painted(() => h.actionsEnabled(), 'the appended row exact Remote body is ready')
  h.key(ENTER)
  await h.painted(() => h.composer().text === 'second page row', 'the appended row restored')
})

test('Alt arrows scroll the Preview container only and never move the selection', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the page settled')
  const selectedBefore = h.selected()
  const before = h.ops('scroll').length
  h.key(ALT_UP)
  await h.painted(() => h.ops('scroll').length === before + 1
    && String(h.ops('scroll').at(-1)?.[2]) === 'line-up', 'the mount issued a native scroll op')
  assert.ok(String(h.ops('scroll').at(-1)?.[1]).endsWith('-preview-scroll'),
    'addressed at the Preview container of this frame')
  h.key(ALT_DOWN)
  await h.painted(() => h.ops('scroll').length === before + 2
    && String(h.ops('scroll').at(-1)?.[2]) === 'line-down', 'a second scroll op')
  assert.deepEqual(h.selected(), selectedBefore, 'the result highlight never moved')
  assert.equal(h.calls.submits, 0, 'and no scroll gesture leaked into a submission')
})

test('F2 toggles the SAME card with its query and selection, never a second surface', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('o')
  h.key('n')
  h.key('e')
  await h.painted(() => h.requests.at(-1)?.query === 'one', 'the typed round')
  await h.painted(() => h.selected().length === 1 && h.selected()[0]?.includes('alpha one') === true,
    'the filtered row committed')
  const queryBefore = h.queryField()?.text
  const selectedBefore = h.selected()
  const cardBefore = h.cardSerials()[0]
  const role = () => wireNodes(h.pane).find(node => /history-card-\d+$/.test(node.id))?.p.role
  assert.equal(role(), 'dsh.history.card')
  const surfacesBefore = h.pane.openSurfaces().length
  h.key(F2)
  await h.painted(() => h.texts().includes('Collapse'), 'the same card states its expanded height')
  assert.deepEqual(h.cardSerials(), [cardBefore], 'same card instance')
  assert.equal(role(), 'dsh.history.card-expanded')
  assert.equal(h.queryField()?.text, queryBefore, 'the query survived the toggle')
  assert.deepEqual(h.selected(), selectedBefore, 'the selection survived the toggle')
  assert.equal(h.pane.openSurfaces().length, surfacesBefore, 'and no second SDK surface was opened for it')
  h.key(F2)
  await h.painted(() => h.texts().includes('Expand'), 'and back to the normal presentation')
  assert.equal(role(), 'dsh.history.card')
})

test('a second Ctrl+R keeps ONE live card instance and starts no new read', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('t')
  h.key('e')
  h.key('r')
  h.key('n')
  await h.painted(() => h.requests.at(-1)?.query === 'tern', 'the typed round')
  const requestsBefore = h.requests.length
  const serialBefore = h.cardSerials()[0]
  const focusBefore = h.ops('focus').length
  h.key(CTRL_R)
  await h.painted(() => h.ops('focus').length > focusBefore && h.ops('focus').at(-1)?.[1]?.endsWith('-query') === true,
    'the caret went back to the query')
  assert.equal(h.requests.length, requestsBefore, 'no second open re-queried the Remote port')
  assert.equal(h.cardSerials().length, 1, 'still exactly one card')
  assert.equal(h.cardSerials()[0], serialBefore, 'the SAME instance, not a replacement')
  assert.equal(h.queryField()?.text, 'tern', 'its query and selection stayed put')
})

// ── D. The pointer contract ──────────────────────────────────────────────────

test('a result row click selects only; the explicit Restore button is the one composer write', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.ids(/-o\d$/).length === 3, 'the settled page painted three real el buttons')
  const rows = h.ids(/-o\d$/)
  assert.equal(rows.length, 3, 'three result rows, each an el button')
  h.click(rows[1]!)
  await h.painted(() => h.selected()[0]?.includes('beta two') === true, 'the row click moved the selection')
  assert.equal(h.composer().text, '', 'a row click never writes the composer')
  assert.equal(h.calls.submits, 0, 'and never submits')
  await h.painted(() => h.actionsEnabled(), 'the clicked row exact Remote body is ready')
  const restore = h.ids(/-restore$/)[0]
  assert.ok(restore !== undefined, 'the card carries one real Restore button')
  h.click(restore!)
  await h.painted(() => h.composer().text !== '', 'the restore committed')
  assert.equal(h.composer().text, 'beta two about tern', 'the row the pointer selected, byte for byte')
  await h.painted(() => !h.cardPainted(), 'and the card closed')
  assert.equal(h.calls.submits, 0, 'still zero submissions from the whole pointer walk')
})

test('a click addressed at a retired frame acts on nothing — not the row, not the Restore button', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.ids(/-o\d$/).length === 3, 'the first page')
  await h.painted(() => h.actionsEnabled(), 'the first exact Remote body is ready')
  const staleRow = h.ids(/-o\d$/)[2]!
  const staleRestore = h.ids(/-restore$/)[0]!
  h.key('t')
  h.key('e')
  h.key('r')
  h.key('n')
  await h.painted(() => h.requests.at(-1)?.query === 'tern', 'the newer Remote round reached the port')
  await h.painted(() => h.selected()[0]?.includes('beta two') === true, 'the newer round repainted its own ids')
  assert.notEqual(h.ids(/-o\d$/)[0], staleRow, 'the live row id belongs to a NEWER frame')
  h.click(staleRow)
  await h.observeAbsence()
  assert.deepEqual(h.selected(), ['›beta two about tern'], 'the stale row click did not reselect')
  h.click(staleRestore)
  await h.observeAbsence()
  assert.equal(h.composer().text, '', 'the stale Restore click wrote no composer text')
  assert.equal(h.cardPainted(), true, 'and did not close the live card either')
  assert.equal(h.calls.submits, 0, 'and it never became a submission')
})

test('Scope, Expand, Close and Copy are el buttons whose click runs exactly one intent', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.ids(/-scope$/).length === 1, 'the Scope control is one el button, not blue text')
  await h.painted(() => h.actionsEnabled(), 'the initial exact Remote body is ready')
  h.click(h.ids(/-scope$/)[0]!)
  await h.painted(() => h.requests.at(-1)?.scope === 'directory', 'the Scope click re-queried through the same intent')
  await h.painted(() => h.texts().includes('Scope: Directory ⌄')
    && h.texts().some(text => text === 'Results · 3 shown'), 'the Directory page painted')
  h.click(h.ids(/-expand$/)[0]!)
  await h.painted(() => h.texts().includes('Collapse'), 'the Expand click toggled the same card')
  await h.painted(() => h.actionsEnabled(), 'the Directory exact Remote body is ready')
  h.click(h.ids(/-copy$/)[0]!)
  await h.painted(() => h.copies.length === 1, 'the Copy click reached the copy policy')
  assert.deepEqual(h.copies, ['alpha one'], 'the raw stored content, not a rendered row')
  assert.equal(h.cardPainted(), true, 'a copy never closes the card')
  h.click(h.ids(/-close$/)[0]!)
  await h.painted(() => !h.cardPainted(), 'the Close click removed the card')
  assert.equal(h.calls.cancels, 0, 'and the close was never an Agent cancel')
})

test('a stale Scope-frame click cannot re-scope the live card or start an older round', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.ids(/-scope$/).length === 1, 'the first frame')
  const staleScope = h.ids(/-scope$/)[0]!
  h.key(TAB)
  await h.painted(() => h.requests.at(-1)?.scope === 'directory', 'the keyboard switch worked')
  await h.painted(() => h.texts().includes('Scope: Directory ⌄'), 'the live scope painted')
  const roundsBefore = h.requests.length
  h.click(staleScope)
  await h.observeAbsence()
  assert.equal(h.requests.length, roundsBefore, 'the stale Scope click started no new round')
  assert.ok(h.texts().includes('Scope: Directory ⌄'), 'the card still reads the live scope')
})

// ── E. Copy is the existing Client-local policy ──────────────────────────────

test('Alt+C copies the exact stored text, keeps the card open and states the outcome', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the page settled')
  h.key(DOWN)
  await h.painted(() => h.selected()[0]?.includes('beta two') === true, 'the selection moved')
  await h.painted(() => h.actionsEnabled(), 'the moved row exact Remote body is ready')
  h.key(ALT_C)
  await h.painted(() => h.copies.length === 1, 'the copy settled')
  assert.deepEqual(h.copies, ['beta two about tern'], 'the raw content of the selected row')
  assert.equal(h.cardPainted(), true, 'Copy keeps the seat live')
  await h.painted(() => h.texts().some(text => text.includes('Copied the history entry')), 'the outcome notice painted')
  assert.equal(h.calls.submits, 0, 'a copy never became a submission')
  assert.equal(h.composer().text, '', 'and never wrote the draft')
})

test('a failed copy is stated as a failure, not as a success', async (t) => {
  const h = await mountHistoryPane(t, { copyResult: async () => false })
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the page settled')
  await h.painted(() => h.actionsEnabled(), 'the exact Remote body is ready')
  const copy = h.ids(/-copy$/)[0]
  assert.ok(copy !== undefined, 'Copy all is one el button')
  assert.equal((wireNodes(h.pane).find(node => node.id === copy)?.p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'],
    undefined, 'Copy is enabled while a settled exact row is selected')
  h.key(ALT_C)
  await h.painted(() => h.texts().some(text => text.includes('Failed to copy the history entry')), 'the failure stated')
  assert.equal(h.copies.length, 1, 'one write attempt')
  assert.equal(h.cardPainted(), true, 'a failed copy still keeps the seat live')
})

test('a Copy outcome whose captured scope went stale never announces itself onto the newer owner', async (t) => {
  let current = true
  let resolveCopy: ((copied: boolean) => void) | undefined
  const h = await mountHistoryPane(t, {
    isCurrent: () => current,
    copyResult: () => new Promise<boolean>((resolve) => { resolveCopy = resolve }),
  })
  h.key(CTRL_R)
  await h.painted(() => h.texts().some(text => text === 'Results · 3 shown'), 'the page settled')
  await h.painted(() => h.actionsEnabled(), 'the exact Remote body is ready')
  const copyNotices = (): string[] => h.texts().filter(text => /Copied|Failed to copy the history/.test(text))
  h.key(ALT_C)
  await h.painted(() => resolveCopy !== undefined && h.copies.length === 1, 'the copy started')
  assert.equal(copyNotices().length, 0, 'nothing announced before the settlement')
  current = false
  resolveCopy!(true)
  await h.observeAbsence()
  assert.equal(copyNotices().length, 0, 'the stale settlement stated nothing on the dock')
})

// ── F. Seat priority ─────────────────────────────────────────────────────────

test('an open card retires synchronously when a non-blocking Presenter takes the seat', async (t) => {
  const h = await mountHistoryPane(t, { modelPicker: true })
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card is up')
  const requestsBefore = h.requests.length
  const opened = h.renderer.modelPresentation?.open({
    isCurrent: () => true,
    apply: () => Promise.resolve({ outcome: 'committed' } as never),
    retry: () => {},
    runOwned: (_label: string, run: () => Promise<unknown>) => ({ promise: run(), settle: () => {} }),
    close: () => {},
  } as never)
  assert.ok(opened !== undefined, 'the model presenter opened through the production sweep')
  await h.painted(() => !h.cardPainted(), 'the sweep retired the card in the SAME synchronous stack')
  assert.equal(h.requests.length, requestsBefore, 'and its in-flight read went with it')
  assert.equal(h.calls.submits, 0, 'no hidden card wrote anything')
  h.key(ENTER)
  await h.observeAbsence()
  assert.equal(h.composer().text, '', 'a retired card never restores on the Presenter keys')
})

test('a Modal parks the SAME card with its query and selection and it returns when the form settles', async (t) => {
  const h = await mountHistoryPane(t, { nativeInteraction: true })
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('o')
  h.key('n')
  h.key('e')
  await h.painted(() => h.requests.at(-1)?.query === 'one', 'the typed round settled')
  await h.painted(() => h.selected().length === 1 && h.selected()[0]?.includes('alpha one') === true,
    'the filtered page has one selected row')
  const selectedBefore = h.selected()

  let settled = false
  const outcome = h.renderer.interaction.showApprovalPrompt(
    { toolName: 'tool-a', reason: 'park check', arguments: '{}' }, true)
  void outcome.then(() => { settled = true })
  await h.painted(() => !h.cardPainted(), 'the modal took the seat')
  assert.equal(h.cardPainted(), false, 'a parked card paints no operable rows')
  assert.ok(h.texts().some(text => text.includes('park check')), 'the form itself is what the pane shows')

  h.key(ENTER)
  await h.observeAbsence()
  assert.equal(h.composer().text, '', 'the History restore did not fire under the Modal')
  assert.equal(h.calls.submits, 0, 'and Enter never became a submission')
  h.key(CTRL_R)
  await h.observeAbsence()
  assert.equal(h.cardPainted(), false, 'Ctrl+R does not reopen a parked card')

  h.key('y')
  await h.painted(() => settled, 'the approval settled')
  await h.painted(() => h.cardPainted(), 'the card came back')
  assert.equal(h.queryField()?.text, 'one', 'the SAME instance returned with its query')
  assert.deepEqual(h.selected(), selectedBefore, 'and its selection')
  assert.ok(h.ops('focus').at(-1)?.[1]?.endsWith('-query'), 'and the caret came back to it')
  assert.equal(h.composer().text, '', 'the parked card still wrote no draft')
})

test('a card whose captured Session scope stopped being current restores nothing and leaves the frame', async (t) => {
  let current = true
  const h = await mountHistoryPane(t, { isCurrent: () => current })
  h.key(CTRL_R)
  await h.painted(() => h.actionsEnabled(), 'the card is up while the captured scope is current')
  current = false
  h.renderer.display.beginSessionHydration()
  await h.painted(() => !h.cardPainted(), 'the hydration commit withdrew the card')
  assert.equal(h.cardPainted(), false, 'the stale card left the frame')
  h.key(ENTER)
  await h.observeAbsence()
  assert.equal(h.composer().text, '', 'the stale restore wrote nothing')
  assert.equal(h.calls.submits, 0, 'and Enter did not degrade into a submission of an empty draft either')
})

test('a stale row click and arrow are refused while a newer Remote round is in flight', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the settled page painted with a selection')
  const staleRow = h.ids(/-o\d+$/)[1] ?? h.ids(/-o\d+$/)[0]
  assert.ok(staleRow !== undefined, 'the settled page painted a row')
  h.holdNext()
  h.key('n')
  await h.painted(() => h.requests.at(-1)?.query === 'n', 'the newer Remote round started')
  await h.painted(() => h.texts().some(text => text === 'Searching…'), 'the header says Searching')
  assert.deepEqual(h.selected(), [], 'the in-flight round keeps no selectable rows')
  const requestsBefore = h.requests.length
  h.clickRefused(staleRow)
  h.key(DOWN)
  await h.observeAbsence()
  assert.deepEqual(h.selected(), [], 'neither the stale click nor the arrow selected a row')
  assert.equal(h.requests.length, requestsBefore, 'and neither started another read')
  h.resolveHeld([{ content: 'newer page row' }])
  await h.painted(() => h.selected()[0]?.includes('newer page row') === true, 'the newer page arrived with its own selection')
})

test('a late answer for a retired round commits nothing even when the read ignores its abort', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('h')
  h.key('o')
  h.key('l')
  h.key('d')
  await h.painted(() => h.requests.at(-1)?.query === 'hold', 'the held round started')
  h.key(ESCAPE)
  await h.painted(() => !h.cardPainted(), 'the card closed')
  await h.painted(() => h.port.searchSignals.at(-1)?.aborted === true, 'closing aborted the held Remote read')
  h.resolveHeld([{ content: 'ghost row from a retired round' }])
  await h.observeAbsence()
  assert.equal(h.cardPainted(), false, 'the retired card did not come back')
  assert.equal(h.texts().some(text => text.includes('ghost row')), false, 'and its rows were never painted')
  assert.equal(h.composer().text, '', 'nothing was restored from it either')
})

// ── G. States that must not lie ──────────────────────────────────────────────

test('a failed Remote read states the failure with one Retry and is never dressed up as empty history', async (t) => {
  const h = await mountHistoryPane(t, { rows: [{ content: 'recovered prompt' }] })
  h.port.failNext()
  h.key(CTRL_R)
  await h.painted(() => h.texts().includes('History request failed'), 'the failure painted')
  assert.equal(h.texts().includes('No matches'), false,
    'a failed read is never reported as an empty history')
  assert.equal(h.texts().some(text => text.startsWith('Results ·')), false, 'no match counter is claimed either')
  assert.equal(h.texts().filter(text => text === 'History request failed').length, 1,
    'the failure is stated exactly once on the frame')
  const retry = h.roleIds('dsh.history.retry')
  assert.equal(retry.length, 1, 'the failed state offers exactly one Retry')
  h.click(retry[0]!)
  await h.painted(() => h.texts().some(text => text.includes('recovered prompt')),
    'the Retry re-read the current scope and query')
  assert.equal(h.texts().includes('History request failed'), false, 'the failure row went away')
  assert.deepEqual(h.requests.map(request => request.query), ['', ''],
    'Retry re-sent the CURRENT scope and query and nothing else')
  assert.deepEqual(h.requests.map(request => request.scope), ['session', 'session'])
})

test('empty Remote pages state No matches without failure or Retry and a query still dispatches', async (t) => {
  const h = await mountHistoryPane(t, { rows: [] })
  h.key(CTRL_R)
  await h.painted(() => h.texts().includes('No matches'), 'an empty Remote page states its truth')
  assert.equal(h.roleIds('dsh.history.retry').length, 0, 'an empty page offers no Retry')
  assert.equal(h.roleIds('dsh.history.more').length, 0, 'an empty page offers no More')
  h.key('z')
  h.key('z')
  h.key('z')
  await h.painted(() => h.requests.length === 2 && h.requests.at(-1)?.query === 'zzz'
    && h.texts().includes('No matches'), 'a query round still dispatches and stays truthfully empty')
})

test('a long entry stays fully readable in the Preview and is restored whole, never truncated', async (t) => {
  const long = `line one\n${'x'.repeat(4000)}\nline three`
  const h = await mountHistoryPane(t, { rows: [{ content: long }] })
  h.key(CTRL_R)
  await h.painted(() => h.actionsEnabled(), 'the long exact Remote body loaded')
  assert.ok(h.texts().some(text => text.includes('line three')), 'the last source line is painted')
  assert.equal(h.texts().some(text => text.includes('… more')), false, 'nothing advertises a truncated preview')
  h.key(ENTER)
  await h.painted(() => h.composer().text !== '', 'the restore landed')
  assert.equal(h.composer().text, long, 'the whole original text restored, byte for byte')
})

// ── H. Untrusted source text can never reach a painted cell ────────────────

test('untrusted history content and metadata are safe on the wire while Copy preserves the raw body', async (t) => {
  // A legacy or hand-edited row is UNTRUSTED text: the TSP card must sanitize
  // every painted value and title/aria while Copy still carries the exact body.
  const hostile = 'a\u001b]52;cOSC52PROBE\u0007b\u001b[31mc\r\u0000d'
  const hostileCwd = '/we/ird\u001b]52;c;QUVDNTJfRlJPTV9DV0Q\u0007path\u0008tail'
  const hostileSession = 'ses\u001b[31m_injected'
  const h = await mountHistoryPane(t, {
    rows: [{ content: hostile, cwd: hostileCwd, sessionId: hostileSession }],
    sessionId: hostileSession,
  })
  h.key(CTRL_R)
  await h.painted(() => h.actionsEnabled(), 'the hostile exact Remote body is ready and selected')
  // The RAW painted values are what the client receives: JSON.stringify would
  // escape a control byte into a literal \u001b sequence and hide the very
  // defect this case exists to catch. Each value is scanned ON ITS OWN — joining
  // them would inject the line break the predicate forbids.
  const control = (text: string): boolean => /[\u0000-\u0008\u0009\u000b-\u001f\u007f-\u009f]/u.test(text)
  const offenders = h.texts().filter(control)
  assert.deepEqual(offenders, [],
    `no control byte reached a painted cell: ${JSON.stringify(offenders).slice(0, 300)}`)
  const attrs = wireNodes(h.pane)
    .flatMap(node => [String(node.p.title ?? ''), String(node.p.aria ?? '')])
    .join('\n')
  assert.equal(attrs.includes('QUVDNTJfRlJPTV9DV0Q'), false, 'the hostile cwd never becomes an OSC 52 payload in a title/aria')
  assert.equal(/\u001b\]52;/.test(attrs), false, `no raw OSC sequence reached an attribute: ${JSON.stringify(attrs).slice(0, 240)}`)
  assert.equal(/\u001b\[31m/.test(attrs), false, 'the hostile session id never carries an SGR sequence into an attribute')
  h.key(ALT_C)
  await h.painted(() => h.copies.length === 1, 'the copy settled')
  assert.equal(h.pane.output.text().includes('OSC52PROBE'), false, 'no hostile OSC payload reached the wire')
  assert.deepEqual(h.copies, [hostile], 'Copy preserves the exact raw body')
})

test('bracketed paste input collapses line breaks and stays control-free in the query', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  // A plain typed prefix plus bracketed paste reaches the query; the paste must
  // collapse to one line before the field and the Remote query consume it.
  h.pane.key('a\u001b[200~line-one\nline-two\u001b[201~')
  await h.painted(() => (h.queryField()?.text ?? '').includes('line-one'), 'the pasted text reached the query field')
  const field = h.queryField()
  assert.equal(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/.test(field?.text ?? ''), false,
    `the query field carries no control byte: ${JSON.stringify(field)}`)
  assert.equal(field?.text.includes('\n'), false, 'a pasted line break never becomes a second query line')
  await h.painted(() => h.requests.length >= 2 && (h.requests.at(-1)?.query ?? '').includes('line-one'),
    'the debounced Remote round started')
  assert.equal(h.requests.at(-1)?.query.includes('\n'), false, 'and the Remote query stays one line')
})

test('a bracketed paste at a mid-query caret keeps the caret after the pasted run', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.pane.key('tern')
  await h.painted(() => h.queryField()?.text === 'tern', 'the query holds tern')
  h.key(LEFT)
  h.key(LEFT)
  h.key(LEFT)
  await h.painted(() => h.queryField()?.cursor === 1, 'the caret moved to index 1')
  h.pane.key('\u001b[200~XY\u001b[201~')
  await h.painted(() => h.queryField()?.text === 'tXYern', 'the paste landed at the caret')
  assert.deepEqual(h.queryField(), { text: 'tXYern', cursor: 3 },
    'the caret sits after the PASTED RUN, not at the end of the whole query')
})

test('a Composer focus event while the card owns the seat re-asserts the query caret', async (t) => {
  // The card does not cover the Composer, so a click there really does make the
  // client focus the editor node. The keyboard owner is still the card, so the
  // ONE focus decision must come back to the query instead of leaving the caret
  // in a field the seat will not type into.
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.queryField() !== undefined, 'the card opened with its query focused')
  const focusBefore = h.ops('focus').length
  h.pane.event({ ev: 'focus', sf: 's1', id: 'dock.quiet-composer.composer' })
  await h.painted(() => h.ops('focus').length > focusBefore, 'the focus decision was re-asserted')
  assert.ok(String(h.ops('focus').at(-1)?.[1] ?? '').endsWith('-query'),
    `and it went back to the query, not the Composer: ${JSON.stringify(h.ops('focus').at(-1))}`)
  h.key('x')
  await h.painted(() => (h.queryField()?.text ?? '').includes('x'), 'typing still edits the query')
  assert.equal(h.composer().text, '', 'and never the draft')
})

test('a lagging Copy or Restore click cannot act on a selection the user already moved', async (t) => {
  // serial + query revision do NOT change when the highlight moves, so the
  // acting cells bind the painted row position too: a click painted against row
  // A must not perform row B's business action.
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the page settled with a selection')
  await h.painted(() => h.actionsEnabled(), 'the first exact Remote body is ready')
  const restore = h.ids(/-restore$/)[0]!
  const copy = h.ids(/-copy$/)[0]!
  assert.ok(/-s\d+-restore$/.test(restore) && /-s\d+-copy$/.test(copy),
    `the acting cells are bound to a selection position: ${JSON.stringify([restore, copy])}`)
  const first = h.selected()[0] ?? ''
  assert.ok(first.includes('alpha one'), `row A is selected: ${JSON.stringify(first)}`)

  // Move the highlight to B, then let a click that was painted against A land.
  h.key(DOWN)
  await h.painted(() => (h.selected()[0] ?? '') !== first, 'the selection moved to another row')
  await h.painted(() => h.actionsEnabled(), 'the moved exact Remote body is ready')
  const moved = h.selected()[0] ?? ''
  h.clickRefused(restore)
  h.clickRefused(copy)
  await h.observeAbsence()
  assert.equal(h.composer().text, '', 'the stale Restore performed no draft write')
  assert.deepEqual(h.copies, [], 'and the stale Copy emitted nothing')

  // The control that proves the fence is not just a broken button: the cell the
  // CURRENT frame paints acts normally, against the NEW selection.
  const currentRestore = h.ids(/-restore$/)[0]!
  assert.notEqual(currentRestore, restore, 'the acting cell identity moved with the selection')
  assert.ok(/-s\d+-restore$/.test(currentRestore), `the cell names its painted row position: ${currentRestore}`)
  h.click(currentRestore)
  await h.painted(() => h.composer().text !== '', 'the current Restore button still works')
  assert.ok(moved.replace(/^›/u, '') === h.composer().text,
    `the current button wrote the row the user actually selected: ${JSON.stringify({ moved, draft: h.composer().text })}`)
})

// ── I. The composer chrome stays honest while the card owns the seat ─────────

test('while the card owns the seat the composer Send is painted disabled and its click writes nothing', async (t) => {
  const h = await mountHistoryPane(t)
  h.key('draft')
  await h.painted(() => h.composer().text === 'draft', 'the draft reached the editor')
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card opened')
  const send = wireNodes(h.pane).find(node => /composer-send/.test(node.id))
  assert.ok(send !== undefined, 'the ONE composer keeps its Send control visible')
  const attrs = send.p['attrs'] as Record<string, unknown> | undefined
  assert.equal(attrs?.['aria-disabled'], 'true', 'painted disabled while the card owns the seat')
  assert.equal(h.composer().text, 'draft', 'and the draft itself is still on the editor')
  h.click(send.id)
  await h.observeAbsence()
  assert.equal(h.calls.submits, 0, 'its click reached no submission behind the card')
  assert.equal(h.cardPainted(), true, 'and it did not close the card either')
})

test('the formal History-scope commits retire an open card and leave the composer alone', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.selected().length === 1, 'the card is up')
  const requestsBefore = h.requests.length
  h.renderer.display.beginInputHistoryScope('ses_b')
  assert.equal(h.cardPainted(), true, 'the seam is PURE STATE: it owes no frame of its own')
  h.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, {})
  await h.painted(() => !h.cardPainted(), 'the outer commit carries the frame with no card')
  assert.equal(h.requests.length, requestsBefore, 'the pure retire issued no new read')
  h.key(ENTER)
  await h.observeAbsence()
  assert.equal(h.composer().text, '', 'and the retired card restored nothing')
})

// ── J. Hydration, held submission and fatal ownership ────────────────────────

test('an asynchronous hydration recall reseed keeps the SAME owner History card, query and selection', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card opened')
  h.key('tern')
  await h.painted(() => h.queryField()?.text === 'tern' && h.selected()[0]?.includes('beta two') === true,
    'the query and its result committed')
  const beforeSelection = h.selected()
  const beforeSerial = h.cardSerials()
  // An asynchronous same-owner recall reseed lands after hydration: it
  // replaces the recall projection but the open search card must survive.
  h.renderer.display.reseedInputRecall()
  // The seam itself is pure state; the next outer frame proves whether the
  // seat was retired. It must not be.
  h.renderer.display.commitDisplaySubject({}, {}, undefined)
  // An identical display subject need not produce a frame. The next actual
  // History-owned action must still address the same instance.
  h.key(F2)
  await h.painted(() => h.texts().includes('Collapse'), 'the same card handles the next action after reseed')
  assert.deepEqual(h.cardSerials(), beforeSerial)
  assert.equal(h.queryField()?.text, 'tern', 'the query is preserved')
  assert.deepEqual(h.selected(), beforeSelection, 'the selection is preserved')
  h.key(ESCAPE)
  await h.painted(() => !h.cardPainted(), 'Esc still closes the live card')
})

test('a held submission refuses the History Restore but keeps the card browsable', async (t) => {
  const h = await mountHistoryPane(t)
  // A live composer hold (the exact submission attempt) owns the draft.
  h.renderer.composer.holdSubmission?.('attempt-history')
  h.pane.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card still opens for read-only browsing')
  await h.painted(() => h.actionsEnabled(), 'the selected exact Remote body is ready')
  const before = h.composer()
  h.key(ENTER) // the explicit Restore
  await h.observeAbsence()
  assert.deepEqual(h.composer(), before, 'a held composer never takes the History Restore write')
  assert.equal(h.cardPainted(), true, 'the card stays painted')
  // The card must stay LIVE, not just painted — the seat still owns the keys,
  // so a navigation key moves the selection and Esc closes the card.
  await h.painted(() => h.selected()[0]?.includes('alpha one') === true, 'the first selection is ready')
  h.key(DOWN)
  await h.painted(() => h.selected()[0]?.includes('beta two') === true, 'the held card still navigates')
  h.key(ESCAPE)
  await h.painted(() => !h.cardPainted(), 'Esc still closes the live held card')
  h.renderer.composer.settleSubmission?.('attempt-history', 'not-accepted')
  h.pane.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card reopens after the release')
  await h.painted(() => h.actionsEnabled(), 'the reopened exact Remote body is ready')
  h.key(ENTER)
  await h.painted(() => h.composer().text === 'alpha one', 'the released composer accepts the Restore again')
})

test('holdsSeat covers a Modal park but releases on retire and on a dead captured scope', async (t) => {
  // `isOpen` is the KEYBOARD owner, `holdsSeat` is the SAME card instance's
  // seat LIFECYCLE (open OR parked). An attachment read that settles under a
  // park must still see the seat withheld, while a retired or stale card must
  // release it.
  let current = true
  const fixture = makeHistorySeat(t, { isCurrent: () => current })
  const { seat } = fixture
  assert.equal(seat.holdsSeat(), false, 'no card holds the seat before the chord')
  seat.open()
  assert.equal(seat.isOpen(), true, 'the open card owns the keys')
  assert.equal(seat.holdsSeat(), true, 'and holds the Composer seat')
  seat.syncBlocker(true)
  assert.equal(seat.isOpen(), false, 'a Modal park takes the keyboard away')
  assert.equal(seat.holdsSeat(), true, 'but the SAME card still withholds the Composer seat')
  current = false
  assert.equal(seat.holdsSeat(), false, 'a dead captured scope releases it even while parked')
  current = true
  seat.syncBlocker(false)
  seat.open()
  assert.equal(seat.holdsSeat(), true, 'a fresh open holds it again')
  seat.retire()
  assert.equal(seat.holdsSeat(), false, 'and retirement releases it for good')
})

test('a read that settles while a Modal parks the card keeps the SAME instance and its page', async (t) => {
  // The park window is exactly where the card must survive: the mount's seat
  // admission is false under a Modal, and the Remote settlement still records
  // the page for the SAME instance to repaint on resume.
  const h = await mountHistoryPane(t, { nativeInteraction: true })
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round started')
  h.holdNext()
  h.key('t')
  h.key('e')
  h.key('r')
  h.key('n')
  await h.painted(() => h.requests.at(-1)?.query === 'tern', 'the held round started')
  let settled = false
  const outcome = h.renderer.interaction.showApprovalPrompt(
    { toolName: 'tool-a', reason: 'park window', arguments: '{}' }, true)
  void outcome.then(() => { settled = true })
  await h.painted(() => !h.cardPainted(), 'the modal parked the card')
  // The Remote page answers UNDER the modal.
  h.resolveHeld([{ content: 'tern row answered under the modal' }])
  await h.observeAbsence()
  assert.equal(h.cardPainted(), false, 'a parked card still paints no operable rows')
  h.key('y')
  await h.painted(() => settled, 'the approval settled')
  await h.painted(() => h.cardPainted(), 'the SAME card came back')
  assert.deepEqual(h.queryField(), { text: 'tern', cursor: 4 }, 'with its query and caret intact')
  assert.ok(h.texts().some(text => text.includes('tern row answered under the modal')),
    'and the page that settled under the Modal is the page it shows')
  assert.equal(h.composer().text, '', 'the parked window wrote no draft')
})

test('a copy that settles while a Modal parks the card still states its outcome', async (t) => {
  // A copy that STARTS while the card is open and ANSWERS under a park changes
  // none of the four facts the outcome depends on (same card, same round, same
  // row, still-current scope), so it must still announce.
  let resolveCopy: ((copied: boolean) => void) | undefined
  const h = await mountHistoryPane(t, {
    nativeInteraction: true,
    copyResult: () => new Promise<boolean>((resolve) => { resolveCopy = resolve }),
  })
  h.key(CTRL_R)
  await h.painted(() => h.texts().some(text => text === 'Results · 3 shown'), 'the page settled')
  await h.painted(() => h.actionsEnabled(), 'the exact Remote body is ready')
  const notices = (): string[] => h.texts().filter(text => /Copied|Failed to copy the history/.test(text))
  h.key(ALT_C)
  await h.painted(() => h.copies.length === 1 && resolveCopy !== undefined, 'the copy call is in flight')
  // A tool approval arrives while the copy promise is still open.
  let settled = false
  const outcome = h.renderer.interaction.showApprovalPrompt(
    { toolName: 'tool-a', reason: 'copy settles under a park', arguments: '{}' }, true)
  void outcome.then(() => { settled = true })
  await h.painted(() => !h.cardPainted(), 'the modal parked the card')
  resolveCopy!(true)
  await h.painted(() => notices().includes('Copied the history entry'), 'the outcome is announced under the park')
  assert.equal(h.cardPainted(), false, 'and announcing it did not bring the parked card back')
  h.key('y')
  await h.painted(() => settled, 'the approval settled')
  await h.painted(() => h.cardPainted(), 'the same card returned')
  assert.ok(notices().includes('Copied the history entry'), 'the outcome is still stated once the blocker is gone')
  assert.equal(h.composer().text, '', 'a copy never writes the draft')
})

test('a scope retirement whose frame commit throws routes the primary and the fatal owner failure', async (t) => {
  // The surviving Remote-owned fatal path: a dead captured Host scope retires
  // the card through the seat's `onRetire`, and the frame that removal owes is
  // the seat's own requestRender. A fatal owner that itself throws is stated
  // through reportSecondaryFailure instead of becoming an unhandled rejection.
  const routed: unknown[] = []
  const secondary: Array<[unknown, unknown]> = []
  let failFrame = false
  const fixture = makeHistorySeat(t, {
    rows: [],
    ports: {
      requestRender: () => {
        if (failFrame) throw new Error('simulated ViewError on the retirement frame')
      },
      reportFatal: (error) => {
        routed.push(error)
        throw new Error('the fatal owner itself threw')
      },
      reportSecondaryFailure: (error, second) => { secondary.push([error, second]) },
    },
  })
  fixture.seat.open()
  await waitUntil('the initial empty page settled', () => fixture.seat.renderState()?.status === 'ready')
  failFrame = true
  fixture.scope().invalidate()
  assert.equal(routed.length, 1, 'the PRIMARY error reached the fatal owner first')
  assert.equal(secondary.length, 1, 'and the fatal owner\u2019s own throw was stated, not swallowed')
  assert.match(String((routed[0] as Error)?.message ?? ''), /simulated ViewError on the retirement frame/)
  assert.match(String((secondary[0]?.[1] as Error)?.message ?? ''), /fatal owner itself threw/)
  assert.equal(fixture.seat.renderState(), undefined, 'the card is gone regardless')
  assert.equal(fixture.seat.holdsSeat(), false, 'and a retired card releases the Composer seat')
})

test('the mount wires the seat\u2019s fatal port to its own fatal owner', async (t) => {
  let fatal: unknown
  const h = await mountHistoryPane(t, {
    rows: [],
    onFatal: (error) => { fatal = error },
  })
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card opened')
  const surface = h.session.surfaces[0]
  assert.ok(surface !== undefined, 'the mount opened its surface')
  const originalRender = surface.render.bind(surface)
  let trips = 0
  surface.render = (view: Parameters<typeof originalRender>[0]) => {
    if (trips === 0) {
      trips += 1
      throw new Error('simulated ViewError on the retirement frame')
    }
    return originalRender(view)
  }
  const previousRejections: unknown[] = []
  const onRejection = (reason: unknown): void => { previousRejections.push(reason) }
  process.once('unhandledRejection', onRejection)
  h.scopes.at(-1)!.invalidate()
  await waitUntil('the fatal owner saw the retirement failure', () => fatal !== undefined, 10_000)
  await h.observeAbsence()
  process.off('unhandledRejection', onRejection)
  surface.render = originalRender
  assert.match(String((fatal as Error)?.message ?? fatal ?? ''), /simulated ViewError/,
    'the PRIMARY error reached the fatal lifecycle')
  assert.deepEqual(previousRejections, [], 'and no unhandled rejection escaped the seat-owned chain')
})

test('a read that answers after its captured scope died is refused by the settlement and aborts its controller', async (t) => {
  // Isolated at the seat boundary: no mount, no presentation guard, no outer
  // retirement. The scope authority goes stale while the Remote read is in
  // flight and nothing else tells the seat; the Remote settlement's own
  // captured-scope re-check refuses the page, retires and aborts its controller.
  let current = true
  const fixture = makeHistorySeat(t, { isCurrent: () => current })
  fixture.port.holdNext()
  fixture.seat.open()
  const firstSignal = fixture.port.held().signal
  assert.equal(firstSignal.aborted, false, 'the open read started')
  // The scope dies with nobody telling the seat, then the page answers.
  current = false
  fixture.port.resolveHeld([{ content: 'a page from the dead scope' }])
  await waitUntil('stale settlement retires its request', () => firstSignal.aborted)
  assert.equal(firstSignal.aborted, true,
    'the settlement retired the round, and retirement aborts this read\u2019s controller')
  assert.deepEqual(fixture.fatal, [], 'refusing a dead scope is not a failure')
  assert.equal(fixture.seat.renderState(), undefined, 'the card is gone')
  assert.equal(fixture.seat.isOpen(), false, 'it owns no keys, no caret and no Composer seat')
  // The refused page must also not be carried into the next card.
  current = true
  fixture.port.holdNext()
  fixture.seat.open()
  assert.equal(fixture.port.searchSignals.length, 2, 'a reopened card starts its own read')
  assert.notEqual(fixture.port.held().signal, firstSignal, 'with a fresh controller')
  assert.equal(fixture.seat.renderState()?.rows.length, 0, 'and nothing from the dead scope is in it')
})

test('uppercase letters and CSI-u shift symbols edit the History query', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.cardPainted(), 'the card opened')
  h.key('A')
  await h.painted(() => h.queryField()?.text === 'A', 'the uppercase literal from the terminal decoded')
  h.key('\u001b[65;2u')
  await h.painted(() => h.queryField()?.text === 'AA', 'the CSI-u shifted letter appended')
  h.key('\u001b[95;2u')
  await h.painted(() => h.queryField()?.text === 'AA_', 'the CSI-u shifted underscore appended')
  await h.painted(() => h.requests.at(-1)?.query === 'AA_', 'the filtered Remote round carried the shifted query')
  assert.deepEqual(h.queryField(), { text: 'AA_', cursor: 3 })
})

test('pure cursor motion and edge deletes keep the loaded History results, selection and preview', async (t) => {
  const h = await mountHistoryPane(t)
  h.key(CTRL_R)
  await h.painted(() => h.requests.length === 1, 'the first round')
  h.key('a')
  await h.painted(() => h.queryField()?.text === 'a' && h.requests.at(-1)?.query === 'a',
    'the filtered round')
  await h.painted(() => h.selected().length === 1 && h.actionsEnabled(), 'the selected exact body is ready')
  const requestsBefore = h.requests.length
  const selection = h.selected()

  h.key(LEFT)
  await h.painted(() => h.queryField()?.cursor === 0, 'Left moved the caret only')
  assert.deepEqual(h.selected(), selection, 'the selection survived pure cursor motion')
  h.key(BACKSPACE)
  h.key(END)
  await h.painted(() => h.queryField()?.cursor === 1 && h.queryField()?.text === 'a',
    'Backspace at the start changed nothing and End moved the caret')
  assert.deepEqual(h.selected(), selection)
  h.key(DELETE)
  h.key(HOME)
  await h.painted(() => h.queryField()?.cursor === 0 && h.queryField()?.text === 'a',
    'Delete at the end changed nothing and Home moved the caret')
  assert.deepEqual(h.selected(), selection)
  h.key(RIGHT)
  await h.painted(() => h.queryField()?.cursor === 1, 'Right moved the caret back')

  await h.observeAbsence()
  assert.equal(h.requests.length, requestsBefore, 'pure caret motion schedules no redundant Remote search')
  assert.equal(h.actionsEnabled(), true, 'the loaded exact preview stayed ready')
  assert.deepEqual(h.selected(), selection)
})
