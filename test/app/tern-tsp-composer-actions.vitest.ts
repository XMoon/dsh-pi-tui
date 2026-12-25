/**
 * TSP-7 PR-C/PR-G: the composer action row (the ONE combined Model·Effort
 * trigger / Send / Stop).
 *
 * Every case mounts the PRODUCTION `mountTspRenderer` over the scripted pane
 * and asserts on the REAL reconciled wire tree plus the bound business
 * handlers — never on renderer-local state. The row's contracts:
 *
 * - capability gate: no `el`+`styles` ⇒ NO row at all (no fake text button),
 *   the editor/keyboard routes unchanged;
 * - Send shares the EXACT Enter path (one submit, cleared-before-callback);
 *   an empty wire-form draft is refused by the handler (the client does not
 *   enforce `disabled` on an `el` button — measured);
 * - Stop rides the EXISTING cancel intent and exists only while the committed
 *   snapshot says busy;
 * - the combined trigger forwards to the ONE late-bound `/model` quick entry,
 *   and to the registered full entry where the pane cannot present the quick
 *   menu — never a fabricated submission; only on the CURRENT seat
 *   (modal/picker/hydration/unbound/disposed each refuse);
 * - the label width rule: short labels below 72 columns, bounded values at or
 *   above, never a fabricated `default`/`high`.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-composer-actions.vitest
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { connect } from '@stencil-hq/tern'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { emptyStatusSnapshot, type StatusSnapshot, type StatusSnapshotReader } from '../../src/domain/status/types.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitFixedSlice, waitUntil } from '../support/tsp-runner-harness.ts'
import { resolveTspNativeFooterConfig } from '../../src/domain/footer/tsp-native-config.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import type { WebAccessRequest } from '../../src/app/command/web-access-presentation.ts'
import type { AcpAccessRequest } from '../../src/app/command/acp-access-presentation.ts'
import { surfaceFocusOps, surfaceNodes, pickerNode, type WireNode } from '../support/tsp-picker-wire.ts'

/** The live wire nodes of the base surface's dock region. */
function dockNodes(pane: TspPane): WireNode[] {
  const sf = pane.openSurfaces().find(surface => surface.mode === 'inline')?.id
  return sf === undefined ? [] : surfaceNodes(pane, sf).filter(node => node.id.startsWith('dock.'))
}

/** One dock node by an exact trailing key fragment. */
function dockNode(pane: TspPane, key: string): WireNode | undefined {
  return dockNodes(pane).find(node => node.id.endsWith(`.${key}`) || node.id === `dock.${key}`)
}

/** The composer action row's buttons as (key → node), when the row is mounted. */
function composerButtons(pane: TspPane): Map<string, WireNode> {
  const out = new Map<string, WireNode>()
  for (const node of dockNodes(pane)) {
    // Only real buttons: the quick menu's positioning container is an `el` div
    // with a `composer-` key of its own.
    if (node.k !== 'el' || node.p['tag'] !== 'button') continue
    const key = String(node.p['key'] ?? '')
    // The keys carry the presentation-scope epoch (`composer-model-quick-s<N>`);
    // the product name is the prefix up to the epoch suffix.
    if (!key.startsWith('composer-')) continue
    const base = key.replace(/-s\d+(?:r\d+)?$/, '')
    out.set(base, node)
  }
  return out
}

/** The combined trigger's three keyed label parts, read from the LIVE node set
 *  by their explicit keys: an appearance/disappearance of the effort part never
 *  hides a part behind a stale add-time child list. A part the frame does not
 *  paint reads `''`. */
function triggerParts(pane: TspPane): { name: string; effort: string; chevron: string } {
  const nodes = dockNodes(pane)
  const part = (key: string): string => {
    const node = nodes.find(candidate => String(candidate.p['key'] ?? '') === key)
    return node === undefined ? '' : String(node.p['text'] ?? '')
  }
  return { name: part('model-name'), effort: part('model-effort'), chevron: part('model-chevron') }
}

/** The combined trigger's visible text. */
function triggerText(pane: TspPane): string {
  const parts = triggerParts(pane)
  return `${parts.name}${parts.effort}${parts.chevron}`
}

/** The ONE Quiet Composer shell node (`dock.quiet-composer`). */
function composerRow(pane: TspPane): WireNode | undefined {
  return dockNodes(pane).find(node => node.id === 'dock.quiet-composer')
}

/** A busy/idle snapshot with a model configured as asked. */
function snapshotFor(options: {
  readonly busy?: boolean
  readonly model?: { readonly displayName: string; readonly id: string; readonly reasoningEffort?: string }
}): StatusSnapshot {
  const base = emptyStatusSnapshot()
  return {
    ...base,
    composition: options.model === undefined ? {} : { model: options.model },
    activity: { ...base.activity, busy: options.busy === true },
  } as StatusSnapshot
}

/** One mounted renderer with the pane, the bound handlers and the status reader recorded. */
interface Mounted {
  readonly pane: TspPane
  readonly renderer: TspRenderer
  readonly recall: ReturnType<typeof createInputMemoryRecall>
  readonly calls: {
    readonly submits: Array<{ readonly text: string; readonly gesture: string; readonly draftAtDispatch: string }>
    /** TSP I-A: every reach of the History-eligibility policy. */
    readonly eligibilityReads: string[]
    readonly cancels: number
    readonly modelEntries: Array<'models' | 'effort'>
    /** TSP-7 PR-G: every reach of the combined trigger's quick entry. */
    readonly quickEntries: number[]
    readonly permissions: string[]
    readonly semanticQueries: string[]
  }
  /** Replace the committed status snapshot and wait a frame. */
  commitStatus(snapshot: StatusSnapshot): Promise<void>
  dispose(): Promise<void>
}

async function mountComposerActions(t: TestContext, options: {
  readonly kinds?: readonly string[]
  readonly features?: readonly string[]
  readonly cols?: number
  readonly modelPickerKinds?: boolean
  readonly footerLayout?: unknown
  /** The real `/model` UI entry availability (default true for this row
   *  fixture; a Host-owned `/model` supplies false). */
  readonly modelPickerAvailable?: boolean
  /** Bind the Session Search seat so the composer paints its Search session entry. */
  readonly transcriptSearch?: boolean
} = {}): Promise<Mounted> {
  const pane = installTspPane({
    // The composer row needs `el` + `styles`; the model picker needs its own
    // kinds. The base HELLO already advertises `styles`; `el` rides the
    // explicit kinds override with the base vocabulary preserved.
    ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
    ...(options.features === undefined ? {} : { features: options.features }),
    ...(options.modelPickerKinds === true ? { modelPicker: true } : {}),
    ...(options.cols === undefined ? {} : { cols: options.cols }),
  })
  let session: Awaited<ReturnType<typeof connect>> = null
  let acquired: TspRenderer | undefined
  let disposal: Promise<void> | undefined
  const dispose = () => disposal ??= (async () => {
    try {
      if (acquired !== undefined) await acquired.dispose()
      else await session?.close()
    } finally { pane.restore() }
  })()
  t.onTestFinished(dispose)
  session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session)
  const recall = createInputMemoryRecall()
  const renderer = acquired = mountTspRenderer(session, { copyVisual: async () => false,
    requestExit() {},
    onFatal: (e) => assert.fail(String(e)),
    inputRecall: recall,
  })
  const calls = {
    submits: [] as Array<{ text: string; gesture: string; draftAtDispatch: string }>,
    eligibilityReads: [] as string[],
    cancels: 0,
    modelEntries: [] as Array<'models' | 'effort'>,
    quickEntries: [] as number[],
    permissions: [] as string[],
    semanticQueries: [] as string[],
  }
  renderer.bindInput({
    exit() {},
    cancel: () => { calls.cancels += 1 },
    submit: (text, request) => { calls.submits.push({ text, gesture: String(request), draftAtDispatch: renderer.composer.getDraft() }) },
    steer() {},
    pasteMedia: () => {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true,
    shouldRememberInput: text => { calls.eligibilityReads.push(text); return true },
    noteUserInput: () => {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker: entry => { calls.modelEntries.push(entry) },
    openModelQuick: () => { calls.quickEntries.push(calls.quickEntries.length + 1) },
    openSessionBrowser: () => {},
    sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
    modelPickerAvailable: () => options.modelPickerAvailable ?? true,
    permissionOptions: () => ['read-only', 'workspace-write', 'danger-full-access'],
    selectPermission: id => { calls.permissions.push(id) },
  })
  if (options.transcriptSearch === true) {
    const source = { token: 'composer-guard-search' }
    renderer.bindTranscriptSemanticSearch({
      snapshot: (query) => {
        calls.semanticQueries.push(query)
        return {
          source, subjectKind: 'main', subjectId: 'session-guard', revision: 1,
          matches: [], coverage: 'entire-session',
        }
      },
      resolve: () => undefined,
      current: (candidate) => candidate === source,
      revision: (candidate) => (candidate === source ? 1 : undefined),
    })
  }
  let current = snapshotFor({})
  const reader: StatusSnapshotReader = { snapshot: () => current }
  renderer.bindStatusReader(reader)
  if (options.footerLayout !== undefined) {
    renderer.bindNativeFooterConfig(resolveTspNativeFooterConfig({
      doc: { footer: 'custom', footerLayout: options.footerLayout },
      readiness: 'ready',
      userItems: { items: [], invalidCount: 0 },
    }))
  }
  const mounted: Mounted = {
    pane,
    renderer,
    recall,
    calls,
    async commitStatus(snapshot) {
      const before = pane.frameCount()
      current = snapshot
      renderer.display.commitDisplaySubject({}, {}, undefined)
      await waitUntil('the status frame committed', () => pane.frameCount() > before && dockNode(pane, 'composer') !== undefined)
    },
    dispose,
  }
  renderer.display.commitDisplaySubject({}, {}, undefined)
  await waitUntil('initial composer frame', () => dockNode(pane, 'composer') !== undefined)
  return mounted
}

/** Click one wire node the way the client does (its `actions.click` mapping). */
function click(pane: TspPane, node: WireNode): void {
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: node.id, act: 'click' })
}

/* ------------------------------------------------------------- the row itself */

test('footer Model/Reasoning visibility follows the actual native picker business entry, not painted chrome', async (t) => {
  const layout = { schemaVersion: 1, rows: [{ left: [{ id: 'model' }, { id: 'reasoning' }], right: [] }] }
  const textOf = (pane: TspPane): string => dockNodes(pane).filter(node => node.k === 'seg').map(node => String(node.p.text ?? '')).join('|')
  const status = snapshotFor({
    model: { displayName: 'luna-fast', id: 'luna-fast', reasoningEffort: 'high' },
  })

  const noChrome = await mountComposerActions(t, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool'],
    footerLayout: layout,
  })
  await noChrome.commitStatus(status)
  const noChromeText = textOf(noChrome.pane)
  assert.ok(noChromeText.includes('luna') && noChromeText.includes('@high'),
    `without el+styles there is no composer control, so the Footer status stays visible: ${noChromeText}`)

  await noChrome.dispose()
  const withoutPicker = await mountComposerActions(t, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el'],
    footerLayout: layout,
  })
  await withoutPicker.commitStatus(status)
  const visible = textOf(withoutPicker.pane)
  assert.ok(visible.includes('luna') && visible.includes('@high'),
    `without picker kinds the native model/reasoning placeholders fall back to visible: ${visible}`)

  await withoutPicker.dispose()
  const hostOwned = await mountComposerActions(t, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el', 'picker', 'row', 'overlay'],
    footerLayout: layout,
    modelPickerAvailable: false,
  })
  await hostOwned.commitStatus(status)
  const hostOwnedText = textOf(hostOwned.pane)
  assert.ok(hostOwnedText.includes('luna') && hostOwnedText.includes('@high'),
    `a Host-owned /model without a TUI opener falls back to the Footer status: ${hostOwnedText}`)

  await hostOwned.dispose()
  const withPicker = await mountComposerActions(t, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el', 'picker', 'row', 'overlay'],
    footerLayout: layout,
  })
  await withPicker.commitStatus(status)
  const hidden = textOf(withPicker.pane)
  assert.ok(!hidden.includes('luna') && !hidden.includes('@high'),
    `with the real picker entry the default-On model/reasoning placements stay hidden: ${hidden}`)
})

test('without either composer chrome capability, the editor retains its actual keyboard submit route', async (t) => {
  for (const options of [
    { kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool'] },
    { kinds: QUICK_KINDS, features: ['flow'] },
  ]) {
    const m = await mountComposerActions(t, options)
    assert.equal(composerRow(m.pane), undefined)
    assert.equal(composerButtons(m.pane).size, 0)
    assert.ok(dockNode(m.pane, 'composer'))
    m.pane.key('plain editor')
    m.pane.key('\r')
    await waitUntil('plain editor submits', () => m.calls.submits.length === 1)
    assert.equal(m.calls.submits[0]?.text, 'plain editor')
    await m.dispose()
  }
})

/* ----------------------------------------------------------------------- Send */

test('Send refuses an empty draft and shares the actual clear-first Enter and busy queue route', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS })
  const { pane, calls, renderer } = m
  assert.ok(composerRow(pane))
  assert.ok(dockNodes(pane).some(node => node.id === 'dock.quiet-composer.composer'))
  const send = composerButtons(pane).get('composer-send')!
  assert.ok(send)
  assert.equal((send.p.attrs as Record<string, unknown>)['aria-disabled'], 'true')
  assert.equal(composerButtons(pane).has('composer-effort'), false)
  click(pane, send)
  pane.key('hello composer')
  await waitUntil('typed draft and enabled Send', () => renderer.composer.getDraft() === 'hello composer'
    && (composerButtons(pane).get('composer-send')?.p.attrs as Record<string, unknown> | undefined)?.['aria-disabled'] !== 'true')
  assert.equal(calls.submits.length, 0)
  click(pane, composerButtons(pane).get('composer-send')!)
  await waitUntil('click submit', () => calls.submits.length === 1)
  assert.equal(calls.submits[0]?.text, 'hello composer')
  assert.equal(calls.submits[0]?.draftAtDispatch, '')
  assert.equal(calls.submits[0]?.gesture, 'enter')
  assert.deepEqual([...m.recall.snapshot()], ['hello composer'], 'the click submit entered process recall')
  pane.key('second')
  pane.key('\r')
  await waitUntil('keyboard submit', () => calls.submits.length === 2)
  assert.equal(calls.submits[1]?.text, 'second')
  assert.equal(calls.submits[1]?.draftAtDispatch, '')
  assert.deepEqual([...m.recall.snapshot()], ['second', 'hello composer'],
    'the keyboard submit entered process recall newest first')
  await m.commitStatus(snapshotFor({ busy: true, model: { displayName: 'luna-fast', id: 'luna-fast' } }))
  assert.ok(composerButtons(pane).has('composer-stop'))
  pane.key('queued message')
  await waitUntil('busy draft', () => renderer.composer.getDraft() === 'queued message')
  click(pane, composerButtons(pane).get('composer-send')!)
  await waitUntil('busy Send', () => calls.submits.length === 3)
  assert.deepEqual(calls.submits.map(entry => [entry.text, entry.gesture, entry.draftAtDispatch]), [
    ['hello composer', 'enter', ''], ['second', 'enter', ''], ['queued message', 'enter', ''],
  ])
  assert.deepEqual([...m.recall.snapshot()], ['queued message', 'second', 'hello composer'],
    'every submitted input entered process recall in admission order')
  assert.deepEqual(calls.eligibilityReads, ['hello composer', 'second', 'queued message'])
})

test('composer actions: hostile model facts never reach the wire raw (labels AND titles)', async (t) => {
  const m = await mountComposerActions(t, { kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el'] })
  const { pane } = m
  // A model name/effort carrying OSC/escape/control content: every EXTERNAL
  // component of the tooltip passes the same physical-line sanitization as the
  // visible label (the terminal-output contract covers the title too).
  await m.commitStatus(snapshotFor({
    model: {
      displayName: 'evil\u001b]52;c;YXR0YWNr\u0007name\u000bline\u001b[2J',
      id: 'x',
      reasoningEffort: 'high\u0000ctrl\u001b',
    },
  }))
  const buttons = composerButtons(pane)
  const quickTitle = String(buttons.get('composer-model-quick')?.p['title'] ?? '')
  assert.ok(buttons.has('composer-model-quick'), 'the combined trigger carries the tooltip')
  for (const title of [quickTitle, triggerText(pane)]) {
    assert.ok(!title.includes('YXR0YWNr'), 'no OSC payload in the tooltip')
    assert.ok(!title.includes('\u001b'), 'no raw ESC reaches the tooltip')
    assert.ok(!title.includes('\u000b') && !title.includes('\u0000'), 'no control byte reaches the tooltip')
  }
  assert.ok(quickTitle.includes('name'), 'the readable part of the name survives')
  assert.ok(quickTitle.includes('high'), 'the tooltip carries the complete effort fact too')
})

/* ----------------------------------------------------------------------- Stop */

test('Stop cancels the current busy run without editing its draft, and a retired idle button cannot act', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS })
  const { pane, calls, renderer } = m
  assert.equal(composerButtons(pane).has('composer-stop'), false)
  await m.commitStatus(snapshotFor({ busy: true }))
  pane.key('keep this draft')
  await waitUntil('nonempty draft', () => renderer.composer.getDraft() === 'keep this draft')
  const stop = composerButtons(pane).get('composer-stop')!
  assert.ok(stop)
  click(pane, stop)
  await waitUntil('current Stop cancels', () => calls.cancels === 1)
  assert.equal(renderer.composer.getDraft(), 'keep this draft')
  await m.commitStatus(snapshotFor({ busy: false }))
  assert.equal(composerButtons(pane).has('composer-stop'), false)
  click(pane, stop)
  pane.key(' still editable')
  await waitUntil('idle composer received input after the retired Stop',
    () => renderer.composer.getDraft() === 'keep this draft still editable')
  assert.equal(calls.cancels, 1)
})

test('composer actions: a Stop click from the PREVIOUS session cannot cancel the next busy session', async (t) => {
  // The external review's busy→busy crossing: session A paints Stop, the
  // subject switches to an equally busy B, and A's click arrives AFTER B's
  // first frame committed. The row's node keys carry the presentation-scope
  // epoch, so A's node id simply does not exist in B's view — the SDK's own
  // dispatch drops it and no cancel is issued against the wrong subject.
  const m = await mountComposerActions(t, { kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el'] })
  const { pane, calls, renderer } = m
  await m.commitStatus(snapshotFor({ busy: true, model: { displayName: 'session-a', id: 'a' } }))
  const stale = composerButtons(pane).get('composer-stop')
  assert.ok(stale, 'session A painted its Stop')
  // The subject switch: the hydration window retires the row, and the new
  // subject's first frame re-commits an EQUALLY busy status under a NEW scope.
  renderer.display.beginSessionHydration()
  await waitUntil('hydration retired Stop', () => !composerButtons(pane).has('composer-stop'))
  renderer.display.setTranscript([], undefined, undefined, undefined, undefined, { next: true })
  await m.commitStatus(snapshotFor({ busy: true, model: { displayName: 'session-b', id: 'b' } }))
  // B is busy and paints ITS Stop — under a different node id than A's.
  const freshStop = composerButtons(pane).get('composer-stop')
  assert.ok(freshStop, 'session B paints its own Stop')
  assert.notEqual(freshStop!.id, stale!.id,
    'the epoch-scoped keys give the successor session its OWN node identity')
  // A's click arrives now (after B's frame): address A's retired id directly.
  click(pane, stale!)
  pane.key('successor session draft')
  await waitUntil('successor session received the key after the stale click',
    () => renderer.composer.getDraft() === 'successor session draft')
  assert.equal(calls.cancels, 0,
    'a click minted under session A never cancels session B — the id is not in B\'s view')
  // B's OWN Stop still works: the refusal above was A's id, not a dead control.
  click(pane, freshStop!)
  await waitUntil('successor Stop cancels', () => calls.cancels === 1)
  assert.equal(calls.cancels, 1, 'the CURRENT session\'s Stop cancels exactly once')
  assert.equal(renderer.composer.getDraft(), 'successor session draft')
})

test('composer actions: a Stop click from the PREVIOUS run cannot cancel the next run of the SAME session', async (t) => {
  // The external review r3's sequence: turn A busy → idle → turn B busy again,
  // all within ONE subject (the scope epoch does not move). The Stop key
  // carries a busy-lifetime serial, so B's button paints under a NEW node id
  // and A's late click resolves to nothing.
  const m = await mountComposerActions(t, { kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el'] })
  const { pane, calls, renderer } = m
  const MODEL = { displayName: 'same-session', id: 's' }
  await m.commitStatus(snapshotFor({ busy: true, model: MODEL }))
  const turnAStop = composerButtons(pane).get('composer-stop')
  assert.ok(turnAStop, 'turn A painted its Stop')
  // Turn A ends (busy → false): the Stop retires.
  await m.commitStatus(snapshotFor({ busy: false, model: MODEL }))
  assert.equal(composerButtons(pane).has('composer-stop'), false, 'idle paints no Stop')
  // Turn B starts (false → true edge, SAME subject): a NEW busy lifetime.
  await m.commitStatus(snapshotFor({ busy: true, model: MODEL }))
  const turnBStop = composerButtons(pane).get('composer-stop')
  assert.ok(turnBStop, 'turn B paints its Stop')
  assert.notEqual(turnBStop!.id, turnAStop!.id,
    'the busy-lifetime serial gives turn B its OWN node identity within one session')
  // A's late click arrives after B's frame: address A's retired id directly.
  click(pane, turnAStop!)
  pane.key('successor run draft')
  await waitUntil('successor run received the key after the stale click',
    () => renderer.composer.getDraft() === 'successor run draft')
  assert.equal(calls.cancels, 0,
    'a click minted under turn A never cancels turn B — the id is not in the current view')
  // B's OWN Stop still works (non-vacuous control).
  click(pane, turnBStop!)
  await waitUntil('successor run cancels', () => calls.cancels === 1)
  assert.equal(calls.cancels, 1, 'turn B\'s own Stop cancels exactly once')
  assert.equal(renderer.composer.getDraft(), 'successor run draft')
  // A continuous busy commit (no false edge) keeps the SAME identity — the
  // serial tracks RUNS, not status revisions (§4.1's stable-key contract).
  await m.commitStatus(snapshotFor({ busy: true, model: { ...MODEL, displayName: 'updated same session' } }))
  const continuous = composerButtons(pane).get('composer-stop')
  assert.equal(continuous!.id, turnBStop!.id,
    'a same-run status commit does not remount the Stop button')
})

/* ------------------------------------------- the combined Model·Effort trigger */

/** The kinds a pane needs to present the anchored quick menu at all: the
 *  composer chrome (`el`), the native model panel (`picker`/`row`/`overlay`) and
 *  a real native text field (`input`) for its search. */
const QUICK_KINDS = ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el', 'picker', 'row', 'overlay', 'text', 'input']

test('composer actions: the ONE combined trigger forwards to the registered quick entry, never to a submission', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS })
  const { pane, calls } = m
  const trigger = composerButtons(pane).get('composer-model-quick')
  assert.ok(trigger, 'the combined trigger is the only model control on the row')
  pane.key('draft to keep')
  await waitUntil('draft typed', () => m.renderer.composer.getDraft() === 'draft to keep')
  click(pane, trigger!)
  await waitUntil('the quick entry ran', () => calls.quickEntries.length === 1)
  assert.deepEqual(calls.modelEntries, [], 'a quick-capable pane never opens the full panel from the trigger')
  assert.deepEqual(calls.submits, [], 'the trigger never submits the Composer draft')
  assert.equal(m.renderer.composer.getDraft(), 'draft to keep', 'opening the menu never touches the draft')
})

test('composer actions: a pane without the native input kind keeps ONE working entry — the registered full panel', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS.filter(kind => kind !== 'input') })
  const { pane, calls } = m
  const trigger = composerButtons(pane).get('composer-model-quick')
  assert.ok(trigger)
  assert.notEqual((trigger!.p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'], 'true',
    'the business entry exists, so the trigger is not disabled')
  click(pane, trigger!)
  await waitUntil('the full entry ran', () => calls.modelEntries.length === 1)
  assert.deepEqual(calls.modelEntries, ['models'])
  assert.deepEqual(calls.quickEntries, [], 'a pane that cannot present the search field never gets a fake quick menu')
})

test('composer actions: a Host-owned /model stays ONE forwarded entry and paints no fake menu', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS, modelPickerAvailable: false })
  const { pane, calls } = m
  await waitUntil('Host-owned model affordance retired', () => (composerButtons(pane).get('composer-model-quick')?.p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'] === 'true')
  const trigger = composerButtons(pane).get('composer-model-quick')
  assert.ok(trigger)
  assert.equal((trigger!.p['attrs'] as Record<string, unknown> | undefined)?.['aria-disabled'], 'true',
    'no real business entry => the trigger presents itself as not operable')
  click(pane, trigger!)
  await waitUntil('full command entry forwarded', () => calls.modelEntries.length === 1)
  assert.deepEqual(calls.quickEntries, [],
    'a pane with no registered quick entry never starts a quick read')
  // ONE forward through the registered entry — the COMMAND SURFACE owns the
  // refusal (proven end-to-end in tern-tsp-model-picker.vitest.ts); the renderer
  // never opens a menu of its own and never pretends a write happened.
  assert.deepEqual(calls.modelEntries, ['models'])
  assert.equal(dockNodes(pane).some(node => String(node.p['key'] ?? '').startsWith('composer-quick-menu')), false,
    'no quick menu is painted by the renderer')
})

test('composer actions: the combined label follows the width rule and never fabricates a value', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS })
  const { pane } = m
  // No model fact: the short fallback, NO invented effort and no empty slot.
  assert.equal(triggerParts(pane).name, 'Model')
  assert.equal(triggerParts(pane).effort, '')
  // A configured model with an effort: one button, model first, effort muted.
  await m.commitStatus(snapshotFor({
    model: { displayName: 'luna-fast', id: 'luna-fast', reasoningEffort: 'high' },
  }))
  assert.equal(triggerParts(pane).name, 'luna-fast')
  assert.match(triggerParts(pane).effort, /high/u)
  // A model with NO explicit effort: the effort half is absent, never invented.
  await m.commitStatus(snapshotFor({ model: { displayName: 'luna-fast', id: 'luna-fast' } }))
  assert.equal(triggerParts(pane).name, 'luna-fast')
  assert.equal(triggerParts(pane).effort, '')
  // A very long display name is clamped by the shared middle clamp, never wrapped raw.
  await m.commitStatus(snapshotFor({
    model: { displayName: 'an-extremely-long-model-name-that-cannot-fit', id: 'x', reasoningEffort: 'high' },
  }))
  const clamped = triggerText(pane)
  assert.ok(clamped.endsWith('▾'), clamped)
  assert.ok(!clamped.includes('an-extremely-long-model-name-that-cannot-fit'),
    'the value is clamped, never painted whole')
  assert.ok(clamped.includes('high'), 'the effort half survives a clamped model name')
})

test('composer actions: a narrow pane truncates the model first and keeps the effort', async (t) => {
  const m = await mountComposerActions(t, { kinds: QUICK_KINDS, cols: 50 })
  const { pane } = m
  await m.commitStatus(snapshotFor({
    model: { displayName: 'provider/very-long-deepseek-model-variant-with-reasoning', id: 'x', reasoningEffort: 'high' },
  }))
  // Negotiated 50-column capability; resize delivery is not the label authority.
  await waitUntil('narrow pane effort', () => triggerParts(pane).effort === '· H')
  const combined = triggerText(pane)
  assert.ok(combined.includes('…'), `the narrow pane truncates the model: ${combined}`)
  assert.ok(!combined.includes('provider/very-long-deepseek-model-variant-with-reasoning'))
  assert.equal(triggerParts(pane).effort, '· H', 'the effort degrades to the identifiable H')
  assert.equal(triggerParts(pane).chevron, '▾', 'the chevron keeps its own fixed slot')
  const effortLabels: Array<[string, string]> = [
    ['low', '· L'],
    ['medium', '· M'],
    ['max', '· Max'],
    ['off', '· Off'],
  ]
  for (const [value, expected] of effortLabels) {
    await m.commitStatus(snapshotFor({
      model: { displayName: 'luna-fast', id: 'x', reasoningEffort: value },
    }))
    await waitUntil(`the narrow effort ${value} was painted`, () =>
      triggerParts(pane).effort === expected)
  }
  await m.commitStatus(snapshotFor({
    model: { displayName: 'luna-fast', id: 'x', reasoningEffort: 'custom-effort' },
  }))
  await waitUntil('the new unknown effort was painted', () => triggerParts(pane).effort.includes('…') && triggerParts(pane).effort.length <= 8)
  const unknown = triggerParts(pane).effort
  assert.notEqual(unknown, '· H', 'an unknown effort is never relabelled as High')
  assert.ok(unknown.startsWith('· ') && unknown.length <= 8, `the unknown effort stays bounded: ${unknown}`)
})

/* ----------------------------------------------------------- seat admission */

test('an open model picker and hydration fence reject composer clicks and preserve the draft', async (t) => {
  const m = await mountComposerActions(t, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el', 'picker', 'row', 'overlay', 'text'],
    modelPickerKinds: true,
  })
  const { pane, calls, renderer } = m
  // 1) The MODEL PICKER open: the base buttons are behind its layer.
  const picker = renderer.modelPresentation!.open({
    entry: 'models',
    isCurrent: () => true,
    retry() {},
    apply: () => 'superseded',
    runOwned: (label, task, options) => {
      void Promise.resolve().then(task).then(options.onResult, options.onError)
    },
  })
  picker.setDirectory({
    current: undefined,
    directory: {
      default: { provider: 'a', model: 'm' },
      routableProviders: ['a'],
      groups: [{ id: 'a', name: 'A', models: [{ id: 'm', name: 'M' }] }],
      failures: [],
    },
  })
  await waitUntil('model picker committed', () => pickerNode(pane) !== undefined)
  const behind = composerButtons(pane).get('composer-model-quick')
  assert.ok(behind, 'the base row is still in the tree behind the picker layer')
  click(pane, behind!)
  await waitFixedSlice(80) // reason: rejected event owes no frame; bounded absence observation
  assert.equal(calls.modelEntries.length, 0, 'a click behind an open picker never opens a second one')
  // Close the exact live picker rather than opening another one to close it.
  picker.close()
  await waitUntil('model picker retired', () => pickerNode(pane) === undefined)
  click(pane, composerButtons(pane).get('composer-model-quick')!)
  await waitUntil('the re-opened base click forwards', () => calls.modelEntries.length === 1)

  // 2) The HYDRATION window: the buttons are painted but inert, and the
  //    composer's keys are DROPPED (the frozen input fence) — the draft is
  //    preserved exactly as it was, and no submit can leave the window.
  pane.key('preserved draft')
  await waitUntil('draft before hydration', () => renderer.composer.getDraft() === 'preserved draft')
  const draftBefore = renderer.composer.getDraft()
  const beforeHydration = pane.frameCount()
  renderer.display.beginSessionHydration()
  await waitUntil('hydration frame', () => pane.frameCount() > beforeHydration && surfaceNodes(pane, pane.frames().at(-1)!.sf).some(node => String(node.p.text ?? '').includes('Loading')))
  const hydratingButtons = composerButtons(pane)
  const send = hydratingButtons.get('composer-send')
  const modelDuringSwitch = hydratingButtons.get('composer-model-quick')
  pane.key('typed during the window')
  click(pane, send!)
  click(pane, modelDuringSwitch!)
  await waitFixedSlice(80) // reason: rejected event owes no frame; bounded absence observation
  assert.equal(calls.submits.length, 0, 'no submit during the hydration window')
  assert.equal(calls.modelEntries.length, 1,
    'and no picker entry either — the whole row is inert while the subject is being replaced')
  assert.equal(m.renderer.composer.getDraft(), draftBefore,
    'the hydration fence drops the keys and preserves the draft as it was')
})

test('composer actions: a disposed renderer never acts on a late click', async (t) => {
  const m = await mountComposerActions(t, { kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'el'] })
  const { pane, calls } = m
  pane.key('late draft')
  await waitUntil('live draft', () => m.renderer.composer.getDraft() === 'late draft')
  const send = composerButtons(pane).get('composer-send')
  const stopLike = composerButtons(pane).get('composer-model-quick')
  await m.dispose()
  // The disposed surface's wire nodes are gone from the pane; address the
  // remembered ids anyway to prove the handler-side fence.
  click(pane, send!)
  click(pane, stopLike!)
  await waitFixedSlice(80) // reason: rejected event owes no frame; bounded absence observation
  assert.equal(calls.submits.length, 0)
  assert.equal(calls.modelEntries.length, 0)
})

const PICKER_DIAG = { debug() {}, info() {}, warn() {}, error() {}, dispose() {} }

function webPickerRequest(): WebAccessRequest {
  return {
    isCurrent: () => true,
    readStatus: async () => ({ kind: 'status', status: { state: 'enabled' } }),
    act: () => {},
    runOwned: (label, task, options) => runOwned(label, task, { ...options, diag: PICKER_DIAG }),
  }
}

function acpPickerRequest(): AcpAccessRequest {
  return {
    isCurrent: () => true,
    readStatus: async () => ({ kind: 'status', status: { state: 'enabled' } }),
    act: () => {},
    runOwned: (label, task, options) => runOwned(label, task, { ...options, diag: PICKER_DIAG }),
  }
}

function inlineSurfaceId(pane: TspPane): string {
  const sf = pane.openSurfaces().find(surface => surface.mode === 'inline')?.id
  assert.ok(sf !== undefined, 'the base inline surface is open')
  return sf
}

for (const kind of ['web', 'acp'] as const) {
  test(`an open /${kind} picker blocks Send, Stop, Permission and Search session clicks and keeps focus`, async (t) => {
    const m = await mountComposerActions(t, {
      kinds: QUICK_KINDS,
      features: ['flow', 'styles', 'scroll'],
      transcriptSearch: true,
    })
    const { pane, calls, renderer } = m
    const status = {
      ...snapshotFor({ busy: true, model: { displayName: 'luna-fast', id: 'luna-fast' } }),
      access: { permissionPreset: { id: 'workspace-write', label: 'Workspace Write', matched: true } },
    } as StatusSnapshot
    await m.commitStatus(status)
    pane.key('draft to send')
    await waitUntil('the draft reached the composer', () => renderer.composer.getDraft() === 'draft to send')
    await waitUntil('the composer controls are painted', () => {
      const buttons = composerButtons(pane)
      return ['composer-send', 'composer-stop', 'composer-permission', 'composer-search']
        .every(key => buttons.has(key))
    })

    const handle = kind === 'web'
      ? renderer.webPresentation?.open(webPickerRequest())
      : renderer.acpPresentation?.open(acpPickerRequest())
    assert.ok(handle !== undefined, 'the pane exposes the native picker presentation')
    await waitUntil(`the /${kind} picker is ready`,
      () => pickerNode(pane, kind === 'web' ? 'web-' : 'acp-') !== undefined)
    const sf = inlineSurfaceId(pane)
    await waitUntil('opening the picker moved hardware focus into it', () => {
      const last = surfaceFocusOps(pane, sf).at(-1)
      return typeof last === 'string' && last !== 'dock.quiet-composer.composer'
    })
    const pickerFocus = surfaceFocusOps(pane, sf).at(-1)
    const buttons = composerButtons(pane)
    const send = buttons.get('composer-send')
    const stop = buttons.get('composer-stop')
    const permission = buttons.get('composer-permission')
    const search = buttons.get('composer-search')
    assert.ok(send !== undefined && stop !== undefined && permission !== undefined && search !== undefined,
      'the background composer controls stay painted behind the picker')

    click(pane, send)
    await waitFixedSlice(80) // reason: a rejected click owes no frame; bounded absence observation
    assert.equal(calls.submits.length, 0, 'Send cannot submit behind the open picker')
    assert.equal(renderer.composer.getDraft(), 'draft to send', 'the refused Send kept the draft')

    click(pane, stop)
    await waitFixedSlice(80) // reason: a rejected click owes no frame; bounded absence observation
    assert.equal(calls.cancels, 0, 'Stop cannot cancel the running Turn behind the open picker')

    click(pane, permission)
    await waitFixedSlice(80) // reason: a rejected click owes no frame; bounded absence observation
    assert.equal(dockNodes(pane).some(node => String(node.p.key ?? '').includes('composer-permission-option-')), false,
      'Permission cannot open its menu behind the open picker')
    assert.deepEqual(calls.permissions, [], 'no permission write was reached')

    click(pane, search)
    await waitFixedSlice(80) // reason: a rejected click owes no frame; bounded absence observation
    assert.equal(dockNodes(pane).some(node => String(node.id).includes('search-card')), false,
      'Search session cannot open a concurrent semantic-search card behind the picker')
    assert.deepEqual(calls.semanticQueries, [], 'no semantic search snapshot ran')

    const focusBefore = surfaceFocusOps(pane, sf).length
    pane.event({ ev: 'focus', sf, id: 'dock.quiet-composer.composer' })
    await waitUntil('a base focus event re-asserts the picker focus', () =>
      surfaceFocusOps(pane, sf).length > focusBefore)
    assert.equal(surfaceFocusOps(pane, sf).at(-1), pickerFocus,
      'the hardware focus returns to the picker owner, not the background Composer')
  })
}
