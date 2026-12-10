/** Real SDK input dispatch and renderer-side submission / recall ownership.
 * The scripted terminal is the only simulated transport; bound application
 * callbacks record intents, not business settlement or physical client proof.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { connect } from '@stencil-hq/tern'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { waitUntil, settle } from '../support/tsp-runner-harness.ts'

interface Harness {
  renderer: TspRenderer
  pane: TspPane
  input: TspPane['input']
}
function nodes(harness: Harness) { return wireNodes(harness.pane) }
function composerProps(harness: Harness) {
  return nodes(harness).find(node => node.id === 'dock.composer')?.p ?? {}
}
const awaitFact = (predicate: () => boolean, label: string) => waitUntil(label, predicate)
async function awaitTyped(harness: Harness, text: string): Promise<void> {
  await waitUntil('live and painted draft ' + JSON.stringify(text),
    () => harness.renderer.composer.getDraft() === text && composerProps(harness).text === text)
}
async function mountPane(
  t: TestContext,
  onSubmit: (text: string, request: string, scopeToken?: number) => void,
  options: {
    bind?: boolean
    onCancel?: () => void
    onExit?: () => void
    admitPastedPathDelivery?: () => boolean
    shouldRememberInput?: () => boolean
    beginComposerSubmission?: (text: string, request: string) => 'held' | 'legacy' | 'refused'
  } = {},
): Promise<Harness> {
  const life = testLifecycle({ after: t.onTestFinished })
  const pane = installTspPane({
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'editor', 'input', 'text'],
    features: ['flow', 'styles', 'paste'],
  })
  life.defer(() => pane.restore())
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session, 'scripted pane connects through the shipped SDK')
  const renderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit: () => {} })
  life.defer(() => renderer.dispose())
  if (options.bind !== false) renderer.bindInput({
    exit: () => { options.onExit?.() },
    cancel: () => { options.onCancel?.() },
    submit: onSubmit,
    steer: () => {}, pasteMedia: () => {}, pastedPath: () => {},
    admitPastedPathDelivery: () => options.admitPastedPathDelivery?.() ?? true,
    shouldRememberInput: () => options.shouldRememberInput?.() ?? true,
    noteUserInput: () => {}, listContinuedQuestions: () => [], reopenContinuedQuestion: () => false,
    openModelPicker() {}, openModelQuick() {}, openSessionBrowser() {}, sessionBrowserAvailable: () => true,
    openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
    ...(options.beginComposerSubmission === undefined ? {} : { beginComposerSubmission: options.beginComposerSubmission }),
  })
  const harness = { renderer, pane, input: pane.input }
  await awaitTyped(harness, '')
  return harness
}

test('a refusal that merges the draft back becomes live content and is re-submittable', async (t) => {
  // The refusal path the real controller uses for an unsupported builtin or a
  // `!` line: merge the submitted text into the live draft and notify. The
  // renderer must show that merged draft again (no stale pre-callback
  // snapshot winning over it) and the next Enter must re-send the merged text.
  const submissions: string[] = []
  let refuseOnce = true
  const harness = await mountPane(t, (text) => {
    submissions.push(text)
    if (refuseOnce) {
      refuseOnce = false
      // The callback restores into the live composer, not a stale snapshot.
      harness.renderer.composer.setDraft(`${harness.renderer.composer.getDraft()}${text}`)
    }
  })
  harness.input.type('!echo hi')
  await awaitTyped(harness, '!echo hi')
  harness.input.type('\r')
  await awaitFact(() => submissions.length === 1 && composerProps(harness).text === '!echo hi', 'the refusal restored the live draft')
  assert.deepEqual(submissions, ['!echo hi'], 'the refused line reached the submit path once')
  assert.equal(harness.renderer.composer.getDraft(), '!echo hi',
    'the refusal merged the line back into the live composer')
  assert.equal(composerProps(harness).text, '!echo hi',
    'the merged draft is on the wire again (the renderer never re-applied a stale snapshot)')
  harness.input.type('\r')
  await awaitFact(() => submissions.length === 2, 'the second submission')
  assert.equal(harness.renderer.composer.getDraft(), '')
  assert.deepEqual(submissions, ['!echo hi', '!echo hi'],
    'the next Enter re-sends the restored text (a real second submission, not a replay of the first)')
})

// ── The session/hydration input fence (§3.4 row 1) ──────────────────────────

test('a key HELD across a generation bump cannot submit when the bind replays it', async (t) => {
  // The reviewer's exact shape: hold text + Enter, THEN the surface reports a
  // generation bump, THEN the bind replays the queue. The replay must honour
  // the SAME fence as the live path — previously it called the dispatcher
  // directly and the held Enter submitted into the outgoing subject.
  const submissions: string[] = []
  const harness = await mountPane(t, (text) => { submissions.push(text) }, { bind: false })
  harness.input.type('held text\r')
  // reason: held SDK input has no acknowledgement before binding.
  await settle()
  assert.equal(harness.renderer.composer.getDraft(), '', 'the held keys never touched the composer')
  // The surface announces the generation bump BEFORE the bind.
  harness.renderer.display.beginSessionHydration()
  harness.renderer.bindInput({
    exit: () => {}, cancel: () => {},
    submit: (text) => { submissions.push(text) },
    steer: () => {}, pasteMedia: () => {}, pastedPath: () => {}, admitPastedPathDelivery: () => true, shouldRememberInput: () => true, noteUserInput: () => {}, listContinuedQuestions: () => [], reopenContinuedQuestion: () => false, openModelPicker() {}, openModelQuick() {}, openSessionBrowser() {}, sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true
  })
  // reason: a rejected held replay has no completion callback.
  await settle()
  assert.deepEqual(submissions, [], 'the held Enter did NOT cross the hydration fence at the replay')
})

test('hydration blocks edits and submits, retains Loading and cancel, then the new subject recovers', async (t) => {
  // Only the owner's new subject commit lifts the hydration fence. Until then
  // the draft is preserved, input is blocked, and cancellation remains live.
  const submissions: string[] = []
  let cancels = 0
  let exits = 0
  const harness = await mountPane(t, (text) => { submissions.push(text) }, {
  onCancel: () => { cancels += 1 },
  onExit: () => { exits += 1 },
  })
  harness.input.type('draft of the outgoing subject')
  await awaitTyped(harness, 'draft of the outgoing subject')
  assert.equal(harness.renderer.composer.getDraft(), 'draft of the outgoing subject')
  // Until the owner commits a new subject, input stays fenced.
  harness.renderer.display.beginSessionHydration()
  await awaitFact(() => nodes(harness).some(n => n.p.text === 'Loading session…'), 'Loading to paint')
  assert.ok(nodes(harness).some(n => n.p.text === 'Loading session…'),
    'the never-committing hydration keeps the explicit Loading state')
  // The draft is preserved and untouchable: neither edits nor submits cross.
  harness.input.type('X')
  harness.input.type('\r')
  // reason: hydration intentionally consumes these keys without emitting a frame or callback.
  await settle()
  assert.equal(harness.renderer.composer.getDraft(), 'draft of the outgoing subject',
    'the fenced composer kept the outgoing draft verbatim')
  assert.deepEqual(submissions, [], 'no submit crossed the never-lifted fence')
  // The LIFECYCLE intents stay live (the fence must not lock the user in).
  harness.input.type('\u001b')
  // The cancel intent is the completion signal, and the case asserts it:
  // a fixed wait only guessed how long the lifecycle intent took to reach
  // the host.
  await awaitFact(() => cancels === 1, 'the cancel intent to reach the host')
  assert.equal(cancels, 1, 'Escape still reaches the cancel intent (fail-closed, never locked)')
  assert.equal(exits, 0, 'the fence itself never exits the TUI')
  assert.ok(nodes(harness).some(n => n.p.text === 'Loading session…'))
  harness.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { subject: 'new' })
  await awaitFact(() => !nodes(harness).some(n => n.p.text === 'Loading session…'), 'new subject committed')
  harness.input.type(' + recovered')
  await awaitTyped(harness, 'draft of the outgoing subject + recovered')
  harness.input.type('\r')
  await awaitFact(() => submissions.length === 1, 'recovered submission')
  assert.deepEqual(submissions, ['draft of the outgoing subject + recovered'])
})

// ── The genuine A→B draft isolation (§7.3; the B2 external review's F1) ─────

test('a GENUINE session switch clears the old draft — Enter into B never sends A\'s text', async (t) => {
  // The exact state sequence of the external review's P2: session A's
  // unsubmitted draft must not survive into B. The session-lifecycle
  // authority drops the active draft at the COMMITTED cross-owner
  // publication (the session runtime's post-commit sites — see the wiring
  // witness in recent-performance-availability.test.ts for the production
  // call positions); the renderer contract under test here is the seam
  // pair `beginSessionHydration()` + `clearActiveDraft()` followed by B's
  // own commit.
  const submissions: string[] = []
  const harness = await mountPane(t, (text) => { submissions.push(text) })
  harness.input.type('draft from A')
  await awaitTyped(harness, 'draft from A')
  assert.equal(harness.renderer.composer.getDraft(), 'draft from A')
  // The committed-switch seam pair (the runtime calls these back-to-back
  // at the post-publication site).
  harness.renderer.display.beginSessionHydration()
  harness.renderer.display.clearActiveDraft()
  assert.equal(harness.renderer.display.retainsStaleDraftRestore(), false, 'the application must not restore a stale A draft into B')
  // B's own projection commits: the fence lifts.
  harness.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { subject: 'B' })
  assert.equal(harness.renderer.composer.getDraft(), '',
    'the A→B switch cleared A\'s unsubmitted draft (never submittable into B)')
  // A stray Enter right after the lift hands the renderer's EMPTY wire
  // form to the application (its empty-submission no-op); what must NEVER
  // appear is A's text.
  harness.input.type('\r')
  await awaitFact(() => submissions.length === 1, 'the empty handover')
  assert.deepEqual(submissions, [''],
    'the stray Enter handed over the EMPTY draft (the application no-ops it) — never A\'s text')
  // B's own typing works normally.
  harness.input.type('typed in B')
  await awaitTyped(harness, 'typed in B')
  harness.input.type('\r')
  await awaitFact(() => submissions.length === 2, "B's own submission")
  assert.deepEqual(submissions, ['', 'typed in B'],
    'after the empty handover, B\'s own draft submits normally (A\'s text never appears)')
})

test('hydration without an explicit draft clear preserves the draft through first and later subject commits', async (t) => {
  // The round-6 review's discriminator: the generation reset alone is an
  // INVALIDATION signal, not a confirmed A→B. The first-session creation
  // (commit shape C) bumps too, and a pre-publication failure bumps while
  // the OLD owner still stands — in both shapes the draft belongs to the
  // live/still-current subject and MUST survive. The renderer-side
  // contract: only the explicit `clearActiveDraft()` (called solely from
  // the session runtime's committed post-publication sites) ever drops the
  // text; `beginSessionHydration()` alone never does.
  const submissions: string[] = []
  const harness = await mountPane(t, (text) => { submissions.push(text) })
  // Shape C (first session): the user types while the deferred create is
  // in flight; the creation's generation bump + hydration window raise —
  // but there is no OUTGOING session, so no drop may happen.
  harness.input.type('typed while the first session creates')
  await awaitTyped(harness, 'typed while the first session creates')
  harness.renderer.display.beginSessionHydration()
  harness.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { subject: 'first' })
  assert.equal(harness.renderer.composer.getDraft(), 'typed while the first session creates',
    'the first-session creation preserved the draft (no outgoing session ⇒ no drop)')
  // The pre-publication failure shape: a generation bump happened (the
  // invalidation) but the publication failed — the OLD owner stands and
  // its own fold re-commits. The hydration window lifts on the new source
  // token; the draft was never dropped.
  harness.input.type(' + kept')
  await awaitTyped(harness, 'typed while the first session creates + kept')
  harness.renderer.display.beginSessionHydration()
  harness.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { subject: 'still-A' })
  assert.equal(harness.renderer.composer.getDraft(), 'typed while the first session creates + kept',
    'an invalidated-but-unswitched generation preserved the draft (the drop needs the committed publication)')
  harness.input.type(' + editable')
  await awaitTyped(harness, 'typed while the first session creates + kept + editable')
  harness.input.type('\r')
  await awaitFact(() => submissions.length === 1, 'preserved draft submits')
  assert.deepEqual(submissions, ['typed while the first session creates + kept + editable'])
})

test('clearActiveDraft is PURE STATE — no render IO, no throw surface', async (t) => {
  // The external review's publication-atomicity finding: the drop runs
  // inside the synchronous publication block, where a throwing render would
  // turn the clear into a pre-publication failure with the draft already
  // lost. The TSP primitive is therefore PURE STATE: it commits the emptied
  // editor without rendering (the next committed frame carries it), so the
  // seam cannot throw renderer IO. Witnessed on the real pane: the clear
  // emits NO new wire frame, and the editor STATE is emptied — the very
  // next render (the hydration repaint) draws the empty composer.
  const harness = await mountPane(t, () => {})
  harness.input.type('draft to drop')
  await awaitTyped(harness, 'draft to drop')
  assert.equal(harness.renderer.composer.getDraft(), 'draft to drop')
  const framesBefore = harness.pane.frameCount()
  harness.renderer.display.clearActiveDraft()
  // NO render IO happened synchronously (the publication-safe property).
  assert.equal(harness.pane.frameCount(), framesBefore,
    'the clear emitted no frame — pure state, no renderer IO, no throw surface')
  assert.equal(harness.renderer.composer.getDraft(), '',
    'the editor STATE is emptied (the next committed frame draws it)')
  // The next render (B's own commit) carries the empty composer.
  harness.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { subject: 'B' })
  // The completion signal is the CLEARED COMPOSER ON THE WIRE: the output
  // chunk count would also move for an unrelated write, and the renderer's
  // own state says nothing about what was painted. The wire is what the
  // contract is about.
  await awaitFact(() => composerProps(harness).text === '',
    'the cleared composer to reach the wire')
  assert.ok(harness.pane.frameCount() > framesBefore, 'the next frame committed')
  assert.equal(composerProps(harness).text, '',
    'the wire shows the empty composer through B\'s first frame')
  assert.equal(harness.renderer.composer.getDraft(), '', 'the editor stays empty through B\'s first frame')
})

// ── TSP I-A: the recall OCCURRENCE token on the real submit path ────────────
/*
 * These cases run the REAL `mountTspRenderer` over the scripted pane, so what
 * they prove is the renderer half of the I-A contract: the Enter/Send path
 * allocates ONE occurrence token from the mount's own recall kernel, forwards
 * it as the EXISTING submission entry's third argument, and the three history
 * display seams are real kernel commits instead of the old no-ops.
 *
 * Evidence level (deliberate, not a gap to paper over):
 *  - PRODUCTION: the real renderer, its real composer, its real dispatchKey
 *    route and the real `SurfaceDisplaySeam` object.
 *  - TEST STAND-IN: the scripted pane is not a physical Tern client, and the
 *    bound `submit` handler here stands in for `ApplicationEvents.onSubmit`.
 *    These cases therefore prove the RENDERER half only. Everything past that
 *    handler is pinned elsewhere, and no case here may be read as covering it:
 *    the real application binding + the production `InputHistory` writer + the
 *    real JSONL row + the same-mount settlement are one run in
 *    `test/app/tern-tsp-history-recall-composition.vitest.ts`, and the refused `!` line's
 *    business facts (no row, draft restored) are on the real Direct
 *    composition in `test/integration/tern-tsp-direct-admission.vitest.ts`.
 *  - NOT COVERED: the token's effect on the recall SNAPSHOT ORDER is a kernel
 *    fact proven in `test/client/history-recall-scope.vitest.ts`; the controlled editor's actual recall is observed below, not physical-GUI qualification.
 */

/** One recorded submission with the occurrence token it carried. */
interface Sent {
  readonly text: string
  readonly gesture: string
  readonly scopeToken: number | undefined
}

async function recordEnter(harness: Harness, text: string): Promise<void> {
  harness.input.type(text)
  await awaitTyped(harness, text)
  harness.input.type('\r')
}

test('a real TSP Enter allocates one occurrence token and forwards it as the submit third arg', async (t) => {
  const sent: Sent[] = []
  const harness = await mountPane(t, (text, request, scopeToken) => {
    sent.push({ text, gesture: String(request), scopeToken })
  })
  await recordEnter(harness, 'first prompt')
  await awaitFact(() => sent.length === 1, 'the Enter to reach the bound submit')
  assert.equal(sent[0]!.text, 'first prompt')
  assert.equal(typeof sent[0]!.scopeToken, 'number',
    'the sessionless boot pool is an OPEN scope, so an accepted Enter is an occurrence')

  await recordEnter(harness, 'second prompt')
  await awaitFact(() => sent.length === 2, "the second Enter")
  assert.equal(typeof sent[1]!.scopeToken, 'number')
  assert.notEqual(sent[1]!.scopeToken, sent[0]!.scopeToken,
    'two Enters are two distinct occurrences — never attributed by matching the text')
  assert.equal(sent[1]!.gesture, 'enter', 'the gesture rides along unchanged')
})

test('the TSP history display seams are real commits: a reseed closes the scope, a publication reopens it', async (t) => {
  const sent: Sent[] = []
  const harness = await mountPane(t, (text, _request, scopeToken) => {
    sent.push({ text, gesture: String(_request), scopeToken })
  })
  // The owner's hydration reseed COMMITS through the seam and closes its
  // scope: the submission path itself is untouched, so Enter still submits —
  // it just records no new occurrence. This is the witness that
  // `resetInputHistory` is no longer a renderer no-op.
  harness.renderer.display.resetInputHistory(['reseeded row'], 'session-a')
  await recordEnter(harness, 'after the reseed')
  await awaitFact(() => sent.length === 1, 'the post-reseed Enter')
  assert.equal(sent[0]!.text, 'after the reseed',
    'a CLOSED recall scope still takes its ORIGINAL submission path')
  assert.equal(sent[0]!.scopeToken, undefined,
    'a closed scope allocates no occurrence')

  // A formal publication re-opens the scope for the next owner (the SAME two
  // existing application call sites the PiTui adapter uses).
  harness.renderer.display.beginInputHistoryScope('session-b')
  await recordEnter(harness, 'for the new owner')
  await awaitFact(() => sent.length === 2, 'the post-publish Enter')
  assert.equal(typeof sent[1]!.scopeToken, 'number',
    'the published owner has an OPEN scope again')

  // A settlement of the live occurrence is routed into the kernel and leaves
  // the draft, the composer state and the token allocation untouched.
  const before = harness.renderer.composer.getDraft()
  harness.renderer.display.settleScopeInput({
    token: sent[1]!.scopeToken,
    owner: 'session-b',
    outcome: 'written',
    text: 'for the new owner',
  })
  assert.equal(harness.renderer.composer.getDraft(), before,
    'a settlement never writes the draft')
  await recordEnter(harness, 'still open')
  await awaitFact(() => sent.length === 3, 'the Enter after the settlement')
  assert.equal(typeof sent[2]!.scopeToken, 'number',
    'a settlement is not a scope close')
})

test('a TSP input the History policy refuses still submits and records no occurrence', async (t) => {
  // Renderer-local half of N01: whatever the application's ONE
  // `shouldRememberInput` policy answers, the mount records no occurrence and
  // STILL hands the draft to the existing submit entry. The policy's real
  // attachment/paste content is the application owner's (the binding only
  // projects it — see the `SurfaceRuntime` case in
  // `test/app/tern-tsp-history-recall-composition.vitest.ts`); the business admission stays with
  // the submission controller.
  const sent: Sent[] = []
  let reads = 0
  const harness = await mountPane(t, (text, request, scopeToken) => {
    sent.push({ text, gesture: String(request), scopeToken })
  }, {
    shouldRememberInput: () => { reads += 1; return false },
  })
  await recordEnter(harness, '<img staged-1>')
  await awaitFact(() => sent.length === 1, 'the refused-input submission')
  assert.equal(sent[0]!.text, '<img staged-1>', 'the submission still reaches the application')
  assert.equal(sent[0]!.scopeToken, undefined, 'a refused input records NO occurrence')
  assert.equal(reads, 1, 'the eligibility policy is consulted EXACTLY ONCE per gesture')
})

test('a refused TSP paste leaves no occurrence, and a blank handover allocates nothing', async (t) => {
  // N01 (the paste half) + the blank rule: the refusal happens BEFORE the
  // clear, so the draft/caret survive and the recall never saw the input.
  let admit = false
  let remembered = 0
  const sent: Sent[] = []
  const harness = await mountPane(t, (text, _request, scopeToken) => {
    sent.push({ text, gesture: String(_request), scopeToken })
  }, { admitPastedPathDelivery: () => admit, shouldRememberInput: () => { remembered += 1; return true } })
  await recordEnter(harness, '/tmp/shot.png')
  // reason: refused delivery emits no submission callback; observe the unchanged draft and policy sink.
  await settle(200)
  assert.equal(sent.length, 0, 'a paste still attaching submits nothing')
  assert.equal(remembered, 0, 'refusal never reaches recall admission')
  assert.equal(composerProps(harness).text, '/tmp/shot.png')
  assert.equal(harness.renderer.composer.getDraft(), '/tmp/shot.png',
    'the refusal keeps the live draft')

  admit = true
  harness.input.type('\r')
  await awaitFact(() => sent.length === 1, 'the retried submit')
  assert.equal(sent[0]!.text, '/tmp/shot.png')
  assert.equal(remembered, 1)
  assert.equal(typeof sent[0]!.scopeToken, 'number',
    'the retry is a REAL accepted occurrence (the refusal left no trace)')

  // An Enter on the now-empty composer hands over a blank draft: the kernel
  // rejects it, so no occurrence is allocated for a non-submission.
  harness.input.type('\r')
  await awaitFact(() => sent.length === 2, 'the blank handover')
  assert.equal(sent[1]!.text, '')
  assert.equal(sent[1]!.scopeToken, undefined, 'a blank handover allocates no occurrence')
})

test('a TSP `!` line reaches the application submit path but records no occurrence', async (t) => {
  // The recall-local half of N02 ONLY: a `!` line allocates no occurrence and
  // still reaches the existing submit entry. The refused shell's BUSINESS facts
  // (no JSONL row, draft restored, no Session) are qualified on the real Direct
  // composition by `test/integration/tern-tsp-direct-admission.vitest.ts`, not
  // here — this handler is a recorder, not the submission controller.
  const sent: Sent[] = []
  const harness = await mountPane(t, (text, _request, scopeToken) => {
    sent.push({ text, gesture: String(_request), scopeToken })
  })
  await recordEnter(harness, '!echo hi')
  await awaitFact(() => sent.length === 1, 'the shell line to reach the application')
  assert.deepEqual(sent[0]!.text, '!echo hi',
    'the shell line still takes the ORIGINAL submit path (the controller owns the refusal)')
  assert.equal(sent[0]!.scopeToken, undefined,
    'a line this renderer cannot run is not an accepted recall occurrence')
})

test('a Welcome or hydration display commit never closes the open TSP recall scope', async (t) => {
  // N04: the recall scope may ONLY be opened by the publication seam and
  // closed by that owner's reseed seam. Every OTHER display commit the
  // lifecycle makes must leave the open scope open, so a later Enter still
  // allocates its occurrence.
  const sent: Sent[] = []
  const harness = await mountPane(t, (text, _request, scopeToken) => {
    sent.push({ text, gesture: String(_request), scopeToken })
  })
  harness.renderer.display.beginInputHistoryScope('session-a')
  harness.renderer.display.setWelcomeIdle(true)
  harness.renderer.display.beginSessionHydration()
  harness.renderer.display.clearActiveDraft()
  harness.renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { subject: 'a' })
  harness.input.type('after the lifecycle commits')
  await awaitTyped(harness, 'after the lifecycle commits')
  harness.input.type('\r')
  await awaitFact(() => sent.length === 1, 'the Enter after the lifecycle commits')
  assert.equal(typeof sent[0]!.scopeToken, 'number',
    'no lifecycle commit other than the owner\'s reseed closed the scope')
})

// ── PR2: the held submission (composer-freezing admission) ──────────────────
// The application opens the attempt through the composer port and the renderer
// freezes the document: Enter/Send/paste/typing never mutate or re-submit it,
// the SDK editor is painted `readonly`, and only the `'accepted'` settlement
// clears the draft.

test('held submission freezes the draft, refusal unlocks it, and only acceptance enters recall', async (t) => {
  const submissions: string[] = []
  let admissions = 0
  const harness = await mountPane(t, text => { submissions.push(text) }, {
    beginComposerSubmission: () => {
      admissions += 1
      harness.renderer.composer.holdSubmission?.('attempt-' + admissions)
      return 'held'
    },
  })
  await recordEnter(harness, 'held text')
  await awaitFact(() => admissions === 1 && composerProps(harness).readonly === true, 'first hold is painted')
  assert.equal(harness.renderer.composer.getDraft(), 'held text')
  assert.deepEqual(submissions, [])
  harness.input.type('more\r')
  // reason: consumed keys in a held seat have no callback or frame; observe both sinks before settling.
  await settle(120)
  assert.equal(harness.renderer.composer.getDraft(), 'held text')
  assert.equal(admissions, 1)
  assert.equal(submissions.length, 0)
  harness.renderer.composer.settleSubmission?.('attempt-1', 'not-accepted')
  await awaitFact(() => composerProps(harness).readonly !== true, 'refusal unlocks the editor')
  harness.input.type('!')
  await awaitTyped(harness, 'held text!')
  harness.input.type('\r')
  await awaitFact(() => admissions === 2 && composerProps(harness).readonly === true, 'second hold is painted')
  harness.renderer.composer.settleSubmission?.('attempt-2', 'accepted')
  await awaitTyped(harness, '')
  assert.notEqual(composerProps(harness).readonly, true, 'the hold is no longer painted')
  assert.equal(submissions.length, 0, 'settlement never re-dispatches the prompt')
  harness.input.type('\u001b[A')
  await awaitTyped(harness, 'held text!')
  harness.input.type('\u001b[A')
  // reason: beyond the oldest accepted row Up has no frame; the refused draft must never reappear.
  await settle(120)
  assert.equal(harness.renderer.composer.getDraft(), 'held text!')
  harness.input.type('\u001b[B')
  await awaitTyped(harness, '')
})
