/**
 * TSP I-B: the ↑/↓ input-history recall on the REAL SDK mount.
 *
 * Every case drives the production `mountTspRenderer` over the shipped
 * `@stencil-hq/tern` SDK and the scripted tty pane: the key the composer sees is
 * the SDK's OWN decoded `Key`, and the assertion reads the reconciled wire node
 * props (`text` plus the UTF-16 `cursor`) of the ONE dock editor. The history
 * the recall shows is committed through the mount's own display seam — the same
 * calls the Session publication and the hydration reseed make in production —
 * so a scope change, a reseed or a settlement is proven on the surface the user
 * reads, never on a renderer-local copy.
 *
 * EVIDENCE LEVEL: SDK mount + wire. STANDS-IN: the scripted pane is not a
 * physical Tern client, and the application above the mount is the renderer's
 * own bound input handlers, not the `SurfaceRuntime` — the real
 * `SubmissionController`, the real `InputHistory` and the real JSONL are
 * `test/app/tern-tsp-history-recall-composition.vitest.ts`. Historical
 * real-client qualification is recorded in PR #527; new client claims require
 * an actual client run.
 *
 * Seat priority proves ONE fact per seat here: while a higher owner holds the
 * keys, no arrow reaches the composer. Each seat's own navigation stays with its
 * own suite (`tern-tsp-work-hub`, `tern-tsp-session-browser`,
 * `tern-tsp-model-picker`, `tern-tsp-preset-picker`,
 * `tern-tsp-model-quick-menu`, `tern-tsp-permission-composer`); the Model,
 * Preset and Quick presenters sit in the same `dispatchKey` ladder slots the
 * Session Browser and the Permission menu occupy below.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-history-recall.vitest
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { connect } from '@stencil-hq/tern'
import type { SessionBrowserReadSnapshot } from '../../src/app/command/session-browser-presentation.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'
import type { TaskBrowserPresentationOpen } from '../../src/app/surface/task-presentation-port.ts'
import { emptyStatusSnapshot, type StatusSnapshot } from '../../src/domain/status/types.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import type { PastedPathReceipt } from '../../src/app/surface/pasted-image-intake.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'

/**
 * The bounded observation window for this file's ABSENCE claims.
 *
 * "The composer did not move" has no event to await, so `docs/guides/testing.md`
 * §5 allows a bounded window instead: every such claim below waits exactly this
 * window and then reads the wire props, while every PRESENCE claim waits an
 * authoritative pane frame (`RecallPane.key`). 200 ms is the window the sibling
 * TSP lanes already use for the same absence contract.
 */
const ABSENCE_WINDOW_MS = 200

/** The SDK's own decoded gestures, sent as raw terminal bytes like a real tty. */
const UP = '\u001b[A'
const DOWN = '\u001b[B'
const ALT_UP = '\u001b[1;3A'
const ESCAPE = '\u001b'
const ENTER = '\r'
const CTRL_C = '\u0003'
const CTRL_D = '\u0004'
const BRACKET_BEGIN = '\u001b[200~'
const BRACKET_END = '\u001b[201~'

interface RecallCalls {
  readonly submits: Array<{ text: string; gesture: string; token: number | undefined }>
  readonly admits: string[]
  readonly remembers: string[]
  readonly receipts: PastedPathReceipt[]
  notes: number
  cancels: number
  exits: number
  steers: number
}

interface RecallPane {
  readonly pane: TspPane
  readonly renderer: TspRenderer
  readonly calls: RecallCalls
  /** The REAL node id of this mount's composer editor. */
  readonly composerId: string
  /** The controlled `ui.editor` props the wire currently carries. */
  editor(): { text: string; cursor: number }
  /** Every editor/input node the surface carries (the one-seat proof). */
  fields(): string[]
  /** The focus ops the surface received, in wire order. */
  focusTargets: () => string[]
  /** Send a key that MUST move the composer and wait for the frame it painted. */
  key(bytes: string): Promise<void>
  /** Send a key that must NOT move the composer, then wait the absence window. */
  quietKey(bytes: string): Promise<void>
  /** Wait the documented window before reading an unchanged-props assertion. */
  observeAbsence(): Promise<void>
  /** The frames the pane recorded — the wire's own progress counter. */
  frameCount(): number
  /** Wait until the pane records another frame after `mark`. */
  awaitFrame(mark: number, label: string): Promise<void>
  /** Commit history rows through the mount's own display seam. */
  seed(entries: readonly string[], owner?: string): void
  /** Replace the committed status snapshot and land its frame. */
  commitStatus(snapshot: StatusSnapshot): Promise<void>
  dispose(): Promise<void>
}

interface MountOptions {
  /** Negotiate `el` + `styles` so the Quiet Composer shell (and its menus) mount. */
  readonly chrome?: boolean
  readonly sessionBrowser?: boolean
  /** The application's pasted-path delivery admission (the mount's own gate). */
  readonly admit?: (text: string) => boolean
  /** The application's plain-history eligibility. */
  readonly remember?: (text: string) => boolean
}

async function mountRecallPane(
  t: TestContext,
  options: MountOptions = {},
): Promise<RecallPane> {
  const pane = installTspPane({
    ...(options.chrome === true ? { composerActions: true } : {}),
    ...(options.sessionBrowser === true ? { sessionBrowser: true } : {}),
  })
  let session: Awaited<ReturnType<typeof connect>> = null
  let rendererOwned: TspRenderer | undefined
  let disposal: Promise<void> | undefined
  const dispose = () => disposal ??= (async () => {
    try {
      if (rendererOwned !== undefined) await rendererOwned.dispose()
      else await session?.close()
    } finally { pane.restore() }
  })()
  t.onTestFinished(dispose)
  session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session, 'the scripted pane connects through the shipped SDK')
  const calls: RecallCalls = {
    submits: [], admits: [], remembers: [], receipts: [],
    notes: 0, cancels: 0, exits: 0, steers: 0,
  }
  const renderer = rendererOwned = mountTspRenderer(session, {
    copyVisual: async () => false,
    requestExit: () => { calls.exits += 1 },
    onFatal: (error) => assert.fail(`the mount routed a fatal: ${String(error)}`),
  })
  renderer.bindInput({
    exit: () => { calls.exits += 1 },
    cancel: () => { calls.cancels += 1 },
    submit: (text, request, scopeToken) => {
      calls.submits.push({ text, gesture: String(request), token: scopeToken })
    },
    steer: () => { calls.steers += 1 },
    pasteMedia: () => {},
    pastedPath: (receipt) => { calls.receipts.push(receipt) },
    admitPastedPathDelivery: (text) => {
      calls.admits.push(text)
      return options.admit === undefined ? true : options.admit(text)
    },
    shouldRememberInput: (text) => {
      calls.remembers.push(text)
      return options.remember === undefined ? true : options.remember(text)
    },
    noteUserInput: () => { calls.notes += 1 },
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker: () => {},
    openModelQuick: () => {},
    openSessionBrowser: () => {},
    sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
    ...(options.chrome === true
      ? {
        permissionOptions: () => ['read-only', 'workspace-write', 'danger-full-access'],
        selectPermission: () => {},
      }
      : {}),
  })
  let status = emptyStatusSnapshot()
  renderer.bindStatusReader({ snapshot: () => status })
  renderer.display.commitDisplaySubject({}, {}, undefined)
  const composerId = options.chrome === true ? 'dock.quiet-composer.composer' : 'dock.composer'
  // The mount's own first frame is the readiness fact — no timed window.
  await waitUntil('the mount painted its composer editor', () => wireNodes(pane).some(node => node.id === composerId))
  return {
    pane,
    renderer,
    calls,
    composerId,
    editor() {
      const node = wireNodes(pane).find(candidate => candidate.id === composerId)
      assert.ok(node, `the ${composerId} editor node is on the wire`)
      return { text: String(node.p.text ?? ''), cursor: Number(node.p.cursor ?? 0) }
    },
    fields() {
      return wireNodes(pane)
        .filter(node => node.k === 'editor' || node.k === 'input')
        .map(node => node.id)
    },
    focusTargets: () => pane.frames()
      .flatMap(frame => frame.ops.filter(op => op[0] === 'focus').map(op => String(op[1]))),
    async key(bytes) {
      const mark = pane.frameCount()
      pane.key(bytes)
      await waitUntil(`the ${JSON.stringify(bytes)} key painted its frame`, () => pane.frameCount() > mark)
    },
    async quietKey(bytes) {
      pane.key(bytes)
      // reason: bounded unchanged-editor observation for a refused key.
      await waitFixedSlice(ABSENCE_WINDOW_MS)
    },
    async observeAbsence() {
      // reason: refused keys and disposed owners owe no frame.
      await waitFixedSlice(ABSENCE_WINDOW_MS)
    },
    frameCount: () => pane.frameCount(),
    async awaitFrame(mark, label) {
      await waitUntil(`${label} painted its frame`, () => pane.frameCount() > mark)
    },
    seed(entries, owner) {
      renderer.display.resetInputHistory(entries, owner)
    },
    async commitStatus(snapshot) {
      const before = pane.frameCount()
      status = snapshot
      renderer.display.commitDisplaySubject({}, {}, undefined)
      await waitUntil('the status committed a frame', () => pane.frameCount() > before)
    },
    dispose,
  }
}

/** Click one `el` node the pane carries (the composer's own control entries). */
function clickNode(pane: TspPane, idFragment: string): void {
  const node = wireNodes(pane).find(candidate => candidate.k === 'el' && candidate.id.includes(idFragment))
  assert.ok(node, `the ${idFragment} control is on the wire`)
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: node.id, act: 'click' })
}

const SESSION_ROWS: SessionBrowserReadSnapshot = {
  listState: 'ready',
  rows: [
    { id: 'session-a', updatedAt: 1_700_000_000_000, createdAt: 1_700_000_000_000, cwd: '/work', live: true, title: 'A' },
    { id: 'session-b', updatedAt: 1_700_000_000_001, createdAt: 1_700_000_000_000, cwd: '/work', live: false, title: 'B' },
  ],
  query: '',
  resumePending: false,
  searchState: 'idle',
  searchResults: [],
  hasMore: false,
  listRevision: 0,
}

const HUB_ITEMS: readonly TaskPanelItem[] = [
  { value: 'agent:child-1', label: 'child agent', status: 'running', group: 'subagents' },
  { value: 'job:j1', label: 'pnpm test', status: 'running', group: 'jobs' },
]

function hubOptions(): TaskBrowserPresentationOpen {
  return {
    header: 'Tasks',
    mode: 'full',
    openedFrom: 'command',
    scope: 'all',
    enableSearch: true,
    expandedIds: [],
    collapsedIds: [],
    maxVisible: 18,
    loading: false,
    groupLabels: true,
    onRefresh: () => {},
    onStop: () => {},
    onViewportExpose: () => {},
    onRetired: () => {},
  }
}
test('↑ walks the mount scope onto the controlled editor and ↓ returns the draft with its exact caret', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['newest entry', 'older entry'])
  h.pane.key('my draft')
  await waitUntil('the composer holds the typed draft', () => h.editor().text === 'my draft')
  const focusedBefore = h.focusTargets().at(-1)

  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'my draft', cursor: 0 },
    'the first ↑ only moved the caret to the recallable boundary')
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'newest entry', cursor: 0 },
    'the second ↑ took index 0 of the newest-first snapshot — the newest row, never the oldest')
  await h.key(UP)
  assert.equal(h.editor().text, 'older entry', 'a repeated ↑ walks older')
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'newest entry', cursor: 12 }, '↓ walks newer and lands that row end')
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'my draft', cursor: 8 },
    'leaving index 0 restores the pre-browse draft and its UTF-16 caret')
  assert.equal(h.calls.submits.length, 0, 'the whole gesture sequence never submitted')
  assert.equal(h.focusTargets().at(-1), focusedBefore, 'the hardware focus stays on the same editor node')
})

test('the Quiet Composer recall paints its ONE editor path and adds no second field', async (t) => {
  const h = await mountRecallPane(t, { chrome: true })
  assert.deepEqual(h.fields(), [h.composerId], 'the shell carries exactly one editor before the recall')
  h.seed(['quiet row'])
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'quiet row', cursor: 0 },
    'the recalled row is the same controlled editor, at its real nested path')
  assert.deepEqual(h.fields(), [h.composerId], 'and no second input node appeared')
})

test('a modal form owns the arrows, the hidden composer keeps its draft, and the recall resumes after it closes', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['newest entry'])
  h.pane.key('hidden draft')
  await waitUntil('the composer holds the draft', () => h.editor().text === 'hidden draft')
  const openMark = h.frameCount()
  const pending = h.renderer.interaction.askQuestions(
    [{ id: 'q1', question: 'Proceed?', options: [{ label: 'yes' }, { label: 'no' }] }],
    undefined,
    undefined,
    false,
  )
  pending.catch(() => {})
  await h.awaitFrame(openMark, 'the modal form')
  const notes = h.calls.notes
  await h.quietKey(UP)
  await h.quietKey(UP)
  await h.quietKey(DOWN)
  assert.deepEqual(h.editor(), { text: 'hidden draft', cursor: 12 },
    'the seat consumed every arrow: the draft, the caret and the focus behind it are untouched')
  assert.equal(h.calls.notes, notes, 'a key the seat owns is not composer user input')
  const closeMark = h.frameCount()
  h.pane.key(ESCAPE)
  await h.awaitFrame(closeMark, 'the closed form')
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'hidden draft', cursor: 0 },
    'the first ↑ after the close is the boundary step — no ghost jump into history')
  await h.key(UP)
  assert.equal(h.editor().text, 'newest entry', 'the recall resumes once the seat lets go')
})

test('the Permission menu cycles its options on ↑/↓ without touching the draft, and Escape leaves only the menu', async (t) => {
  const h = await mountRecallPane(t, { chrome: true })
  const base = emptyStatusSnapshot()
  await h.commitStatus({
    ...base,
    access: { permissionPreset: { id: 'workspace-write', label: 'Workspace Write', matched: true } },
  } as StatusSnapshot)
  await h.key('draft under the menu')
  h.seed(['newest entry'])
  const menuMark = h.frameCount()
  clickNode(h.pane, '.composer-permission-s')
  await h.awaitFrame(menuMark, 'the open Permission menu')
  const before = h.editor()
  await h.quietKey(DOWN)
  await h.quietKey(UP)
  assert.deepEqual(h.editor(), before, 'the open menu took both arrows; the composer text and caret did not move')
  const menuCloseMark = h.frameCount()
  h.pane.key(ESCAPE)
  await h.awaitFrame(menuCloseMark, 'the closed Permission menu')
  assert.equal(h.calls.cancels, 0, 'Escape closed the menu and did not route the cancel intent')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'newest entry', cursor: 0 }, 'the recall works once the menu is closed')
})

test('the Session Browser and the Work Hub consume the arrows before the composer does', async (t) => {
  const h = await mountRecallPane(t, { sessionBrowser: true })
  h.seed(['newest entry'])
  h.pane.key('kept draft')
  await waitUntil('the composer holds the draft', () => h.editor().text === 'kept draft')

  const presentation = h.renderer.sessionBrowserPresentation
  assert.ok(presentation, 'the pane advertises the Browser kinds')
  const browserMark = h.frameCount()
  const browser = presentation.open({
    subject: { currentSessionId: 'session-a', currentCwd: '/work', isCurrent: () => true },
    onQueryChange: () => {},
    onResumeIntent: () => {},
    onClose: () => {},
  })
  browser.setSnapshot(SESSION_ROWS)
  await h.awaitFrame(browserMark, 'the Session Browser rows')
  await h.quietKey(UP)
  await h.quietKey(DOWN)
  assert.deepEqual(h.editor(), { text: 'kept draft', cursor: 10 },
    'the Browser list took the arrows; the composer behind it never moved')
  const browserCloseMark = h.frameCount()
  browser.close()
  await h.awaitFrame(browserCloseMark, 'the closed Session Browser')

  const hubMark = h.frameCount()
  const hub = h.renderer.taskPresentation.openBrowser(HUB_ITEMS, () => 'close', () => {}, hubOptions())
  await h.awaitFrame(hubMark, 'the Work Hub rows')
  await h.quietKey(UP)
  await h.quietKey(DOWN)
  assert.deepEqual(h.editor(), { text: 'kept draft', cursor: 10 }, 'the Work Hub takes the arrows too')
  const hubCloseMark = h.frameCount()
  hub.close()
  await h.awaitFrame(hubCloseMark, 'the closed Work Hub')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'newest entry', cursor: 0 }, 'and the recall resumes for the composer')
})

test('a TSP edit that happens to equal another history row is never overwritten by a reseed', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['abc', 'abcd'])
  await h.key('mine')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'abc', cursor: 0 })
  await h.key('\x1b[F') // End: edit the recalled row itself
  await h.key('d')
  assert.deepEqual(h.editor(), { text: 'abcd', cursor: 4 },
    'the user now owns a real draft that happens to equal an older history row')
  h.seed(['new row'])
  await h.observeAbsence()
  assert.deepEqual(h.editor(), { text: 'abcd', cursor: 4 },
    'the cold seed keeps the REAL edited draft, never restores the stale bookmark')
})

test('a TSP browse bookmark restores a multi-line Unicode draft and exact caret', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['old row'])
  const draft = 'line1\n😀 draft'
  h.renderer.composer.setDraft(draft)
  await h.key(UP) // bookmark at the real end caret, move to the previous line
  await h.key(UP) // move to the first line's start
  await h.key(UP) // enters the browse
  assert.deepEqual(h.editor(), { text: 'old row', cursor: 0 })
  const mark = h.frameCount()
  h.seed(['new row'])
  await h.awaitFrame(mark, 'the multiline reseed restored the draft')
  assert.deepEqual(h.editor(), { text: draft, cursor: 14 },
    'the multi-line draft and its emoji-contiguous caret are exact')
  await h.quietKey(DOWN)
  assert.deepEqual(h.editor(), { text: draft, cursor: 14 }, 'the browse is closed, not left half-active')
})

test('a formal scope begin or reseed retires the open browse so an outgoing draft cannot be walked back in', async (t) => {
  const h = await mountRecallPane(t)
  // Boot: the sessionless launch-cwd pool is a real scope.
  h.seed(['cwd row'])
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'cwd row', cursor: 0 }, 'a deferred start recalls the cwd immediately')

  h.renderer.display.beginInputHistoryScope('session-a')
  h.renderer.display.resetInputHistory(['a row'], 'session-a')
  // The formal seam is a state commit, not a render. The documented absence
  // window bounds the unchanged-row assertion that follows.
  await h.observeAbsence()
  assert.deepEqual(h.editor(), { text: 'cwd row', cursor: 0 }, 'the seam commits state only — it never rewrites the visible text')
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'cwd row', cursor: 7 },
    'the pool browse was retired: ↓ moves the caret, it cannot restore a replaced projection')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'a row', cursor: 0 }, 'A\'s own rows are what the browse walks now')

  // B is published while A's row is on screen: A's browse must not follow.
  h.renderer.composer.setDraft('typed in a')
  await waitUntil('the composer holds the A draft', () => h.editor().text === 'typed in a')
  await h.key(UP)
  await h.key(UP)
  assert.equal(h.editor().text, 'a row', 'the draft is bookmarked inside A')
  h.renderer.display.beginInputHistoryScope('session-b')
  h.renderer.display.resetInputHistory(['b row'], 'session-b')
  // Publication retires A's browse without painting; the next ↓ supplies the
  // authoritative frame in which the unchanged A row is read.
  await h.observeAbsence()
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'a row', cursor: 5 },
    'B\'s publication retired the browse: the A draft cannot come back')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'b row', cursor: 0 }, 'B recalls only B\'s rows')

  // And back to A (A→B→A): A's rows are recallable again, B's browse is gone.
  h.renderer.display.beginInputHistoryScope('session-a')
  h.renderer.display.resetInputHistory(['a row'], 'session-a')
  // A→B→A: the third commit retires B's browse. The next ↓ waits its real
  // frame, so retirement is observed on the authoritative wire.
  await h.observeAbsence()
  await h.key(DOWN)
  assert.equal(h.editor().text, 'b row', 'the B bookmark died with the publication')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'a row', cursor: 0 }, 'A recalls its own rows again after the switch back')
})

test('a real accepted-token settlement and status/Welcome commits never cancel the open browse', async (t) => {
  const h = await mountRecallPane(t)
  h.renderer.display.beginInputHistoryScope('session-x')
  for (const text of ['older', 'newest', 'accepted prompt']) {
    const count = h.calls.submits.length
    await h.key(text)
    h.pane.key(ENTER)
    await waitUntil('accepted occurrence and cleared editor', () => h.calls.submits.length === count + 1 && h.editor().text === '')
  }
  const token = h.calls.submits[2]!.token
  assert.equal(typeof token, 'number')
  await h.key('mine')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'accepted prompt', cursor: 0 })
  h.renderer.display.settleScopeInput({ token, owner: 'session-x', outcome: 'written', text: 'accepted prompt' })
  assert.equal(h.renderer.scopeFactCountForTest(), 1, 'the actual accepted occurrence settled')
  await h.observeAbsence()
  assert.deepEqual(h.editor(), { text: 'accepted prompt', cursor: 0 })
  await h.key(UP)
  assert.equal(h.editor().text, 'newest')
  const repaintMark = h.frameCount()
  h.renderer.display.setWelcomeIdle(true)
  h.renderer.display.commitStatusFacts({ sessionTitle: 'renamed' })
  h.renderer.display.setPendingInputPresentation({ queued: [], tail: [], running: true })
  h.renderer.display.commitDisplaySubject({}, {}, undefined)
  await h.awaitFrame(repaintMark, 'the Welcome/status/pending repaints')
  assert.equal(h.editor().text, 'newest')
  await h.key(UP)
  assert.equal(h.editor().text, 'older')
  await h.key(DOWN)
  await h.key(DOWN)
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'mine', cursor: 4 })
  assert.equal(h.calls.submits.length, 3)
})

test('the hydration window drops arrows like every other edit, and the browse that survived it resumes at the commit', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['newest', 'older'])
  h.pane.key('mine')
  await waitUntil('the composer holds the draft', () => h.editor().text === 'mine')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'newest', cursor: 0 })
  const notes = h.calls.notes

  const hydrationMark = h.frameCount()
  h.renderer.display.beginSessionHydration()
  await h.awaitFrame(hydrationMark, 'the Loading frame')
  await h.quietKey(DOWN)
  await h.quietKey(UP)
  assert.deepEqual(h.editor(), { text: 'newest', cursor: 0 }, 'a fenced arrow writes nothing to the wire')
  assert.equal(h.calls.notes, notes, 'and a fenced arrow is not user input either')

  // The incoming subject commits and lifts the fence. Loading alone never
  // retired the bookmark, so the pre-publication window cannot eat the draft.
  const subjectMark = h.frameCount()
  h.renderer.display.setTranscript(
    [] as never, undefined, { mode: 'latest' } as never, [], undefined, { generation: 'next' }, 'hidden',
  )
  await h.awaitFrame(subjectMark, 'the incoming subject frame')
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'mine', cursor: 4 },
    'the browse the window preserved still returns the draft it replaced')
})

test('a disposed mount takes no late arrow and commits no late recall state', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['newest'])
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'newest', cursor: 0 })
  h.renderer.display.beginInputHistoryScope('late-owner')
  h.renderer.composer.setDraft('late row')
  await waitUntil('the unsettled input is painted', () => h.editor().text === 'late row')
  h.pane.key(ENTER)
  await waitUntil('the real Enter hands over its open-scope occurrence', () => h.calls.submits.length === 1)
  const token = h.calls.submits[0]!.token
  assert.equal(typeof token, 'number')
  assert.equal(h.renderer.scopeFactCountForTest(), 0)
  await h.renderer.dispose()
  const frames = h.pane.frames().length

  await h.quietKey(DOWN)
  await h.quietKey(UP)
  assert.equal(h.pane.frames().length, frames, 'no key after the release paints a frame')

  h.renderer.display.resetInputHistory(['late row'], 'late-owner')
  h.renderer.display.settleScopeInput({ token, owner: 'late-owner', outcome: 'written', text: 'late row' })
  // Disposed seams are explicitly no-ops, with no event to await. The named
  // absence window bounds the "no state, no frame" assertions.
  await h.observeAbsence()
  assert.equal(h.renderer.scopeFactCountForTest(), 0, 'a disposed mount commits no recall state')
  assert.equal(h.pane.frames().length, frames, 'and the late seam commits still painted nothing')
})

test('a draft the application refuses keeps its text, its caret and its live paste lease', async (t) => {
  const path = '/tmp/tern/pastes/fixture.png'
  const h = await mountRecallPane(t, { admit: (text) => !text.includes(path) })
  h.seed(['plain row'])
  h.pane.key(`${BRACKET_BEGIN}${path} ${BRACKET_END}`)
  await waitUntil('the pasted path is ordinary draft text', () => h.editor().text === `${path} `)
  const receipt = h.calls.receipts[0]
  assert.ok(receipt, 'one real bracketed paste forwarded exactly one receipt')

  await h.key(UP)
  await h.quietKey(UP)
  assert.deepEqual(h.editor(), { text: `${path} `, cursor: 0 },
    'the refused recall replaced nothing and cleared nothing')
  assert.equal(h.calls.admits.at(-1), `${path} `, 'the refusal came from the application gate, not a renderer guess')
  assert.equal(receipt.hasLivePath(path), true, 'the read still in flight keeps its own lease')

  h.renderer.composer.setDraft('plain')
  await waitUntil('the plain draft is live', () => h.editor().text === 'plain')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'plain row', cursor: 0 }, 'a plain draft recalls normally')
  await h.key(DOWN)
  assert.deepEqual(h.editor(), { text: 'plain', cursor: 5 },
    'and leaving the browse restores the draft the refusal let through, not the refused path draft')
  await h.key(UP)
  await h.key(UP)
  assert.deepEqual(h.editor(), { text: 'plain row', cursor: 0 }, 'the browse re-enters from the restored draft')
  assert.equal(receipt.replacePastedPath(path, '[image #1 (8×8)]'), false,
    'the late image read can never rewrite bytes inside a recalled history row')
  assert.equal(h.editor().text, 'plain row', 'and the recalled row stayed exactly what the scope carried')
})

test('the arrows never become a submit, a steer or a cancel: the existing gestures keep their owners', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['newest', 'older'])
  await h.key(UP)
  await h.key(UP)
  await h.key(DOWN)
  await h.key(UP)
  assert.equal(h.calls.submits.length, 0, 'no arrow submitted')
  assert.equal(h.calls.steers, 0, 'no arrow steered')
  assert.equal(h.calls.cancels, 0, 'no arrow cancelled')

  h.pane.key(ENTER)
  await waitUntil('the recalled row reached the application submit entry', () => h.calls.submits.length === 1)
  assert.equal(h.calls.submits[0]!.text, 'older', 'Enter submits the row the browse is sitting on and nothing else')
  assert.equal(typeof h.calls.submits[0]!.token, 'number',
    'the accepted Enter still mints its occurrence token in the same mount kernel')
  assert.deepEqual(h.editor(), { text: '', cursor: 0 }, 'the draft cleared exactly as it did before the recall')

  h.pane.key(CTRL_C)
  // Cancel routes a handler, not necessarily a composer frame. The named
  // absence window bounds the handler-count assertion below.
  await h.observeAbsence()
  assert.equal(h.calls.cancels, 1, 'Ctrl+C is still the cancel intent')
  h.pane.key(CTRL_D)
  assert.equal(h.calls.exits, 0, 'the first empty-draft Ctrl+D only arms the same-key exit')
  h.pane.key(CTRL_D)
  await waitUntil('the same-key second Ctrl+D routed the exit', () => h.calls.exits === 1)
})

test('a modified arrow stays whatever the application already made it, never the recall', async (t) => {
  const h = await mountRecallPane(t)
  h.seed(['newest'])
  h.pane.key('draft')
  await waitUntil('the composer holds the draft', () => h.editor().text === 'draft')
  await h.quietKey(ALT_UP)
  assert.deepEqual(h.editor(), { text: 'draft', cursor: 5 }, 'the recall never consumed a modified arrow')
  assert.deepEqual(h.calls.admits, [], 'and no application gate was consulted for it')
})
