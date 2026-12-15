/**
 * TSP I-E: the application COMPOSITION of the `Ctrl+R` History search.
 *
 * This is the lane that proves the seat is wired to the ONE owner of every fact
 * it acts on, through the production chain
 * `bootstrap`-shaped `SurfaceRuntime.start` → `SurfaceRendererMount.mount(
 * image, status, historySearch)` → `bindHistorySearch` →
 * `createTspHistorySearch` → the mount's ONE `TspComposer` and ONE Client-local
 * copy callback. The currentness authority is the REAL
 * `createSessionScopeAuthority` over the REAL `createSessionOwnershipCore`, so
 * the refusals below are driven by an actual owner/generation publication —
 * never by a pre-answered `isCurrent: () => true` boolean.
 *
 * EVIDENCE LEVEL: application-composed / SDK wire. The `SurfaceRuntime`, its
 * mount, the ownership core, the scope authority, the TSP renderer and the SDK
 * are production code; the search source is a narrow UI-seam stub and the
 * scripted tty stands in for a physical client. The real Host accepted-history
 * read and controller composition have their own integration witnesses.
 *
 * What THIS file owns and no other lane proves: the mount receives the SAME
 * search source the surface was given, the scope is captured exactly once per
 * open, and an owner publication / same-id reopen / generation bump that lands
 * while a read, a copy or a painted frame is in flight retires the older card
 * instead of writing into the newer Session.
 * @module @xmoon76/dsh-pi-tui/test/app/tern-tsp-history-search-composition
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { connect as sdkConnect } from '@stencil-hq/tern'
import type { Session } from '@stencil-hq/tern'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority } from '../../src/app/session/scope.ts'
import { createSurfaceRuntime, type SurfaceRendererMount } from '../../src/app/surface/runtime.ts'
import type { SurfaceEventRoutingSource } from '../../src/app/surface/event-routing.ts'
import type { ComposerSubmitRequest } from '../../src/tui-app.ts'
import type { HistorySearchPage, HistorySearchRequest, HistorySearchResult, HistorySearchSource } from '../../src/client/history/search.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const CTRL_R = '\u0012'
const ENTER = '\r'
const TAB = '\t'
/** One bounded window: long enough for the seat's own debounce plus an SDK
 *  input dispatch, so "nothing happened" is a real observation. */
const ABSENCE_WINDOW_MS = 400

interface ChainHarness {
  readonly pane: TspPane
  readonly renderer: () => TspRenderer
  /** The identity witnesses the mount received. */
  readonly received: { source: unknown; cwd: unknown; captureScope: unknown }
  readonly binds: { history: number; status: number; images: number }
  readonly captures: { count: number }
  readonly requests: HistorySearchRequest[]
  readonly copies: string[]
  readonly submits: string[]
  /** The real source object this composition handed to `surface.start`. */
  /** The object the surface forwarded to the mount (identity witness). */
  readonly boundSource: unknown
  /** Add rows to the narrow in-memory search seam. */
  addRows(rows: readonly StubRow[]): void
  /** Publishes a NEW owner through the REAL ownership core. */
  publishOwner(sessionId: string): void
  /** Parks the next read the seat issues; `releaseHeld` settles it late. */
  holdNextRead(): void
  releaseHeld(page?: HistorySearchPage): void
  copySettlement(): (copied: boolean) => void
  draft(): { text: string; cursor: number }
  texts(): string[]
  cardPainted(): boolean
  ids(match: RegExp): string[]
  type(bytes: string): void
  /** A click the seat must REFUSE: a refused gesture owes no frame, so waiting
   *  for one would be a false signal — this delivers it and observes absence. */
  clickRefused(id: string): void
  observeAbsence(): Promise<void>
  dispose(): Promise<void>
}

/** One row of the narrow in-memory History search seam. */
interface StubRow {
  readonly content: string
  readonly cwd: string
  readonly sessionId: string
  readonly ts: number
}

function stubRow(content: string, cwd: string, sessionId: string, ts: number): StubRow {
  return { content, cwd, sessionId, ts }
}

function narrowSource(rows: readonly StubRow[]): HistorySearchSource {
  return {
    search: async (request: HistorySearchRequest): Promise<HistorySearchPage> => {
      const results: HistorySearchResult[] = rows
        .filter(candidate => request.scope === 'session'
          ? request.sessionId !== undefined && candidate.sessionId === request.sessionId
          : request.scope === 'current'
            ? candidate.cwd === request.cwd
            : true)
        .filter(candidate => request.query === ''
          || candidate.content.toLowerCase().includes(request.query.toLowerCase()))
        .sort((left, right) => right.ts - left.ts || left.content.localeCompare(right.content))
        .slice(0, request.limit)
        .map((candidate, index) => ({
          id: `${candidate.cwd}:${candidate.content}:${String(index)}`,
          content: candidate.content,
          cwd: candidate.cwd,
          ts: candidate.ts,
          sessionId: candidate.sessionId,
          sourceFile: 'stub',
          sourceByteOffset: index,
        }))
      return { results, exhausted: true }
    },
  }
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

  const source = narrowSource(rows)
  const requests: HistorySearchRequest[] = []
  let hold = false
  let release: ((page: HistorySearchPage) => void) | undefined
  const heldSource: HistorySearchSource = {
    search(request: HistorySearchRequest): Promise<HistorySearchPage> {
      requests.push(request)
      if (hold) return new Promise(resolve => { release = resolve })
      return source.search(request)
    },
  }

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
  const received: { source: unknown; cwd: unknown; captureScope: unknown } = { source: undefined, cwd: undefined, captureScope: undefined }
  const copies: string[] = []
  const submits: string[] = []
  let settleCopy: ((copied: boolean) => void) | undefined
  let mountedRenderer: TspRenderer | undefined

  const rendererMount: SurfaceRendererMount = {
    // The production mount projection: three read-only inputs, installed
    // synchronously and exactly once, then the renderer's own members forwarded.
    mount: (binding, statusReader, historySearch) => {
      binds.status += 1
      binds.images += 1
      binds.history += 1
      received.source = historySearch.source
      received.cwd = historySearch.cwd
      received.captureScope = historySearch.captureScope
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
  life.defer(() => { release?.({ results: [], exhausted: true }); settleCopy?.(false) })
  life.defer(dispose)
  const captures = { count: 0 }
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
    historySearchSource: heldSource,
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => home,
    // The SAME bridge bootstrap passes: one atomic capture, no re-derived id.
    captureHistoryScope: () => {
      captures.count += 1
      const scope = scopeAuthority.capture()
      return { sessionId: scope.sessionId, isCurrent: () => scopeAuthority.isCurrent(scope) }
    },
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
    renderer: () => {
      assert.ok(mountedRenderer, 'the TSP renderer committed its mount')
      return mountedRenderer
    },
    received,
    binds,
    captures,
    requests,
    copies,
    submits,
    boundSource: heldSource,
    addRows(added) { rows.push(...added) },
    publishOwner(sessionId) {
      // The synchronous publication seam itself: a NEW owner object under the
      // id. `setCurrentOwner` bumps the generation the older capture pinned,
      // so a same-id reopen (A→B→A) is stale by OWNER identity, not by string.
      ownership.setCurrentOwner({} as never, sessionId)
    },
    holdNextRead() { hold = true },
    releaseHeld(page) { hold = false; release?.(page ?? { results: [], exhausted: false }); release = undefined },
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
    ids: (match) => wireNodes(pane).map(node => node.id).filter(id => match.test(id)),
    type(bytes) { pane.key(bytes) },
    clickRefused(id) { pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id, act: 'click' }) },
    async observeAbsence() {
      // reason: a refused late settlement writes no frame by design, so the
      // only observation of "nothing happened" is this bounded window.
      await waitFixedSlice(ABSENCE_WINDOW_MS)
    },
    dispose,
  }
  await waitUntil('the mount painted its composer editor',
    () => wireNodes(pane).some(node => node.id === 'dock.quiet-composer.composer'))
  return harness
}

test('a sessionless open offers no Session scope, and the first published session retires that card', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a', { sessionless: true })
  {
    h.type(CTRL_R)
    await waitUntil('the sessionless card opened', () => h.cardPainted())
    assert.ok(h.texts().includes('Scope: Directory \u2304'),
      `a sessionless start defaults to Directory: ${JSON.stringify(h.texts().filter(text => text.startsWith('Scope')))}`)
    assert.equal(h.requests.at(-1)?.sessionId, undefined, 'the read carried no session id')
    // The first real session arrives while the card is open: the capture this
    // card pinned is no longer what the surface owns, so the card is retired by
    // the next entry rather than quietly re-scoped under the new owner.
    // Hold the round the sessionless card is running, so the publication lands
    // MID-READ and the retirement's own effect is observable.
    h.holdNextRead()
    h.type('x')
    await waitUntil('the held round started', () => h.requests.at(-1)?.query === 'x')
    h.publishOwner('ses_a')
    h.releaseHeld({ results: [{ id: 'late:0', content: 'a page captured under the sessionless scope',
      cwd: process.env.DSH_HOME ?? '/work/alpha', ts: 1_700_000_000_000, sourceFile: 'late', sourceByteOffset: 0 }], exhausted: true })
    await waitUntil('retired sessionless card disappeared', () => !h.cardPainted())
    assert.equal(h.cardPainted(), false,
      'the card whose captured scope died paints nothing, and its late page never reaches the frame')
    h.type(CTRL_R)
    await waitUntil('a fresh card opened for the owned session', () => h.cardPainted())
    assert.ok(h.texts().includes('Scope: Session \u2304'),
      'the reopened card offers Session because a session now exists')
    assert.equal(h.requests.at(-1)?.sessionId, 'ses_a', 'and the read carries the live session id')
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
  h.releaseHeld({ results: [], exhausted: true })
  await h.observeAbsence()
  assert.equal(h.pane.frameCount(), framesBefore, 'a disposed mount committed no frame')
})

test('a Modal park under the REAL scope authority keeps the same card and its page', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    h.holdNextRead()
    h.type('ter')
    await waitUntil('the held round started', () => h.requests.at(-1)?.query === 'ter')
    let settled = false
    const outcome = h.renderer().interaction.showApprovalPrompt(
      { toolName: 'tool-a', reason: 'composition park', arguments: '{}' }, true)
    void outcome.then(() => { settled = true })
    await waitUntil('the modal parked the card', () => !h.cardPainted())
    h.releaseHeld({ results: [], exhausted: true })
    await h.observeAbsence()
    assert.equal(h.cardPainted(), false, 'a parked card paints no operable rows')
    h.type('y')
    await waitUntil('the approval settled', () => settled)
    await waitUntil('the SAME card returned', () => h.cardPainted())
    assert.equal(h.binds.history, 1, 'and it is still the one installed seat')
    assert.ok(h.texts().some(text => text.startsWith('Results \u00b7')), 'with a settled page painted')
  }
})

// ── A. One owner per fact, all the way down ─────────────────────────────────

test('one mount forwards the real source and one captured scope per open through Session, Directory and All', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  assert.deepEqual(h.binds, { history: 1, status: 1, images: 1 })
  assert.equal(h.received.source, h.boundSource, 'source identity is forwarded unchanged')
  assert.equal(typeof h.received.cwd, 'function')
  assert.equal(typeof h.received.captureScope, 'function')
  assert.equal(h.captures.count, 0)
  h.type(CTRL_R)
  await waitUntil('first real file-backed page', () => h.texts().includes('Results · 3 shown'))
  assert.equal(h.captures.count, 1)
  assert.equal(h.requests.length, 1)
  assert.deepEqual(
    { scope: h.requests[0]?.scope, cwd: h.requests[0]?.cwd, sessionId: h.requests[0]?.sessionId, limit: h.requests[0]?.limit },
    { scope: 'session', cwd: process.env.DSH_HOME, sessionId: 'ses_a', limit: 200 },
  )
  assert.ok(h.texts().some(text => text.includes('alpha one prompt')))
  h.type('prom')
  await waitUntil('typed filter dispatch', () => h.requests.at(-1)?.query === 'prom')
  h.type(TAB)
  await waitUntil('settled Directory page', () => h.requests.at(-1)?.scope === 'current'
    && h.texts().includes('Scope: Directory ⌄') && h.texts().includes('Results · 3 shown') && h.texts().includes('›gamma three prompt'))
  h.type(TAB)
  await waitUntil('settled All page', () => h.requests.at(-1)?.scope === 'all'
    && h.texts().includes('Scope: All ⌄') && h.texts().includes('Results · 3 shown') && h.texts().includes('›gamma three prompt'))
  assert.equal(h.captures.count, 1, 'query and scope changes reused the original capture')
  assert.deepEqual(h.requests.map(request => request.scope), ['session', 'session', 'current', 'all'])
  for (const request of h.requests.slice(1)) {
    assert.equal(request.query, 'prom')
    assert.equal(request.sessionId, 'ses_a')
    assert.equal(request.cwd, process.env.DSH_HOME)
  }
  h.type(ENTER)
  await waitUntil('Restore writes the exact selected draft', () => h.draft().text === 'gamma three prompt' && !h.cardPainted())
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
      'the other cwd file of THIS session is in Session scope')
    assert.ok(!cardTexts().some(text => text.includes('distractor from ses_b')),
      'another session never leaks into Session scope')
    h.type(ENTER)
    await waitUntil('the exact cross-cwd row was restored', () => h.draft().text === 'cross cwd prompt from ses_a')
    assert.equal(h.submits.length, 0, 'Restore is a draft write, never a submit')
    // Reopen and Tab to Directory: only the open-time cwd file is eligible.
    h.type(CTRL_R)
    await waitUntil('the card reopened', () => h.cardPainted())
    h.type(TAB)
    await waitUntil('Directory round settled', () => {
      const texts = cardTexts()
      return texts.includes('Scope: Directory ⌄')
        && texts.some(text => text.startsWith('Results · 3 shown'))
        && !texts.some(text => text.includes('cross cwd prompt from ses_a'))
    })
    assert.ok(!cardTexts().some(text => text.includes('cross cwd prompt from ses_a')),
      'Directory never scans the other cwd file')
    h.type('\u001b')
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
    h.releaseHeld({
      results: [{ id: 'retired.jsonl:0', content: 'page read for the retired owner', cwd: '/w',
        ts: 1_800_000_000_000, sessionId: 'ses_a', sourceFile: 'retired.jsonl', sourceByteOffset: 0 }],
      exhausted: true,
    })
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
    await waitUntil('the rows painted', () => h.texts().some(text => text.startsWith('Results · 3 shown')))
    const selected = h.texts().find(text => text.startsWith('›'))!
    h.type('\u001bc')
    await waitUntil('the copy write started', () => h.copies.length === 1)
    assert.equal(h.copies[0], selected.slice(1),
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
    await waitUntil('the rows painted', () => h.texts().some(text => text.startsWith('Results · 3 shown')))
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

test('a new projection source at the transcript commit retires the card and aborts its read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = await mountChain(life, 'ses_a')
  {
    h.type(CTRL_R)
    await waitUntil('the card opened', () => h.cardPainted())
    h.holdNextRead()
    h.type('ter')
    await waitUntil('the held round started', () => h.requests.at(-1)?.query === 'ter')
    const inFlight = h.requests.at(-1)!
    // The production commit point: a NEW opaque source token is a new
    // presentation subject (session commit / cold rehydrate / viewer switch).
    // The card belongs to the outgoing subject, so it goes with it HERE —
    // synchronously, exactly like the sibling completion and quick-menu seats.
    h.renderer().display.setTranscript([], undefined, undefined, undefined, undefined, { identity: 'new-subject' })
    assert.equal(inFlight.signal?.aborted, true,
      'the commit aborted the outgoing subject\u2019s read instead of leaving it running')
    h.releaseHeld({ results: [{ id: 'late:0', content: 'a page from the outgoing subject',
      cwd: process.env.DSH_HOME ?? '/work/alpha', ts: 1_700_000_000_000, sourceFile: 'late', sourceByteOffset: 0 }], exhausted: true })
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
    const framesBefore = h.pane.frameCount()
    h.renderer().display.beginSessionHydration()
    assert.equal(h.cardPainted(), false, 'the hydration commit carries the frame with no card')
    assert.equal(h.requests.length, requestsBefore, 'the retire inside the seam issued no new read')
    h.releaseHeld({ results: [{ id: 'hydrating.jsonl:0', content: 'page read during hydration', cwd: '/w',
      ts: 1, sourceFile: 'hydrating.jsonl', sourceByteOffset: 0 }], exhausted: true })
    h.type(ENTER)
    await h.observeAbsence()
    assert.equal(h.draft().text, '', 'the retired card restored nothing')
    assert.equal(h.requests.length, requestsBefore, 'and issued no further read')
    h.renderer().display.setTranscript([], undefined, undefined, undefined, undefined, {})
    await waitUntil('the hydration frame painted', () => !h.cardPainted())
    assert.equal(h.cardPainted(), false, 'the outer commit carries the frame with no card')
  }
})
