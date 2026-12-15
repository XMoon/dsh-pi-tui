/**
 * TSP I-E: the application COMPOSITION of the `Ctrl+R` History search.
 *
 * This is the lane that proves the seat is wired to the ONE owner of every fact
 * it acts on, through the production chain
 * `SurfaceRuntime.start` → `SurfaceRendererMount.mount(image, status,
 * historySearch)` → `bindHistorySearch` → `createTspHistorySearch` → the
 * official Remote accepted-history seat `createRemoteHistorySeat` → the mount's
 * ONE `TspComposer` and ONE Client-local copy callback. The currentness
 * authority is the REAL `createSessionScopeAuthority` over the REAL
 * `createSessionOwnershipCore`, so the refusals below are driven by an actual
 * owner/generation publication — never by a pre-answered `isCurrent: () => true`
 * boolean.
 *
 * EVIDENCE LEVEL: application-composed / SDK wire. The `SurfaceRuntime`, its
 * mount, the ownership core, the scope authority, the TSP renderer, the official
 * Remote seat and the SDK are production code; the Host accepted-history read
 * is a structural `HistorySearchReadPort` returning official DTOs, and the
 * scripted tty stands in for a physical client. The real Host accepted-history
 * read and controller composition have their own integration witnesses.
 *
 * What THIS file owns and no other lane proves: the mount receives the SAME
 * Remote read/diagnostics/capture/factory inputs the surface was given, the
 * captured real scope includes a `RemoteHistoryOpenScope` face tied to that
 * authority, the scope is captured exactly once per open, and an owner
 * publication / same-id reopen / generation bump that lands while a read, a
 * copy or a painted frame is in flight retires the older card instead of
 * writing into the newer Session.
 * @module @xmoon76/dsh-pi-tui/test/app/tern-tsp-history-search-composition
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'vitest'
import { connect as sdkConnect, type Session } from '@stencil-hq/tern'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority, type SessionScope } from '../../src/app/session/scope.ts'
import { createSurfaceRuntime, type SurfaceRendererMount } from '../../src/app/surface/runtime.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import type { RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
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
import { createRemoteHistorySeat } from '../../src/runtime/history-search-seat.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const CTRL_R = '\u0012'
const ENTER = '\r'
const TAB = '\t'
const ESCAPE = '\u001b'
const ALT_C = '\u001bc'
/** The Remote seat's default debounce is 75 ms. One bounded absence window
 *  covers four debounce intervals plus the SDK's own input dispatch. */
const REMOTE_DEBOUNCE_MS = 75
const ABSENCE_WINDOW_MS = REMOTE_DEBOUNCE_MS * 4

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

/** One row of the structural Host accepted-history read. */
interface StubRow {
  readonly content: string
  readonly cwd: string
  readonly sessionId: string
  readonly ts: number
}

function stubRow(content: string, cwd: string, sessionId: string, ts: number): StubRow {
  return { content, cwd, sessionId, ts }
}

interface RowEntry {
  readonly row: StubRow
  readonly item: HistorySearchItem
}

/** The narrow structural Host read: official DTO pages and body chunks,
 *  sorted newest-first like the Host index, with an explicit hold for the
 *  in-flight lifecycle cases. */
class CompositionHistoryReadPort implements HistorySearchReadPort {
  readonly requests: HistorySearchRequest[] = []
  readonly signals: AbortSignal[] = []
  readonly readRequests: HistoryReadTextRequest[] = []
  private readonly entries: RowEntry[] = []
  private readonly texts = new Map<string, string>()
  private nextMessageIndex = 0
  private armedHold = false
  private pendingHeld: {
    readonly request: HistorySearchRequest
    readonly signal: AbortSignal
    readonly resolve: (response: HistorySearchResponse) => void
  } | undefined

  constructor(rows: readonly StubRow[]) {
    this.addRows(rows)
  }

  addRows(rows: readonly StubRow[]): void {
    for (const row of rows) this.entries.push(this.entryOf(row))
  }

  private entryOf(row: StubRow): RowEntry {
    const index = this.nextMessageIndex
    this.nextMessageIndex += 1
    const messageId = `m${String(index)}`
    const contentSha256 = sha256(row.content)
    this.texts.set(`${row.sessionId}\u0000${messageId}`, row.content)
    return {
      row,
      item: {
        sessionId: row.sessionId,
        messageId,
        firstEventSeq: index + 1,
        acceptedAt: row.ts,
        effectiveCwd: row.cwd,
        preview: row.content.split('\n')[0] ?? '',
        contentLength: row.content.length,
        contentSha256,
        hasNonText: false,
      },
    }
  }

  holdNext(): void {
    this.armedHold = true
  }

  resolveHeld(rows: readonly StubRow[] = []): void {
    assert.equal(this.settleHeld(rows), true, 'a held Remote search exists')
  }

  settleHeld(rows: readonly StubRow[] = []): boolean {
    const pending = this.pendingHeld
    if (pending === undefined) return false
    this.pendingHeld = undefined
    const entries = rows.map(row => this.entryOf(row))
    pending.resolve({
      kind: 'ready',
      generation: 'gen-1',
      items: entries.map(entry => entry.item),
      nextCursor: null,
    })
    return true
  }

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.requests.push(request)
    this.signals.push(signal)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (this.armedHold) {
      this.armedHold = false
      assert.equal(this.pendingHeld, undefined, 'only one scripted search is held at a time')
      let resolve!: (response: HistorySearchResponse) => void
      const promise = new Promise<HistorySearchResponse>((accept) => { resolve = accept })
      this.pendingHeld = { request, signal, resolve }
      return promise
    }
    const query = request.query.toLowerCase()
    const matched = this.entries
      .filter(({ row, item }) => {
        if (request.scope === 'session' && item.sessionId !== request.sessionId) return false
        if (request.scope === 'directory' && item.effectiveCwd !== request.cwd) return false
        return query === '' || row.content.toLowerCase().includes(query)
      })
      .sort((left, right) => right.row.ts - left.row.ts || left.row.content.localeCompare(right.row.content))
    return {
      kind: 'ready',
      generation: 'gen-1',
      items: matched.slice(0, request.limit).map(entry => entry.item),
      nextCursor: null,
    }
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

interface ReceivedBinding {
  keys: string[]
  read: unknown
  diag: unknown
  captureScope: unknown
  createRemoteSeat: unknown
}

interface ForwardedInputs {
  readonly read: unknown
  readonly diag: unknown
  readonly captureScope: unknown
  readonly createRemoteSeat: unknown
}

interface ChainHarness {
  readonly pane: TspPane
  readonly home: string
  readonly renderer: () => TspRenderer
  /** The identity witnesses the mount received. */
  readonly received: ReceivedBinding
  /** The exact Remote inputs this composition handed to `surface.start`. */
  readonly forwarded: ForwardedInputs
  readonly binds: { history: number; status: number; images: number }
  readonly captures: { count: number }
  readonly requests: HistorySearchRequest[]
  readonly signals: AbortSignal[]
  readonly copies: string[]
  readonly submits: string[]
  /** Add rows to the structural Host accepted-history read. */
  addRows(rows: readonly StubRow[]): void
  /** Publishes a NEW owner through the REAL ownership core. */
  publishOwner(sessionId: string): void
  /** Parks the next Remote search the seat issues; `releaseHeld` settles it late. */
  holdNextRead(): void
  releaseHeld(rows?: readonly StubRow[]): void
  copySettlement(): (copied: boolean) => void
  draft(): { text: string; cursor: number }
  texts(): string[]
  cardPainted(): boolean
  cardIds(): string[]
  actionsEnabled(): boolean
  ids(match: RegExp): string[]
  type(bytes: string): void
  /** A click the seat must REFUSE: a refused gesture owes no frame, so waiting
   *  for one would be a false signal — this delivers it and observes absence. */
  clickRefused(id: string): void
  observeAbsence(): Promise<void>
  dispose(): Promise<void>
}

async function mountChain(
  life: TestLifecycle,
  sessionId0: string,
  options?: { readonly sessionless?: boolean },
): Promise<ChainHarness> {
  const home = life.tempDir('dsh-ie-composition-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const rows: StubRow[] = [
    stubRow('alpha one prompt', home, sessionId0, 1_700_000_000_000),
    stubRow('beta two prompt about tern', home, sessionId0, 1_700_000_000_001),
    stubRow('gamma three prompt', home, sessionId0, 1_700_000_000_002),
  ]

  const pane = installTspPane({ composerActions: true, historySearch: true })
  life.defer(() => pane.restore())
  const connected = await sdkConnect({ timeout: 500, exitHooks: false })
  assert.ok(connected !== null, 'the shipped SDK accepts the scripted pane')
  const session: Session = connected
  let rendererOwned = false
  life.defer(async () => { if (!rendererOwned) await session.close() })

  const port = new CompositionHistoryReadPort(rows)

  // The REAL ownership stack: the same two authorities `bootstrap` composes.
  const ownership = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  // A sessionless start is the REAL pre-first-session state: the ownership core
  // has no subject at all, so `captureHistoryScope()` reports no session id.
  if (options?.sessionless !== true) ownership.setCurrentOwner({} as never, sessionId0)
  const scopeAuthority = createSessionScopeAuthority({
    current: () => {
      const subject = ownership.captureSubject()
      if (subject === undefined) return { subject: undefined, sessionId: undefined, generation: ownership.generation() }
      const sessionId = ownership.currentSessionId()
      if (sessionId === undefined) throw new Error('a live ownership subject must carry a session id')
      return { subject, sessionId, generation: ownership.generation() }
    },
    isSubjectCurrent: subject => ownership.isSubjectCurrent(subject),
  })

  const binds = { history: 0, status: 0, images: 0 }
  const received: ReceivedBinding = {
    keys: [],
    read: undefined,
    diag: undefined,
    captureScope: undefined,
    createRemoteSeat: undefined,
  }
  const copies: string[] = []
  const submits: string[] = []
  let settleCopy: ((copied: boolean) => void) | undefined
  let mountedRenderer: TspRenderer | undefined

  const rendererMount: SurfaceRendererMount = {
    // The production mount projection: the Remote read/diagnostics/capture/
    // factory bundle, installed synchronously and exactly once, then the
    // renderer's own members forwarded.
    mount: (binding, statusReader, historySearch) => {
      binds.status += 1
      binds.images += 1
      binds.history += 1
      received.keys = Object.keys(historySearch).sort()
      received.read = historySearch.read
      received.diag = historySearch.diag
      received.captureScope = historySearch.captureScope
      received.createRemoteSeat = historySearch.createRemoteSeat
      mountedRenderer = mountTspRenderer(session, {
        copyVisual: async (text) => {
          copies.push(text)
          return new Promise<boolean>(resolve => { settleCopy = resolve })
        },
        requestExit: () => {},
        onFatal: (error) => { throw new Error(`the mount routed a fatal: ${String(error)}`) },
      })
      rendererOwned = true
      mountedRenderer.bindStatusReader(statusReader)
      mountedRenderer.bindImages(binding)
      mountedRenderer.bindHistorySearch(historySearch)
      return mountedRenderer
    },
    releaseUnmounted: async () => { await mountedRenderer?.dispose() },
  }

  const nullPresentation = {
    handleFocusReport: () => {}, markFocused: () => {}, focusState: () => 'focused' as const,
    notify: () => {}, enableFocusReporting: () => {}, disableFocusReporting: () => {},
  }
  const routing = {
    isCleanedUp: () => false, isAttachedSession: () => false, currentSessionId: () => ownership.currentSessionId(),
    hasLiveAgent: () => true, completionOwnerId: () => undefined, observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => ({}), viewedChildId: () => undefined,
    viewedChild: () => { throw new Error('no viewer in this composition') },
    mainFolder: () => ({}), viewedChildFolder: () => { throw new Error('no viewer in this composition') },
    pendingSubjectId: () => undefined, pendingSnapshot: () => undefined, submissionEchoes: () => undefined,
    queueTextOf: () => '', exitView: () => {}, refreshStatusCheap: () => {}, refreshStatusAndWelcome: () => {},
    refreshWorkspaceFacts: () => {}, applyGoalChange: () => {}, sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false, settleLocalSubmitAck: () => {}, markSubmitLatency: () => {},
    currentWorkingFromLog: () => false, flushTurn: () => {}, registeredAgentIs: () => false,
    isCurrentOwnerAgent: () => false, viewedChildAgent: () => undefined, setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {}, agentForSession: () => undefined,
    applyViewedChildAssistantInput: () => { throw new Error('no viewer in this composition') },
    applyMainAssistantInput: () => {},
  } as unknown as SurfaceEventRoutingSource<never>

  const surface = createSurfaceRuntime<never>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation as never,
    notificationMode: undefined,
    notificationMethod: undefined,
    mainProgressAuthority: 'local-events',
    terminalProgress: undefined,
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  let disposal: Promise<void> | undefined
  const dispose = () => disposal ??= Promise.resolve(surface.dispose())
  // Release deliberately held fixture promises after teardown, never into a live owner.
  life.defer(() => { port.settleHeld([]); settleCopy?.(false) })
  life.defer(dispose)
  const captures = { count: 0 }
  const sentCaptureScope = (): {
    readonly sessionId: string | undefined
    readonly isCurrent: () => boolean
    readonly remote: RemoteHistoryOpenScope
  } => {
    captures.count += 1
    const scope = scopeAuthority.capture()
    return {
      sessionId: scope.sessionId,
      isCurrent: () => scopeAuthority.isCurrent(scope),
      remote: createTestRemoteScope(scope.sessionId, scope, home, scopeAuthority),
    }
  }
  surface.attachEventRouting(routing)
  surface.start({
    events: {
      onSubmit: (text: string) => { submits.push(text) },
      onExit: () => {},
      shouldRememberInput: () => true,
    } as never,
    renderer: rendererMount,
    workspaceRoot: home,
    iconStyle: 'emoji',
    displayState: { preset: 'compact' },
    historySearchRead: port,
    historySearchDiag: QUIET_DIAG,
    historySeatFactory: createRemoteHistorySeat,
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    // The SAME atomic bridge bootstrap passes: one capture, no re-derived id.
    captureHistoryScope: sentCaptureScope,
    onTerminalResize: () => {},
    copySelection: async () => true,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: (text: string) => text,
  } as never)
  surface.bindRendererInput()

  const harness: ChainHarness = {
    pane,
    home,
    renderer: () => {
      assert.ok(mountedRenderer, 'the TSP renderer committed its mount')
      return mountedRenderer
    },
    received,
    forwarded: {
      read: port,
      diag: QUIET_DIAG,
      captureScope: sentCaptureScope,
      createRemoteSeat: createRemoteHistorySeat,
    },
    binds,
    captures,
    requests: port.requests,
    signals: port.signals,
    copies,
    submits,
    addRows(added) { port.addRows(added) },
    publishOwner(sessionId) {
      // The synchronous publication seam itself: a NEW owner object under the
      // id. `setCurrentOwner` bumps the generation the older capture pinned,
      // so a same-id reopen (A→B→A) is stale by OWNER identity, not by string.
      ownership.setCurrentOwner({} as never, sessionId)
    },
    holdNextRead() { port.holdNext() },
    releaseHeld(rowsToRelease = []) { port.resolveHeld(rowsToRelease) },
    copySettlement() {
      assert.ok(settleCopy !== undefined, 'a copy write is in flight')
      const settleNow = settleCopy!
      return (copied: boolean) => settleNow(copied)
    },
    draft: () => {
      const node = wireNodes(pane).find(candidate => candidate.id === 'dock.quiet-composer.composer')
      return { text: String(node?.p.text ?? ''), cursor: Number(node?.p.cursor ?? 0) }
    },
    texts: () => wireNodes(pane).map(node => {
      const value = (node.p as { text?: unknown }).text
      return typeof value === 'string' ? value : ''
    }).filter(Boolean),
    cardPainted: () => wireNodes(pane).some(node => node.id.includes('history-card')),
    cardIds: () => wireNodes(pane)
      .map(node => node.id)
      .filter(id => /history-card-\d+$/u.test(id)),
    actionsEnabled: () => {
      const copy = wireNodes(pane).find(node => /-copy$/u.test(node.id))
      if (copy === undefined) return false
      const attrs = copy.p['attrs'] as Record<string, unknown> | undefined
      return attrs?.['aria-disabled'] !== 'true'
    },
    ids: (match) => wireNodes(pane).map(node => node.id).filter(id => match.test(id)),
    type(bytes) { pane.key(bytes) },
    clickRefused(id) { pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id, act: 'click' }) },
    async observeAbsence() {
      // reason: a refused late settlement writes no frame by design, and the
      // absence contract is bounded over the Remote seat's default debounce.
      await waitFixedSlice(ABSENCE_WINDOW_MS)
    },
    dispose,
  }
  await waitUntil('the mount painted its composer editor',
    () => wireNodes(pane).some(node => node.id === 'dock.quiet-composer.composer'))
  return harness
}

function createTestRemoteScope(
  sessionId: string | undefined,
  scope: SessionScope,
  cwd: string,
  scopeAuthority: ReturnType<typeof createSessionScopeAuthority>,
): RemoteHistoryOpenScope {
  let disposed = false
  const listeners = new Set<() => void>()
  return {
    initialScope: sessionId === undefined ? 'all' : 'session',
    directory: () => ({ available: true, cwd }),
    isCurrent: () => !disposed && scopeAuthority.isCurrent(scope),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
    },
  }
}

test('a sessionless open starts on All, offers no Session scope and retires when a session is published', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a', { sessionless: true })
  {
    h.type(CTRL_R)
    await waitUntil('the sessionless card opened', () => h.cardPainted())
    assert.ok(h.texts().includes('Scope: All \u2304'),
      `a sessionless start defaults to All: ${JSON.stringify(h.texts().filter(text => text.startsWith('Scope')))}`)
    const first = h.requests.at(-1)
    assert.ok(first !== undefined, 'the initial Remote request exists')
    assert.equal(first.scope, 'all', 'the sessionless default is All')
    assert.equal('sessionId' in first, false, 'the read carried no session id')
    assert.equal('cwd' in first, false, 'an All request carries no cwd')
    assert.equal(first.limit, 25)
    // The first real session arrives while the card is open: the capture this
    // card pinned is no longer what the surface owns, so the card is retired by
    // the next entry rather than quietly re-scoped under the new owner.
    // Hold the round the sessionless card is running, so the publication lands
    // MID-READ and the retirement's own effect is observable.
    h.holdNextRead()
    h.type('x')
    await waitUntil('the held round started', () => h.requests.at(-1)?.query === 'x')
    h.publishOwner('ses_a')
    h.releaseHeld([stubRow('a page captured under the sessionless scope', h.home, 'ses_a', 1_700_000_000_000)])
    await waitUntil('retired sessionless card disappeared', () => !h.cardPainted())
    assert.equal(h.cardPainted(), false,
      'the card whose captured scope died paints nothing, and its late page never reaches the frame')
    assert.equal(h.texts().some(text => text.includes('a page captured under the sessionless scope')), false)
    h.type(CTRL_R)
    await waitUntil('a fresh card opened for the owned session', () => h.cardPainted()
      && h.requests.at(-1)?.scope === 'session')
    assert.ok(h.texts().includes('Scope: Session \u2304'),
      'the reopened card offers Session because a session now exists')
    const reopened = h.requests.at(-1)!
    assert.equal('sessionId' in reopened ? reopened.sessionId : undefined, 'ses_a',
      'and the read carries the live session id')
    assert.equal('cwd' in reopened, false)
    assert.equal(reopened.limit, 25)
  }
})

test('disposal retires the seat and a read that answers afterwards paints nothing', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  h.type(CTRL_R)
  await waitUntil('the card opened', () => h.cardPainted())
  h.holdNextRead()
  h.type('t')
  await waitUntil('the held round started', () => h.requests.at(-1)?.query === 't')
  const framesBefore = h.pane.frameCount()
  await h.dispose()
  // The answer arrives AFTER the mount is gone: it must neither paint nor throw.
  h.releaseHeld([])
  await h.observeAbsence()
  assert.equal(h.pane.frameCount(), framesBefore, 'a disposed mount committed no frame')
})

test('a Modal park under the REAL scope authority keeps the same card and its page', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    const cardBefore = h.cardIds()
    h.holdNextRead()
    h.type('ter')
    await waitUntil('the held round started', () => h.requests.at(-1)?.query === 'ter')
    let settled = false
    const outcome = h.renderer().interaction.showApprovalPrompt(
      { toolName: 'tool-a', reason: 'composition park', arguments: '{}' }, true)
    void outcome.then(() => { settled = true })
    await waitUntil('the modal parked the card', () => !h.cardPainted())
    h.releaseHeld([stubRow('parked page row', h.home, 'ses_a', 1_700_000_001_000)])
    await h.observeAbsence()
    assert.equal(h.cardPainted(), false, 'a parked card paints no operable rows')
    h.type('y')
    await waitUntil('the approval settled', () => settled)
    await waitUntil('the SAME card returned', () => h.cardPainted())
    assert.deepEqual(h.cardIds(), cardBefore, 'and it is still the one card instance')
    assert.equal(h.binds.history, 1, 'and it is still the one installed seat')
    assert.ok(h.texts().some(text => text === 'Results · 1 shown'), 'with its settled page painted')
    assert.ok(h.texts().some(text => text.includes('parked page row')), 'and the page that settled under the park')
  }
})

// ── A. One owner per fact, all the way down ─────────────────────────────────

test('one mount forwards the Remote inputs and captures one real scope authority per open through Session, Directory and All', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  assert.deepEqual(h.binds, { history: 1, status: 1, images: 1 })
  assert.equal(h.received.read, h.forwarded.read, 'the Host read port identity is forwarded unchanged')
  assert.equal(h.received.diag, h.forwarded.diag, 'the diagnostics channel identity is forwarded unchanged')
  assert.equal(h.received.captureScope, h.forwarded.captureScope, 'the atomic scope capture is forwarded unchanged')
  assert.equal(h.received.createRemoteSeat, h.forwarded.createRemoteSeat,
    'the Remote seat factory identity is forwarded unchanged')
  assert.equal(h.received.keys.includes('source'), false, 'no retired local source input reaches the mount')
  assert.equal(h.received.keys.includes('cwd'), false, 'no separate local cwd input reaches the mount')
  assert.equal(h.captures.count, 0)
  h.type(CTRL_R)
  await waitUntil('first Remote page', () => h.texts().includes('Results · 3 shown'))
  assert.equal(h.captures.count, 1)
  assert.equal(h.requests.length, 1)
  const first = h.requests[0]!
  assert.equal(first.scope, 'session')
  assert.equal('sessionId' in first ? first.sessionId : undefined, 'ses_a')
  assert.equal(first.query, '')
  assert.equal(first.limit, 25)
  assert.equal('cwd' in first, false)
  assert.equal('cursor' in first, false)
  assert.ok(h.texts().some(text => text.includes('gamma three prompt')))
  h.type('prom')
  await waitUntil('typed filter dispatch', () => h.requests.at(-1)?.query === 'prom')
  h.type(TAB)
  await waitUntil('settled Directory page', () => {
    const last = h.requests.at(-1)
    return last?.scope === 'directory' && last.query === 'prom'
      && h.texts().includes('Scope: Directory ⌄') && h.texts().includes('Results · 3 shown')
      && h.texts().includes('›gamma three prompt')
  })
  const directoryRequest = h.requests.at(-1)!
  assert.equal(directoryRequest.scope, 'directory')
  assert.equal('cwd' in directoryRequest ? directoryRequest.cwd : undefined, h.home,
    'Directory carries the captured Host cwd')
  assert.equal('sessionId' in directoryRequest, false)
  assert.equal(directoryRequest.query, 'prom')
  assert.equal(directoryRequest.limit, 25)
  assert.equal('cursor' in directoryRequest, false)
  h.type(TAB)
  await waitUntil('settled All page', () => {
    const last = h.requests.at(-1)
    return last?.scope === 'all' && last.query === 'prom'
      && h.texts().includes('Scope: All ⌄') && h.texts().includes('Results · 3 shown')
      && h.texts().includes('›gamma three prompt')
  })
  const allRequest = h.requests.at(-1)!
  assert.equal(allRequest.scope, 'all')
  assert.equal('sessionId' in allRequest, false)
  assert.equal('cwd' in allRequest, false)
  assert.equal(allRequest.query, 'prom')
  assert.equal(allRequest.limit, 25)
  assert.equal('cursor' in allRequest, false)
  assert.equal(h.captures.count, 1, 'query and scope changes reused the original capture')
  assert.deepEqual(h.requests.map(request => request.scope), ['session', 'session', 'directory', 'all'])
  for (const request of h.requests.slice(1)) {
    assert.equal(request.query, 'prom')
    assert.equal(request.limit, 25)
  }
  for (const request of h.requests.slice(0, 2)) {
    assert.equal(request.scope, 'session')
    assert.equal('sessionId' in request ? request.sessionId : undefined, 'ses_a')
    assert.equal('cwd' in request, false)
  }
  await waitUntil('All exact Remote body ready', () => h.actionsEnabled())
  h.type(ENTER)
  await waitUntil('Restore writes the exact selected draft',
    () => h.draft().text === 'gamma three prompt' && !h.cardPainted())
  assert.equal(h.submits.length, 0)
  h.type(CTRL_R)
  await waitUntil('second open captures a fresh scope', () => h.cardPainted() && h.captures.count === 2)
  assert.equal(h.captures.count, 2)
})

test('Session scope searches this session across directories; Restore never submits and Directory stays single-directory', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    // Read ONLY the history card's own nodes: the Composer is visible above the
    // card and legitimately keeps the restored draft text.
    const cardTexts = (): string[] => wireNodes(h.pane)
      .filter(node => String(node.p.role ?? '').startsWith('dsh.history.'))
      .flatMap(node => typeof node.p.text === 'string' && node.p.text !== '' ? [node.p.text] : [])
    // The SAME session also submitted from another working directory,
    // together with a different session's row in that directory.
    h.addRows([
      stubRow('cross cwd prompt from ses_a', '/old-workspace', 'ses_a', 1_700_000_000_900),
      stubRow('distractor from ses_b', '/old-workspace', 'ses_b', 1_700_000_000_950),
    ])
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    await waitUntil('all four session rows painted', () => cardTexts().some(text => text.startsWith('Results · 4 shown')))
    assert.ok(cardTexts().some(text => text.includes('cross cwd prompt from ses_a')),
      'the other cwd row of THIS session is in Session scope')
    assert.ok(!cardTexts().some(text => text.includes('distractor from ses_b')),
      'another session never leaks into Session scope')
    await waitUntil('the exact cross-cwd Remote body is ready', () => h.actionsEnabled())
    h.type(ENTER)
    await waitUntil('the exact cross-cwd row was restored', () => h.draft().text === 'cross cwd prompt from ses_a')
    assert.equal(h.submits.length, 0, 'Restore is a draft write, never a submit')
    // Reopen and Tab to Directory: only the open-time cwd is eligible.
    h.type(CTRL_R)
    await waitUntil('the card reopened', () => h.cardPainted())
    h.type(TAB)
    await waitUntil('Directory round settled', () => {
      const texts = cardTexts()
      return texts.includes('Scope: Directory ⌄')
        && texts.some(text => text.startsWith('Results · 3 shown'))
        && !texts.some(text => text.includes('cross cwd prompt from ses_a'))
    })
    const directoryRequest = h.requests.at(-1)!
    assert.equal(directoryRequest.scope, 'directory')
    assert.equal('cwd' in directoryRequest ? directoryRequest.cwd : undefined, h.home)
    assert.equal(directoryRequest.limit, 25)
    assert.ok(!cardTexts().some(text => text.includes('cross cwd prompt from ses_a')),
      'Directory never scans the other cwd rows')
    h.type(ESCAPE)
    await waitUntil('Escape closed the card', () => !h.cardPainted())
    assert.equal(h.draft().text, 'cross cwd prompt from ses_a', 'Esc leaves the draft untouched')
    assert.equal(h.submits.length, 0)
  }
})

// ── B. A publication during an in-flight read or copy refuses the late result ─

test('an owner publication between the read and its settlement refuses the retired page', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.holdNextRead()
    h.type(CTRL_R)
    await waitUntil('the held round started', () => h.requests.length === 1)
    h.publishOwner('ses_b')
    h.releaseHeld([stubRow('page read for the retired owner', '/w', 'ses_a', 1_800_000_000_000)])
    await waitUntil('retired owner card disappeared', () => !h.cardPainted())
    assert.equal(h.texts().some(text => text.includes('page read for the retired owner')), false,
      'the retired owner page was never painted')
    assert.equal(h.cardPainted(), false, 'the card with the dead capture left the frame')
    h.type(ENTER)
    await h.observeAbsence()
    assert.equal(h.draft().text, '', 'and its rows restored nothing into the newer Session')
    assert.equal(h.submits.some(text => text.includes('retired owner')), false,
      'the retired page never reached the submission path either')
  }
})

test('a Copy settlement that lands after a publication announces nothing onto the newer owner', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    await waitUntil('the rows painted', () => h.texts().some(text => text === 'Results · 3 shown'))
    await waitUntil('the exact Remote body is ready', () => h.actionsEnabled())
    h.type(ALT_C)
    await waitUntil('the copy write started', () => h.copies.length === 1)
    assert.equal(h.copies[0], 'gamma three prompt',
      'the RAW stored bytes of the selected row reached the ONE Client-local copy policy')
    h.publishOwner('ses_b')
    h.copySettlement()(true)
    await h.observeAbsence()
    assert.equal(h.texts().some(text => text.includes('Copied the history entry')), false,
      'the retired settlement stated nothing on the dock')
  }
})

test('a painted Restore cell from the older card cannot act after a same-id reopen', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    await waitUntil('the rows painted', () => h.texts().some(text => text === 'Results · 3 shown'))
    await waitUntil('the exact Remote body is ready', () => h.actionsEnabled())
    const restore = h.ids(/-restore$/)[0]!
    assert.ok(restore.includes('history-card'), 'the cell belongs to this card')
    // A→B→A: the SAME id, a NEW owner object. A string equality would accept.
    h.publishOwner('ses_b')
    h.publishOwner('ses_a')
    h.clickRefused(restore)
    await h.observeAbsence()
    assert.equal(h.draft().text, '', 'the older capture restored nothing under the reopened Session')
    assert.equal(h.submits.length, 0, 'and never submitted')
  }
})

test('a new projection source at the transcript commit retires the card and aborts its in-flight read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    h.holdNextRead()
    h.type('ter')
    await waitUntil('the held round started', () => h.requests.at(-1)?.query === 'ter')
    const inFlight = h.signals.at(-1)!
    assert.equal(inFlight.aborted, false, 'the held Remote read is live before the commit')
    // The production commit point: a NEW opaque source token is a new
    // presentation subject (session commit / cold rehydrate / viewer switch).
    // The card belongs to the outgoing subject, so it goes with it HERE —
    // synchronously, exactly like the sibling completion and quick-menu seats.
    h.renderer().display.setTranscript([], undefined, undefined, undefined, undefined, { identity: 'new-subject' })
    assert.equal(inFlight.aborted, true,
      'the commit aborted the outgoing subject\u2019s read instead of leaving it running')
    h.releaseHeld([stubRow('a page from the outgoing subject', h.home, 'ses_a', 1_700_000_000_000)])
    await h.observeAbsence()
    assert.equal(h.cardPainted(), false, 'and the retired card paints nothing when its answer arrives')
    assert.equal(h.draft().text, '', 'nothing was restored under the incoming subject')
  }
})

// ── C. The composition never gains a second authority ───────────────────────

test('the hydration commit retires the card with pure state and the outer frame carries it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.holdNextRead()
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    const requestsBefore = h.requests.length
    assert.equal(requestsBefore, 1, 'the hydration fence held the initial Remote request')
    h.renderer().display.beginSessionHydration()
    assert.equal(h.cardPainted(), false, 'the hydration commit carries the frame with no card')
    assert.equal(h.requests.length, requestsBefore, 'the retire inside the seam issued no new read')
    h.releaseHeld([stubRow('page read during hydration', '/w', 'ses_a', 1)])
    h.type(ENTER)
    await h.observeAbsence()
    assert.equal(h.draft().text, '', 'the retired card restored nothing')
    assert.equal(h.requests.length, requestsBefore, 'and issued no further read')
    h.renderer().display.setTranscript([], undefined, undefined, undefined, undefined, {})
    await waitUntil('the hydration frame painted', () => !h.cardPainted())
    assert.equal(h.cardPainted(), false, 'the outer commit carries the frame with no card')
  }
})
