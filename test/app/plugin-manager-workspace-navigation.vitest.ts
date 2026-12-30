/**
 * Fullscreen Plugin Manager navigation/lifecycle suite (S4-D1 D1-A05/A06/A09/
 * A13): the root lease, the same page/controller across hide-reopen, the
 * removal confirmation default, the resize fence and one-shot external
 * disposal.
 * @module @xmoon76/dsh-pi-tui/plugin-manager-workspace-navigation.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { visibleWidth, type Component } from '@xmoon76/pi-tui'
import { PluginManagerController } from '../../src/app/plugin-manager/controller.ts'
import { PluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type {
  PluginBundleFact,
  PluginChangeFact,
  PluginUpdateResultFact,
  PluginVersionListFact,
} from '../../src/runtime/plugin-manager-port.ts'
import { SELF_BUNDLE } from '../../src/app/plugin-manager/classify.ts'
import { EXPERIMENTAL_NAMES, bundle, openWorkspace, plain, row, type WorkspaceHarness } from '../support/plugin-workspace-harness.ts'

const started = new Set<WorkspaceHarness>()
afterEach(() => {
  for (const harness of [...started]) {
    started.delete(harness)
    try { harness.app.dispose() } catch {}
  }
})

async function open(options: Parameters<typeof openWorkspace>[0] = {}): Promise<WorkspaceHarness> {
  const harness = await openWorkspace(options)
  started.add(harness)
  return harness
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

/** Move the list cursor down to the named card (the card's full value is the
 * stable identity; the test reads it from the controller). */
async function selectCard(harness: WorkspaceHarness, value: string): Promise<void> {
  for (let step = 0; step < 30; step += 1) {
    if (harness.panel.selectedCardValue() === value) return
    harness.vt.sendInput('\x1b[B')
    await harness.waitForFrame()
  }
  assert.fail(`card ${value} was not selectable`)
}

test('Esc hides a running install without cancelling it and `i` reopens the SAME request', async () => {
  const gate = deferred<PluginChangeFact>()
  const harness = await open({
    columns: 120,
    rows: 40,
    installImpl: () => gate.promise,
    cancelImpl: async () => ({ status: 'too-late' }),
  })
  // Last card = Claude Code (official missing); detail -> Install….
  harness.vt.sendInput('\x1b[F')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  // A Detail action that the first frame could not paint is revealed first and
  // admitted on the NEXT frame; the loop keeps pressing only while we are
  // still on the Details page.
  for (let attempt = 0; attempt < 3 && harness.panel.currentView() === 'details'; attempt += 1) {
    harness.vt.sendInput('\r')
    // Fixed wait with a stated window: the reveal is admitted on the NEXT frame,
    // so each bounded attempt needs one settle before the view is re-read.
    await harness.waitForFrame()
  }
  assert.equal(harness.panel.currentView(), 'install', 'the explicit Install action opened the editor')
  assert.match(harness.view(), /offered version 0.2.1-rc.2/)
  harness.vt.sendInput('\r') // explicit install confirm
  await harness.waitForFrame()
  assert.equal(harness.installCalls.length, 1)
  const requestId = harness.installCalls[0]!.requestId

  // A too-late Stop does not fabricate cancellation.
  harness.vt.sendInput('s')
  await harness.waitForFrame()
  assert.equal(harness.controller.installView()?.phase, 'applying')
  assert.doesNotMatch(harness.view(), /cancelled/i)

  // Esc hides the running view; the Host operation stays owned by the SAME id.
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list')
  assert.match(plain([harness.viewport().at(-1)!]), /Back \[Esc\]/,
    'hiding the running install returns to the embedded List, whose Esc yields to Categories')

  harness.vt.sendInput('i')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'install')
  assert.equal(harness.controller.installView()?.requestId, requestId)
  assert.equal(harness.installCalls.length, 1, 'reopening never dispatches a second install')
  gate.resolve({ changed: true, application: 'restart-required', stage: 'install', target: 'x', version: '1.0.0', restartReason: 'no-hmr' })
  await harness.waitForFrame()
  assert.match(harness.view(), /Restart required/)
  assert.match(harness.view(), /installed version 1.0.0/)
})

test('the removal confirmation defaults to Cancel and an explicit Remove is required', async () => {
  const harness = await open({ columns: 140, rows: 40 })
  const vendor = '@vendor/foo'
  await selectCard(harness, `bundle:${vendor}`)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  // Action list: Enable…, Remove…, Back. Move to Remove and open the confirm.
  harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.match(harness.view(), /Plugins · Confirm/u, 'the shared pane header names the full-width Confirm page')
  assert.match(harness.view(), new RegExp(`Remove ${vendor.replace('/', '\\/')}\\?`))
  // The default focus is Cancel: Enter never removes.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.removeBundle, [], 'the default cancel action never mutates')
  assert.match(harness.view(), /\[Details\]/)
  // Re-open and explicitly move to Remove.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A') // Cancel -> Remove
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.removeBundle, [vendor])
})

test('copying a failed install preserves duplicate output lines', async () => {
  const harness = await open({
    columns: 120,
    rows: 40,
    installImpl: async () => ({
      changed: true,
      application: 'failed',
      stage: 'install',
      target: 'pkg',
      error: { code: 'operation-error' },
      packageResult: { exitCode: 1, output: 'same line\nsame line\nsame\tline\n\u001b]52;c;YXR0YWNr\u0007\r\n', truncated: false },
    }),
  })
  harness.vt.sendInput('i')
  await harness.waitForFrame()
  for (const character of 'pkg') harness.vt.sendInput(character)
  await harness.waitForFrame()
  harness.vt.sendInput('\r') // inspect
  await harness.waitForFrame()
  harness.vt.sendInput('\r') // install
  await harness.waitForFrame()
  assert.equal(harness.controller.installView()?.phase, 'failed')
  harness.vt.sendInput('c')
  await harness.waitForFrame()
  assert.equal(harness.copied.length, 1)
  assert.equal(harness.copied[0]!.split('\n').filter(line => line === 'same line').length, 2,
    'the exact raw diagnostic output is copied without global line de-duplication')
  assert.ok(harness.copied[0]!.includes('same\tline'), 'TAB survives byte-exact copy')
  assert.ok(harness.copied[0]!.includes('\u001b]52;c;YXR0YWNr\u0007'), 'the raw OSC sequence survives byte-exact copy')
  assert.ok(harness.copied[0]!.includes('\r'), 'the raw CR survives byte-exact copy')
  assert.ok(!harness.view().includes('YXR0YWNr'), 'the display projection still strips the payload')
})

test('a running install copies its retained log byte-exact while the display stays projected', async () => {
  const gate = deferred<PluginChangeFact>()
  const harness = await open({ columns: 120, rows: 40, installImpl: () => gate.promise })
  harness.vt.sendInput('i')
  await harness.waitForFrame()
  for (const character of 'pkg') harness.vt.sendInput(character)
  await harness.waitForFrame()
  harness.vt.sendInput('\r') // inspect
  await harness.waitForFrame()
  harness.vt.sendInput('\r') // install -> starting (held)
  await harness.waitForFrame()
  const requestId = harness.installCalls[0]!.requestId
  harness.emit({ kind: 'phase', phase: { requestId, phase: 'installing' } })
  harness.emit({
    kind: 'log',
    log: {
      requestId,
      jobId: 'j',
      stream: 'stderr',
      text: 'raw\tline\nline2\nline3\r\n\u001b]52;c;YXR0YWNr\u0007',
    },
  })
  await harness.waitForFrame()
  const retained = harness.controller.installView()!.log
  assert.ok(retained.length > 0)
  harness.vt.sendInput('c')
  await harness.waitForFrame()
  assert.equal(harness.copied.length, 1)
  assert.ok(harness.copied[0]!.endsWith(retained.join('\n')),
    'the clipboard payload ends with the exact retained log, without a display projection')
  assert.ok(harness.copied[0]!.includes('! raw\tline'), 'stderr prefix and TAB are preserved byte-exact')
  assert.ok(harness.copied[0]!.includes('\u001b]52;c;YXR0YWNr\u0007'), 'the raw OSC sequence is preserved')
  assert.ok(!harness.view().includes('YXR0YWNr'), 'the display projection still strips the payload')
  gate.resolve({ changed: true, application: 'applied', stage: 'install', target: 'pkg' })
  await harness.waitForFrame()
})

test('the embedded page always names its real Esc destination', async () => {
  const harness = await open({ columns: 120, rows: 30 })
  assert.match(plain([harness.viewport().at(-1)!]), /Back \[Esc\]/,
    'the List root yields to Categories, it never closes the Settings lease')
  harness.vt.sendInput('i')
  await harness.waitForFrame()
  assert.match(plain([harness.viewport().at(-1)!]), /Back \[Esc\]/,
    'the install editor returns to the LIST, so it must not claim Esc close')
  harness.vt.sendInput('\t') // spec -> registry focus
  await harness.waitForFrame()
  const editor = plain(harness.viewport())
  assert.match(editor, /Reg\s+> /, 'registry focus uses the existing > selection device')
  assert.doesNotMatch(editor, /‹/, 'no third focus glyph is introduced')
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list')
  assert.equal(harness.snapshotCalls(), 1, 'hiding the install view never re-reads the inventory')
  // The List root yields to the rail, whose ONE bar names the real close.
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.match(plain([harness.viewport().at(-1)!]), /Close \[Esc\]/,
    'the rail owns the physical last row after the yield')
  assert.equal(harness.panel.focused, false, 'the rail owns the input focus')
})

test('80x10 keeps the removal consequence and both choices reachable', async () => {
  const harness = await open({ columns: 80, rows: 10 })
  await selectCard(harness, 'bundle:@vendor/foo')
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[B') // Enable… -> Remove…
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const view = harness.view()
  assert.match(view, /Remove @vendor\/foo\?/, 'the exact package is visible')
  assert.match(view, /unloads the bundle/, 'the dependency consequence is visible')
  assert.match(view, /Cancel/)
  assert.match(view, /Remove/)
  assert.match(plain([harness.viewport().at(-1)!]), /Cancel \[Esc\]/)
})

test('80x10 reveals then admits the official Install action and keeps its intent visible', async () => {
  const harness = await open({ columns: 80, rows: 10 })
  harness.vt.sendInput('\x1b[F')
  await harness.waitForFrame()
  harness.vt.sendInput('\r') // Details
  await harness.waitForFrame()
  harness.vt.sendInput('\r') // first Enter reveals the offscreen action
  await harness.waitForFrame()
  assert.match(harness.view(), /Actions/)
  assert.match(harness.view(), /Install…/)
  harness.vt.sendInput('\r') // now the painted action is admitted
  await harness.waitForFrame()
  assert.match(harness.view(), /offered version 0\.2\.1-rc\.2/)
  assert.match(harness.view(), /Activates the bundle/)
  assert.match(harness.view(), /Install/)
  assert.match(plain([harness.viewport().at(-1)!]), /Edit \[Esc\]/)
})

test('a resize mid-install keeps the same request and a truthful last-row bar', async () => {
  const gate = deferred<PluginChangeFact>()
  const harness = await open({ columns: 140, rows: 40, installImpl: () => gate.promise })
  harness.vt.sendInput('\x1b[F')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.installCalls.length, 1)
  const requestId = harness.installCalls[0]!.requestId
  harness.vt.resize(80, 24)
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'install')
  assert.equal(harness.controller.installView()?.requestId, requestId)
  assert.match(plain([harness.viewport().at(-1)!]), /Hide \[Esc\]/)
  for (const line of harness.viewport()) {
    assert.ok(plain([line]).length <= 80)
  }
  gate.resolve({ changed: true, application: 'applied', stage: 'install', target: 'x' })
  await harness.waitForFrame()
})

test('an external page disposal notifies exactly once', async () => {
  const controller = new PluginManagerController({
    snapshot: async () => ({
      bundles: [],
      plugins: [],
      registries: { registry: null, fallbackRegistries: [], resolved: null },
      exemptions: [],
      exemptionWarnings: [],
    }),
    readInventory: async () => ({ bundles: [], plugins: [] }),
    readPluginRows: async () => [],
    inspect: async () => ({ status: 'refused', problem: 'unknown', reason: 'x' }),
    setBundleEnabled: async () => ({ changed: false, application: 'applied', stage: 'enable', target: '' }),
    setPluginEnabled: async () => ({ changed: false, application: 'applied', stage: 'enable', target: '' }),
    removeBundle: async () => ({ changed: false, application: 'applied', stage: 'remove', target: '' }),
    startInstall: async () => ({ changed: false, application: 'applied', stage: 'install', target: '' }),
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: () => () => {},
    listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'the fixture has no updatable bundle', attempts: [] }),
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  })
  let disposals = 0
  const panel = new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }, { onDispose: () => { disposals += 1 } })
  panel.dispose()
  panel.dispose()
  assert.equal(disposals, 1, 'an external teardown releases its owner exactly once')
})

// ── B03 Auto Review safety confirmation (D2-2) ─────────────────────────────

const AUTO_REVIEW = '@deepseek-ai/dsh-experimental-auto-review'
const AUTO_WARNING = 'Disabling Auto Review can change existing Auto sessions to Full access. Auto Review is not a sandbox. Continue?'

/** The real catalog shape with B03 enabled and one addressable live row. */
function autoReviewCatalog(): NonNullable<Parameters<typeof open>[0]> {
  const missing = (name: string) => bundle({
    name,
    official: true,
    availability: 'missing',
    installed: false,
    optional: true,
    removable: false,
    source: undefined,
    installTarget: { spec: `${name}@0.2.1-rc.2`, version: '0.2.1-rc.2' },
  })
  return {
    columns: 140,
    rows: 40,
    bundles: [
      bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui', enabled: true, rows: [{ rowId: 'tui-app', moduleName: SELF_BUNDLE, entryId: 'e-tui' }] }),
      bundle({ name: '@deepseek-ai/dsh-base', availability: 'installation', source: undefined }),
      bundle({
        name: AUTO_REVIEW,
        official: true,
        availability: 'installation',
        installed: false,
        optional: true,
        removable: false,
        enabled: true,
        source: undefined,
        rows: [{ rowId: 'auto-review', moduleName: AUTO_REVIEW, entryId: 'e-auto', title: 'Auto Review' }],
      }),
      ...EXPERIMENTAL_NAMES.filter(name => name !== AUTO_REVIEW).map(name => missing(name)),
    ],
    plugins: [
      row({ entryId: 'e-tui', moduleName: SELF_BUNDLE, patchId: 'tui-app' }),
      row({ entryId: 'e-auto', moduleName: AUTO_REVIEW, patchId: 'auto-review', enabled: true, fiberPhase: 'active' }),
    ],
  }
}

const compact = (view: string): string => view.replace(/\s+/gu, ' ')

test('disable opens the shared risk confirmation and writes only after the explicit choice', async () => {
  const harness = await open(autoReviewCatalog())
  await selectCard(harness, `bundle:${AUTO_REVIEW}`)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  // The first Detail action is Disable….
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'confirm')
  assert.match(compact(harness.view()), new RegExp(AUTO_WARNING.replace(/[.]/gu, '\\.')))
  assert.deepEqual(harness.setBundle, [], 'opening the confirmation never mutates the Host')

  // Default focus is Cancel: Enter abandons without a write.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  assert.deepEqual(harness.setBundle, [])

  // Re-open and explicitly choose the dangerous action: exactly one official
  // OFF write is dispatched (never a toggle inversion).
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A') // Cancel -> Disable Auto Review
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [{ name: AUTO_REVIEW, enabled: false }])
})

test('row disable cannot bypass the confirmation and writes the exact entry id', async () => {
  const harness = await open(autoReviewCatalog())
  await selectCard(harness, `bundle:${AUTO_REVIEW}`)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  // Actions: Disable… (0), Disable row e-auto (1), Back (2).
  harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'confirm')
  assert.match(compact(harness.view()), /Disable e-auto in Auto Review\?/)
  assert.match(compact(harness.view()), new RegExp(AUTO_WARNING.replace(/[.]/gu, '\\.')))
  assert.deepEqual(harness.setPlugin, [], 'a row toggle opens the confirmation instead of writing')

  harness.vt.sendInput('\x1b[A') // Cancel -> Disable Auto Review
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.setPlugin, [{ entryId: 'e-auto', enabled: false }])
})

test('stale confirmation never writes after the authoritative inventory changed', async () => {
  const harness = await open(autoReviewCatalog())
  await selectCard(harness, `bundle:${AUTO_REVIEW}`)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'confirm')
  // A reread invalidates the epoch the confirmation was opened against.
  harness.controller.refresh()
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [], 'a stale confirmation dispatches no Host write')
  assert.match(harness.view(), /Auto Review changed since the confirmation opened/)
})

test('remove uses the same confirmation view with the same risk warning', async () => {
  const catalog = autoReviewCatalog()
  const harness = await open({
    ...catalog,
    bundles: (catalog.bundles as readonly PluginBundleFact[]).map(entry =>
      entry.name === AUTO_REVIEW
        ? { ...entry, availability: 'profile', installed: true, removable: true, enabled: true, source: 'file:/tmp/auto-review' }
        : entry),
  })
  await selectCard(harness, `bundle:${AUTO_REVIEW}`)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  // Actions: Disable… (0), Remove… (1), Disable row (2), Back.
  harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'confirm')
  assert.match(compact(harness.view()), new RegExp(AUTO_WARNING.replace(/[.]/gu, '\\.')))
  assert.deepEqual(harness.removeBundle, [], 'the default Cancel removes nothing')
})

// ── B03 risk-visibility gating (external review P1) ────────────────────────

const rowOf = (harness: WorkspaceHarness, text: string): number =>
  harness.viewport().findIndex(line => plain([line]).includes(text))
const press = (harness: WorkspaceHarness, row: number, col: number): void => {
  harness.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}
const release = (harness: WorkspaceHarness, row: number, col: number): void => {
  harness.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}

async function openAutoConfirm(harness: WorkspaceHarness): Promise<void> {
  await selectCard(harness, `bundle:${AUTO_REVIEW}`)
  if (harness.panel.currentView() === 'list') {
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  if (harness.panel.currentView() === 'details') {
    // The earlier Cancel can leave the Details cursor anywhere; the first
    // action is always the bundle-level Disable….
    harness.vt.sendInput('\x1b[A')
    harness.vt.sendInput('\x1b[A')
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  assert.equal(harness.panel.currentView(), 'confirm')
}

test('danger primary is withheld on 80×5 and 44×8 until its consequence is fully visible', async () => {
  for (const [columns, rows] of [[80, 5], [44, 8]] as const) {
    const harness = await open(autoReviewCatalog())
    await openAutoConfirm(harness)
    const fullPrimaryRow = rowOf(harness, 'Disable Auto Review')
    const fullPrimaryCol = plain([harness.viewport()[fullPrimaryRow]!]).indexOf('Disable Auto Review')
    assert.ok(fullPrimaryRow >= 0, 'the full frame offers the dangerous primary')
    harness.vt.resize(columns, rows)
    await harness.waitForFrame()
    assert.equal(harness.panel.currentView(), 'confirm')
    assert.doesNotMatch(plain([harness.viewport().at(-1)!]), /Enter confirm/u)
    assert.match(plain([harness.viewport().at(-1)!]), /Enter cancel/u)
    assert.match(harness.view(), /^> Cancel\s*$/mu,
      `${columns}×${rows}: the only action is Cancel and it carries the visible cursor`)
    assert.doesNotMatch(harness.view(), /^  Disable Auto Review\s*$/mu,
      `${columns}×${rows}: the primary is not painted with an incomplete consequence`)

    // Keyboard Up+Enter, a stale press/release at the old primary, and scroll
    // must never dispatch the Host write while the warning is incomplete.
    harness.vt.sendInput('\x1b[A')
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
    assert.deepEqual(harness.setBundle, [])
    const reopened = harness.panel.currentView()
    if (reopened !== 'confirm') {
      // Cancel closed the page; reopen at a full size to test the mouse path.
      harness.vt.resize(140, 40)
      await harness.waitForFrame()
      await openAutoConfirm(harness)
      harness.vt.resize(columns, rows)
      await harness.waitForFrame()
    }
    press(harness, fullPrimaryRow, fullPrimaryCol)
    release(harness, fullPrimaryRow, fullPrimaryCol)
    await harness.waitForFrame()
    assert.deepEqual(harness.setBundle, [], 'a click at the old dangerous target cannot write')
    harness.vt.sendInput('\x1b[6~') // PgDn
    await harness.waitForFrame()
    assert.deepEqual(harness.setBundle, [], 'scrolling at this size cannot make an incomplete warning complete')
    harness.vt.sendInput('\x1b')
    await harness.waitForFrame()
    started.delete(harness)
    harness.app.dispose()
  }
})

test('danger primary disappears when the warning scrolls out and returns with it', async () => {
  const harness = await open(autoReviewCatalog())
  await openAutoConfirm(harness)
  assert.match(harness.view(), /Disable Auto Review/)
  harness.vt.resize(80, 10)
  await harness.waitForFrame()
  assert.match(harness.view(), /Disable Auto Review/, '80×10 can show the whole warning with both choices')
  harness.vt.sendInput('\x1b[6~') // PgDn: the warning top scrolls out of the 3-row viewport
  await harness.waitForFrame()
  assert.doesNotMatch(harness.view(), /^  Disable Auto Review\s*$/mu,
    'the dangerous primary is withheld once its warning is no longer fully visible')
  assert.match(plain([harness.viewport().at(-1)!]), /Enter cancel/u)
  assert.match(harness.view(), /^> Cancel\s*$/mu,
    'the withheld frame paints the cursor on Cancel')
  harness.vt.sendInput('\r') // Enter dispatches the PAINTED Cancel, not a hidden primary
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [])
  assert.equal(harness.panel.currentView(), 'details')

  // Re-open; PgDn hides the warning, PgUp restores it. The cursor must remain
  // on Cancel in the SAME frame that paints the primary, so a direct Enter is
  // Cancel (no Host write); only Up+Enter may perform the dangerous action.
  harness.vt.resize(140, 40)
  await harness.waitForFrame()
  await openAutoConfirm(harness)
  harness.vt.resize(80, 10)
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[6~')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[5~') // PgUp
  await harness.waitForFrame()
  assert.match(harness.view(), /^(?:> |  )Disable Auto Review\s*$/mu)
  assert.match(harness.view(), /^> Cancel\s*$/mu,
    'the re-revealed frame keeps the cursor on the safe default Cancel')
  assert.match(plain([harness.viewport().at(-1)!]), /Enter confirm/u)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [], 'a direct Enter after PgUp cancels instead of writing')
  assert.equal(harness.panel.currentView(), 'details')

  // Third pass: the explicit Up+Enter choice is the dangerous write.
  harness.vt.resize(140, 40)
  await harness.waitForFrame()
  await openAutoConfirm(harness)
  harness.vt.resize(80, 10)
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[6~')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[5~')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A') // Cancel -> primary (visible, consequence complete)
  await harness.waitForFrame()
  assert.match(harness.view(), /^> Disable Auto Review\s*$/mu)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [{ name: AUTO_REVIEW, enabled: false }])
})

test('ordinary Bundle Remove is withheld at 80×5 but reachable at 80×10', async () => {
  const short = await open({ columns: 140, rows: 40 })
  await selectCard(short, 'bundle:@vendor/foo')
  short.vt.sendInput('\r')
  await short.waitForFrame()
  short.vt.sendInput('\x1b[B') // Enable… -> Remove…
  await short.waitForFrame()
  short.vt.sendInput('\r')
  await short.waitForFrame()
  assert.equal(short.panel.currentView(), 'confirm')
  short.vt.resize(80, 5)
  await short.waitForFrame()
  assert.doesNotMatch(short.view(), /^  Remove\s*$/mu, '80×5 cannot show the unload consequence with Remove')
  assert.match(plain([short.viewport().at(-1)!]), /Enter cancel/u)
  short.vt.sendInput('\r')
  await short.waitForFrame()
  assert.deepEqual(short.removeBundle, [])
  started.delete(short)
  short.app.dispose()

  const tall = await open({ columns: 140, rows: 40 })
  await selectCard(tall, 'bundle:@vendor/foo')
  tall.vt.sendInput('\r')
  await tall.waitForFrame()
  tall.vt.sendInput('\x1b[B')
  await tall.waitForFrame()
  tall.vt.sendInput('\r')
  await tall.waitForFrame()
  tall.vt.resize(80, 10)
  await tall.waitForFrame()
  assert.match(tall.view(), /^  Remove\s*$/mu, '80×10 shows the consequence with Remove')
  tall.vt.sendInput('\x1b[A')
  await tall.waitForFrame()
  tall.vt.sendInput('\r')
  await tall.waitForFrame()
  assert.deepEqual(tall.removeBundle, ['@vendor/foo'])
})

test('a resize before the repaint cannot enter invisible Details via Enter/Right', async t => {
  for (const key of ['\r', '\x1b[C'] as const) {
    const harness = await open({ columns: 140, rows: 40 })
    try {
      // No settle between resize and the key: the panel's paintedChrome still
      // carries the 140x40 body, while the terminal is already 80x2.
      harness.vt.resize(80, 2)
      harness.vt.sendInput(key)
      await harness.waitForFrame()
      assert.equal(harness.panel.currentView(), 'list',
        `${key === '\r' ? 'Enter' : 'Right'} must not enter Details from a stale frame`)
    } finally {
      started.delete(harness)
      harness.app.dispose()
    }
  }

  const recovered = await open({ columns: 140, rows: 40 })
  t.onTestFinished(() => { try { recovered.app.dispose() } catch {} })
  recovered.vt.resize(80, 2)
  await recovered.waitForFrame()
  recovered.vt.sendInput('\r')
  await recovered.waitForFrame()
  assert.equal(recovered.panel.currentView(), 'list', 'the zero-row painted frame still refuses')
  recovered.vt.resize(140, 40)
  await recovered.waitForFrame()
  recovered.vt.sendInput('\r')
  await recovered.waitForFrame()
  assert.equal(recovered.panel.currentView(), 'details', 'a repainted full-size frame admits Enter again')
})

test('a zero-row body revokes the B03 danger action until it is painted again', async () => {
  const harness = await open(autoReviewCatalog())
  await openAutoConfirm(harness)
  harness.vt.sendInput('\x1b[A') // select the dangerous primary
  await harness.waitForFrame()
  assert.match(harness.view(), /^> Disable Auto Review\s*$/mu)

  harness.vt.resize(80, 2)
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'confirm')
  const zeroBar = plain([harness.viewport().at(-1)!])
  assert.doesNotMatch(zeroBar, /Enter/u, 'a zero-row frame never advertises a no-op Enter')
  assert.match(zeroBar, /Cancel \[Esc\]/u, 'the real Esc destination stays advertised')
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'confirm', 'Enter on a zero-row frame is a no-op')
  assert.deepEqual(harness.setBundle, [])

  harness.vt.resize(140, 40)
  await harness.waitForFrame()
  assert.match(harness.view(), /^> Cancel\s*$/mu,
    'the restored frame defaults back to Cancel, not the previous dangerous index')
  assert.match(harness.view(), /Disable Auto Review/)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  assert.deepEqual(harness.setBundle, [])

  await openAutoConfirm(harness)
  harness.vt.sendInput('\x1b[A')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [{ name: AUTO_REVIEW, enabled: false }])
})

test('a zero-row body revokes ordinary Remove and Detail actions', async () => {
  const remove = await open({ columns: 140, rows: 40 })
  await selectCard(remove, 'bundle:@vendor/foo')
  remove.vt.sendInput('\r')
  await remove.waitForFrame()
  remove.vt.sendInput('\x1b[B') // Enable… -> Remove…
  await remove.waitForFrame()
  remove.vt.sendInput('\r')
  await remove.waitForFrame()
  remove.vt.sendInput('\x1b[A') // Cancel -> Remove
  await remove.waitForFrame()
  remove.vt.resize(80, 2)
  await remove.waitForFrame()
  const removeBar = plain([remove.viewport().at(-1)!])
  assert.doesNotMatch(removeBar, /Enter/u, 'a zero-row confirm never advertises Enter')
  assert.match(removeBar, /Cancel \[Esc\]/u)
  remove.vt.sendInput('\r')
  await remove.waitForFrame()
  assert.deepEqual(remove.removeBundle, [], 'a zero-row Remove frame cannot write')
  remove.vt.resize(140, 40)
  await remove.waitForFrame()
  assert.match(remove.view(), /^> Cancel\s*$/mu)
  remove.vt.sendInput('\r')
  await remove.waitForFrame()
  assert.deepEqual(remove.removeBundle, [])
  started.delete(remove)
  remove.app.dispose()

  const detail = await open({ columns: 140, rows: 40 })
  await selectCard(detail, 'bundle:@vendor/foo')
  detail.vt.sendInput('\r')
  await detail.waitForFrame()
  assert.equal(detail.panel.currentView(), 'details')
  detail.vt.resize(80, 2)
  await detail.waitForFrame()
  const detailBar = plain([detail.viewport().at(-1)!])
  assert.doesNotMatch(detailBar, /Enter/u, 'a zero-row Detail never advertises Enter action')
  assert.match(detailBar, /Back \[Esc\]/u)
  detail.vt.sendInput('\r')
  await detail.waitForFrame()
  assert.equal(detail.panel.currentView(), 'details', 'a zero-row Detail frame cannot activate an action')
  started.delete(detail)
  detail.app.dispose()
})

test('a Host default-hidden installation bundle appears only on explicit search and stays enable-able', async () => {
  const hidden = '@deepseek-ai/dsh-experimental-hidden-optional'
  const harness = await open({
    columns: 140,
    rows: 40,
    bundles: [
      bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui', rows: [{ rowId: 'tui-app', moduleName: SELF_BUNDLE, entryId: 'e-tui' }] }),
      bundle({ name: '@vendor/foo', source: 'file:/tmp/foo', enabled: false }),
      bundle({
        name: hidden,
        official: true,
        availability: 'installation',
        installed: false,
        enabled: false,
        optional: true,
        removable: false,
        source: undefined,
        listedByDefault: false,
      }),
    ],
  })
  const view = (): string => harness.view()

  // D: the Host default listing hides it from the untouched All list, and ONE
  // existing hint line explains the explicit route.
  assert.doesNotMatch(view(), new RegExp(hidden))
  assert.match(view(), /\/ searches hidden official bundles/u)
  // A status filter does not resurrect a default-hidden card either.
  harness.vt.sendInput('\t')
  await harness.waitForFrame()
  assert.doesNotMatch(view(), new RegExp(hidden))
  harness.vt.sendInput('\t')
  harness.vt.sendInput('\t')
  await harness.waitForFrame()
  assert.doesNotMatch(view(), new RegExp(hidden))

  // The explicit search reads the same model card.
  harness.vt.sendInput('/')
  for (const character of 'hidden-optional') harness.vt.sendInput(character)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const value = `bundle:${hidden}`
  assert.equal(harness.panel.selectedCardValue(), value, 'the search selects the hidden card')
  assert.match(view(), new RegExp(hidden))

  // It stays a fully manageable bundle: Details → Enable… dispatches the Host write.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  for (let attempt = 0; attempt < 2 && harness.setBundle.length === 0; attempt += 1) {
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  assert.deepEqual(harness.setBundle, [{ name: hidden, enabled: true }])

  // Clearing the search restores the default listing and re-anchors the
  // selection on a card that is really visible.
  harness.vt.sendInput('\x1b') // leave Details
  harness.vt.sendInput('/')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b') // clear the query
  await harness.waitForFrame()
  assert.doesNotMatch(view(), new RegExp(hidden))
  assert.notEqual(harness.panel.selectedCardValue(), value)
})

// ── S5-PR2: the Update page through the real Settings workspace ─────────────

const UPDATABLE_BUNDLES = (): readonly PluginBundleFact[] => [
  bundle({
    name: 'updatable',
    update: 'registry',
    version: '1.0.0',
    source: 'https://registry.example/updatable',
    enabled: false,
  }),
]

/** From the List: open the card Detail, move from Disable… to Check updates…,
 *  and activate it. The action must be painted by the frame that admits Enter. */
async function openCheckUpdates(harness: WorkspaceHarness): Promise<void> {
  if (harness.panel.currentView() === 'list') {
    await selectCard(harness, 'bundle:updatable')
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  assert.equal(harness.panel.currentView(), 'details')
  harness.vt.sendInput('\x1b[B') // Disable… -> Check updates…
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'update')
}

test('the Detail Check updates entry drives one exact update through confirm, stop and result', async () => {
  const gate = deferred<PluginUpdateResultFact>()
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    updateImpl: () => gate.promise,
    cancelImpl: async () => ({ status: 'cancelled' }),
  })
  await openCheckUpdates(harness)

  // checking -> selecting (the fixture list resolves immediately).
  assert.equal(harness.listVersionCalls.length, 1)
  assert.equal(harness.controller.updateView()?.phase, 'selecting')
  assert.match(harness.view(), /Update bundle · updatable/)
  assert.match(harness.view(), /Installed\s+1\.0\.0/)
  assert.match(harness.view(), /1\.1\.0/)
  assert.match(harness.view(), /Registry\s+https:\/\/registry\.example\//)
  assert.match(harness.view(), /Enter choose/)

  // Esc returns to the SAME Detail; re-entering reuses the completed list.
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  await openCheckUpdates(harness)
  assert.equal(harness.listVersionCalls.length, 1, 're-entering never repeats the registry read')
  assert.equal(harness.controller.updateView()?.selectedExactVersion, '1.1.0')

  // Enter selects the version and opens the confirmation; Cancel is the default.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'confirm')
  const confirm = harness.view()
  assert.match(confirm, /From\s+1\.0\.0/)
  assert.match(confirm, /To\s+1\.1\.0/)
  assert.match(confirm, /Plugins may stop during the update/)
  assert.match(confirm, /Host attempts to restore the former version/)
  assert.match(confirm, /> Cancel/)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'selecting', 'Enter on the default Cancel writes nothing')
  assert.equal(harness.updateCalls.length, 0)

  // Re-confirm deliberately: Up moves from Cancel to Confirm update.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'confirm')
  harness.vt.sendInput('\x1b[A')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const running = harness.controller.updateView()!
  assert.equal(running.phase, 'running')
  assert.equal(harness.updateCalls.length, 1)
  assert.deepEqual({
    name: harness.updateCalls[0]!.name,
    version: harness.updateCalls[0]!.version,
    registry: harness.updateCalls[0]!.registry,
    requestId: harness.updateCalls[0]!.requestId,
  }, {
    name: 'updatable',
    version: '1.1.0',
    registry: 'https://registry.example/',
    requestId: running.requestId,
  })

  // The request id is hidden on screen but complete in the copy/diagnostics
  // payload, so Host update/install events can be correlated.
  harness.vt.sendInput('c')
  await harness.waitForFrame()
  const copied = harness.copied.at(-1) ?? ''
  assert.match(copied, new RegExp(`request id: ${running.requestId!}`, 'u'))
  assert.match(copied, /registry: https:\/\/registry\.example\//u)

  // The Host step and the matched install phase appear; only then Stop.
  harness.emitUpdate({ requestId: running.requestId!, step: 'checking' })
  await harness.waitForFrame()
  assert.match(harness.view(), /Checking the exact target/)
  harness.emitUpdate({ requestId: running.requestId!, step: 'installing' })
  await harness.waitForFrame()
  assert.doesNotMatch(harness.view(), /stop target install/, 'the matched install-state has not arrived yet')
  harness.emit({ kind: 'phase', phase: { requestId: running.requestId!, phase: 'installing' } })
  await harness.waitForFrame()
  assert.match(harness.view(), /Installing the target version/)
  assert.match(harness.view(), /s stop target install/)

  harness.vt.sendInput('s')
  await harness.waitForFrame()
  assert.deepEqual(harness.cancelInstallCalls, [running.requestId], 'Stop names ONLY the update request id')
  assert.equal(harness.controller.updateView()?.phase, 'running', 'cancelling the target install never ends the update')

  gate.resolve({
    from: '1.0.0',
    to: '1.1.0',
    step: 'install',
    result: { changed: true, application: 'applied', stage: 'install', target: 'updatable@1.1.0', bundle: 'updatable', version: '1.1.0' },
  })
  await vi.waitFor(() => {
    assert.equal(harness.controller.updateView()?.phase, 'done')
    assert.equal(harness.controller.updateView()?.readback, 'ready')
  })
  await harness.waitForFrame()
  const done = harness.view()
  assert.match(done, /Target result/)
  assert.match(done, /Restore result/)
  assert.match(done, /Not required; the Host did not reinstall the former version\./)
  assert.match(done, /Observed installed version\s+1\.1\.0/)
  assert.match(done, /Outcome\s+applied/)

  // Esc returns to the same Bundle Detail; the result stays on the Controller.
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  assert.equal(harness.controller.updateView()?.phase, 'done')
  assert.equal(harness.updateCalls.length, 1)
})

test('a running update hides without cancelling; `u` reopens the one result after it settles', async () => {
  const gate = deferred<PluginUpdateResultFact>()
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    updateImpl: () => gate.promise,
  })
  await openCheckUpdates(harness)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'running')

  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list', 'a running update hides to the List')
  assert.equal(harness.cancelInstallCalls.length, 0, 'Esc never cancels the Host operation')
  assert.match(harness.view(), /u update result/, 'the List names the single recoverable update')

  gate.resolve({
    from: '1.0.0',
    to: '1.1.0',
    step: 'install',
    result: { changed: true, application: 'restart-required', stage: 'install', target: 'updatable@1.1.0', bundle: 'updatable', version: '1.1.0', restartReason: 'no-hmr' },
  })
  await vi.waitFor(() => assert.equal(harness.controller.updateView()?.phase, 'done'))
  await harness.waitForFrame()
  harness.vt.sendInput('u')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'update')
  assert.match(
    harness.view().replace(/\s+/gu, ' '),
    /Restart Profile applies plugin changes only on startup — restart DSH to apply/u,
  )
  assert.match(harness.view(), /Observed installed version\s+1\.1\.0/)
  assert.equal(harness.updateCalls.length, 1)
})

test('a resize between pressing a version row and releasing it refuses the stale choice', async () => {
  const harness = await open({ columns: 120, rows: 40, bundles: UPDATABLE_BUNDLES(), plugins: [] })
  await openCheckUpdates(harness)
  const y = harness.viewport().findIndex(line => /^> 1\.1\.0\b/u.test(plain([line])))
  const x = plain([harness.viewport()[y]!]).indexOf('1.1.0') + 1
  assert.ok(y >= 0 && x > 0, 'the version row is painted')
  press(harness, y, x)
  harness.vt.resize(80, 24)
  release(harness, y, x)
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'selecting')
  assert.equal(harness.updateCalls.length, 0)
  const newY = rowOf(harness, 'bundle: yes')
  const newX = plain([harness.viewport()[newY]!]).indexOf('bundle: yes') + 3
  press(harness, newY, newX)
  release(harness, newY, newX)
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'confirm', 'a fresh painted version accepts the pointer choice')
  assert.equal(harness.updateCalls.length, 0, 'selection alone never updates')
})

test('update diagnostics copy masks a Host registry credential and its control bytes', async () => {
  const hostile = 'https://user:secret@registry.example/path\u001b]52;c;ZXZpbA==\u0007'
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    versionsImpl: async () => ({
      status: 'listed',
      installed: '1.0.0',
      registry: hostile,
      attempts: [{ registry: hostile }],
      versions: [{ version: '1.1.0', tags: ['latest'], prerelease: false, bundle: true }],
      omitted: 0,
    }),
  })
  await openCheckUpdates(harness)
  const frame = harness.view()
  assert.doesNotMatch(frame, /secret/u, 'the painted registry never exposes userinfo')
  assert.doesNotMatch(frame, /ZXZpbA/u, 'the painted registry never carries the OSC payload')
  harness.vt.sendInput('c')
  await harness.waitForFrame()
  const copied = harness.copied.at(-1) ?? ''
  assert.doesNotMatch(copied, /secret/u, 'the copied registry never exposes userinfo')
  assert.doesNotMatch(copied, /\x1b/u, 'the copied metadata carries no terminal escape')
  assert.match(copied, /registry: https:\/\/\*\*\*@registry\.example\/path/u,
    'the copied registry uses the shared masked projection')
})

test('a refused Host version list sanitizes its reason and every attempt reason', async () => {
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    versionsImpl: async () => ({
      status: 'refused',
      problem: 'network',
      reason: 'network down \u001b]0;owned-title\u0007',
      attempts: [{
        registry: 'https://user:secret@registry.example/',
        problem: 'network',
        reason: 'boom \u001b[31mred\u001b[0m \u001b]52;c;ZXZpbA==\u0007',
      }],
    }),
  })
  await openCheckUpdates(harness)
  const frame = harness.view()
  assert.match(frame, /Refused: network/u)
  assert.doesNotMatch(frame, /owned-title|ZXZpbA|secret/u, 'the refused reasons carry no injected terminal text or credential')
  assert.match(frame, /boom red/u, 'the reason text survives in its sanitized form')
})

test('a read-only Check updates preview never blocks disabling its bundle', async () => {
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: [bundle({
      name: 'updatable',
      update: 'registry',
      version: '1.0.0',
      source: 'https://registry.example/updatable',
      enabled: true,
    })],
    plugins: [],
  })
  await openCheckUpdates(harness)
  assert.equal(harness.controller.updateView()?.phase, 'selecting')
  // Back to the Detail without updating, then Disable….
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  for (let attempt = 0; attempt < 3 && harness.setBundle.length === 0; attempt += 1) {
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  assert.deepEqual(harness.setBundle, [{ name: 'updatable', enabled: false }],
    'a read-only version preview must never block the Host write path')
  assert.equal(harness.updateCalls.length, 0)
})

test('a completed update can be checked and applied again from the same Bundle Detail', async () => {
  let check = 0
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: [bundle({
      name: 'updatable',
      update: 'registry',
      version: '1.0.0',
      source: 'https://registry.example/updatable',
      enabled: false,
    })],
    plugins: [],
    versionsImpl: async () => {
      check += 1
      return {
        status: 'listed',
        installed: check === 1 ? '1.0.0' : '1.1.0',
        registry: 'https://registry.example/',
        attempts: [{ registry: 'https://registry.example/' }],
        versions: [{ version: check === 1 ? '1.1.0' : '1.2.0', tags: ['latest'], prerelease: false, bundle: true }],
        omitted: 0,
      }
    },
  })
  const runUpdate = async (): Promise<void> => {
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
    harness.vt.sendInput('\x1b[A') // Cancel -> Confirm update
    await harness.waitForFrame()
    harness.vt.sendInput('\r')
    await vi.waitFor(() => assert.equal(harness.controller.updateView()?.phase, 'done'))
    await harness.waitForFrame()
  }
  await openCheckUpdates(harness)
  await runUpdate()
  assert.equal(harness.updateCalls.length, 1)
  assert.equal(harness.controller.updateView()?.lastObservedVersion, '1.1.0')

  // Esc returns to the SAME Detail; Check updates… is a NEW intent.
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  await openCheckUpdates(harness)
  assert.equal(harness.listVersionCalls.length, 2, 'a completed update does not freeze the version check')
  assert.equal(harness.updateCalls.length, 1, 'the new check dispatches no write on its own')
  assert.match(harness.view(), /\b1\.2\.0\b/u)
  assert.match(harness.view(), /Installed\s+1\.1\.0/u)

  // The second update is a full explicit lifecycle with no reused request.
  const firstRequest = harness.updateCalls[0]!.requestId
  await runUpdate()
  assert.equal(harness.updateCalls.length, 2)
  assert.equal(harness.updateCalls[1]!.version, '1.2.0')
  assert.notEqual(harness.updateCalls[1]!.requestId, firstRequest)
  assert.equal(harness.controller.updateView()?.lastObservedVersion, '1.2.0')
})

test('an update blocked on pending build scripts requires an explicit approval retry with a fresh request id', async () => {
  let updateAttempt = 0
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    updateImpl: async (name, version) => {
      updateAttempt += 1
      if (updateAttempt === 1) {
        return {
          from: '1.0.0',
          to: version,
          step: 'install',
          result: {
            changed: false,
            application: 'failed',
            stage: 'install',
            target: `${name}@${version}`,
            pendingBuilds: ['pkg-a'],
          },
        }
      }
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: {
          changed: true,
          application: 'applied',
          stage: 'install',
          target: `${name}@${version}`,
          bundle: name,
          version,
        },
      }
    },
  })
  await openCheckUpdates(harness)
  harness.vt.sendInput('\r') // choose the exact listed target
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A') // Cancel -> Confirm update
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await vi.waitFor(() => {
    assert.equal(harness.controller.updateView()?.phase, 'done')
    assert.equal(harness.controller.updateView()?.readback, 'ready')
  })
  await harness.waitForFrame()
  assert.match(harness.view(), /Build scripts blocked for:/)
  assert.match(harness.view(), /-\s+pkg-a/)
  assert.match(harness.view(), /These packages execute scripts with your user privileges/)
  assert.match(harness.view(), /Approve build scripts & retry update/)
  assert.equal(harness.updateCalls.length, 1)
  assert.equal(harness.updateCalls[0]!.approvedBuilds, undefined)
  const firstRequest = harness.updateCalls[0]!.requestId
  const snapshotsBefore = harness.snapshotCalls()

  for (let step = 0; step < 3 && !/> Approve build scripts & retry update/m.test(plain(harness.viewport())); step += 1) {
    harness.vt.sendInput('\x1b[A')
    await harness.waitForFrame()
  }
  assert.match(harness.view(), /> Approve build scripts & retry update/)
  harness.vt.sendInput('\r')
  await vi.waitFor(() => {
    assert.equal(harness.controller.updateView()?.phase, 'done')
    assert.equal(harness.controller.updateView()?.lastObservedVersion, '1.1.0')
  })
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'update')
  assert.equal(harness.updateCalls.length, 2)
  assert.notEqual(harness.updateCalls[1]!.requestId, firstRequest, 'approval retry uses a fresh request id')
  assert.deepEqual(harness.updateCalls[1]!.approvedBuilds, ['pkg-a'])
  assert.equal(harness.updateCalls[1]!.version, '1.1.0')
  assert.equal(harness.updateCalls[1]!.registry, 'https://registry.example/')
  assert.ok(harness.snapshotCalls() > snapshotsBefore, 'the approved retry refreshes the authoritative inventory')
  assert.match(harness.view(), /Observed installed version\s+1\.1\.0/)
  assert.doesNotMatch(harness.view(), /Approve build scripts & retry update/,
    'a settled retry no longer offers build-script approval')
})

test('an update build-script approval is withheld until its full risk disclosure is visible', async () => {
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    updateImpl: async (name, version) => ({
      from: '1.0.0',
      to: version,
      step: 'install',
      result: {
        changed: false,
        application: 'failed',
        stage: 'install',
        target: `${name}@${version}`,
        pendingBuilds: ['pkg-a', 'evil-pkg'],
      },
    }),
  })
  await openCheckUpdates(harness)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[A')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await vi.waitFor(() => {
    assert.equal(harness.controller.updateView()?.phase, 'done')
    assert.equal(harness.controller.updateView()?.readback, 'ready')
  })
  await harness.waitForFrame()
  assert.match(harness.view(), /Build scripts blocked for:/)
  assert.match(harness.view(), /-\s+pkg-a/)
  assert.match(harness.view(), /-\s+evil-pkg/)
  assert.match(harness.view(), /These packages execute scripts with your user privileges/)
  assert.match(harness.view(), /Approve build scripts & retry update/)
  assert.equal(harness.updateCalls.length, 1)

  // The short frame cannot show the whole disclosure: approval and its target vanish.
  harness.vt.resize(80, 10)
  await harness.waitForFrame()
  assert.doesNotMatch(harness.view(), /Approve build scripts & retry update/)

  // Restoring the tall frame keeps the cursor on a safe action (never
  // Approve) until the user explicitly moves onto it.
  harness.vt.resize(120, 40)
  await harness.waitForFrame()
  assert.match(harness.view(), /Approve build scripts & retry update/)
  assert.match(harness.view(), /^> (?:Copy details|Back)\s*$/mu)
  assert.doesNotMatch(harness.view(), /^> Approve build scripts & retry update\s*$/mu)

  // On the short frame, Enter on the safe action never approves.
  harness.vt.resize(80, 10)
  await harness.waitForFrame()
  assert.doesNotMatch(harness.view(), /Approve build scripts & retry update/)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.updateCalls.length, 1, 'a short frame cannot authorize hidden package scripts')
  assert.equal(harness.controller.updateView()?.phase, 'done')
})

test('a pending-build update reached from a scrolled version list is offered with its full disclosure', async () => {
  const versions = Array.from({ length: 60 }, (_, index) => ({
    version: `1.${index + 1}.0`,
    tags: index === 0 ? ['latest'] : [],
    prerelease: false,
    bundle: true,
  }))
  const harness = await open({
    columns: 120,
    rows: 24,
    bundles: UPDATABLE_BUNDLES(),
    plugins: [],
    versionsImpl: async () => ({
      status: 'listed',
      installed: '1.0.0',
      registry: 'https://registry.example/',
      attempts: [{ registry: 'https://registry.example/' }],
      versions,
      omitted: 0,
    }),
    updateImpl: async (name, version) => ({
      from: '1.0.0',
      to: version,
      step: 'install',
      result: {
        changed: false,
        application: 'failed',
        stage: 'install',
        target: `${name}@${version}`,
        pendingBuilds: ['pkg-a'],
      },
    }),
  })
  await openCheckUpdates(harness)
  for (let step = 0; step < 30; step += 1) harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'confirm')
  assert.equal(harness.controller.updateView()?.selectedExactVersion, '1.31.0')
  harness.vt.sendInput('\x1b[A') // Cancel -> Confirm update
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await vi.waitFor(() => {
    assert.equal(harness.controller.updateView()?.phase, 'done')
    assert.equal(harness.controller.updateView()?.readback, 'ready')
  })
  await harness.waitForFrame()
  assert.match(harness.view(), /Build scripts blocked for:/)
  assert.match(harness.view(), /-\s+pkg-a/)
  assert.match(harness.view(), /These packages execute scripts with your user privileges/)
  assert.match(harness.view(), /Approve build scripts & retry update/)
  assert.doesNotMatch(harness.view(), /build-script approval is withheld/)
  assert.match(harness.view(), /^> (?:Copy details|Back)\s*$/mu)
  assert.doesNotMatch(harness.view(), /^> Approve build scripts & retry update\s*$/mu)
  assert.equal(harness.updateCalls.length, 1)
})

test('uppercase U runs a read-only serial batch check with progress, markers and a failed-bundle summary', async () => {
  const gates = new Map<string, ReturnType<typeof deferred<PluginVersionListFact>>>()
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: [
      bundle({
        name: 'updatable-a',
        update: 'registry',
        version: '1.0.0',
        source: 'https://registry.example/updatable-a',
        enabled: false,
      }),
      bundle({
        name: 'updatable-b',
        update: 'registry',
        version: '2.0.0',
        source: 'https://registry.example/updatable-b',
        enabled: false,
      }),
      bundle({
        name: 'git-only',
        update: 'git',
        version: '3.0.0',
        source: 'https://example.com/git-only.git',
        enabled: true,
      }),
      bundle({
        name: SELF_BUNDLE,
        update: 'registry',
        version: '0.1.0',
        source: 'file:/tmp/tui',
        enabled: true,
        rows: [{ rowId: 'tui-app', moduleName: SELF_BUNDLE, entryId: 'e-tui' }],
      }),
    ],
    plugins: [],
    versionsImpl: async (name) => {
      const gate = deferred<PluginVersionListFact>()
      gates.set(name, gate)
      return gate.promise
    },
  })
  assert.match(harness.view(), /U check updates/)
  harness.vt.sendInput('U')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list')
  assert.deepEqual(harness.listVersionCalls.map(call => call.name), ['updatable-a'],
    'only the first updatable non-self bundle starts; git-managed and self bundles are excluded')
  assert.ok(harness.listVersionCalls[0]!.signal !== undefined, 'the batch read carries its abort signal')
  assert.match(harness.view(), /checking 1\/2/)
  const running = harness.controller.batchUpdateCheckView()!
  assert.equal(running.running, true)
  assert.equal(running.checked, 0)
  assert.equal(running.total, 2)
  assert.equal(running.currentName, 'updatable-a')

  gates.get('updatable-a')!.resolve({
    status: 'listed',
    installed: '1.0.0',
    registry: 'https://registry.example/',
    attempts: [{ registry: 'https://registry.example/' }],
    versions: [
      { version: '1.1.0', tags: ['latest'], prerelease: false, bundle: true },
      { version: '1.2.0', tags: [], prerelease: true, bundle: true },
      { version: '1.3.0', tags: [], prerelease: false, bundle: false },
    ],
    omitted: 0,
  })
  await vi.waitFor(() => {
    assert.deepEqual(harness.listVersionCalls.map(call => call.name), ['updatable-a', 'updatable-b'])
  })
  await harness.waitForFrame()
  assert.match(harness.view(), /checking 2\/2/)
  assert.match(harness.view(), /2 updates/)

  gates.get('updatable-b')!.resolve({
    status: 'refused',
    problem: 'network',
    reason: 'registry offline',
    attempts: [],
  })
  await vi.waitFor(() => assert.equal(harness.controller.batchUpdateCheckView()?.running, false))
  await harness.waitForFrame()
  const batch = harness.controller.batchUpdateCheckView()!
  assert.equal(batch.checked, 2)
  assert.deepEqual([...batch.outcomes], [
    ['updatable-a', { kind: 'updates', count: 2 }],
    ['updatable-b', { kind: 'error', reason: 'registry offline' }],
  ])
  assert.match(harness.view(), /Checked 2 bundles · 1 with updates · 1 failed/)
  assert.match(harness.view(), /U check updates/)
  assert.equal(harness.updateCalls.length, 0)
  assert.equal(harness.installCalls.length, 0)
  assert.deepEqual(harness.setBundle, [])
  assert.deepEqual(harness.removeBundle, [])
})

test('lowercase u opens the single update result while uppercase U starts only the batch check', async () => {
  const harness = await open({ columns: 120, rows: 40, bundles: UPDATABLE_BUNDLES(), plugins: [] })
  await openCheckUpdates(harness)
  assert.equal(harness.panel.currentView(), 'update')
  assert.equal(harness.controller.updateView()?.phase, 'selecting')
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'details')
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list')
  assert.match(harness.view(), /u update result/)
  assert.match(harness.view(), /U check updates/)

  const before = harness.listVersionCalls.length
  harness.vt.sendInput('U')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list', 'uppercase U never opens the single update result')
  await vi.waitFor(() => assert.equal(harness.controller.batchUpdateCheckView()?.running, false))
  await harness.waitForFrame()
  assert.equal(harness.listVersionCalls.length, before + 1)
  assert.equal(harness.listVersionCalls.at(-1)!.name, 'updatable')
  assert.match(harness.view(), /1 update\b/)

  harness.vt.sendInput('u')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'update')
  assert.equal(harness.controller.updateView()?.phase, 'selecting')
  assert.equal(harness.updateCalls.length, 0)
})

test('the painted Esc span is the ONE plain-text affordance geometry of the bar', async () => {
  // 80 columns: the content owns the full local column, so the root paints the
  // page's bar at content column 0 and the page-local span is the plain one.
  const harness = await open({ columns: 80, rows: 24 })
  const span = harness.panel.paintedEscapeSpan()
  assert.ok(span !== undefined, 'the complete Esc affordance is recorded')
  const painted = harness.viewport().at(-1)!
  const text = plain([painted])
  assert.equal(text.slice(span.startCol, span.endCol), 'Back [Esc]',
    'the span covers exactly the plain Esc token')
  assert.equal(span.endCol - span.startCol, visibleWidth('Back [Esc]'),
    'painting the affordance never changes its visible width')
  assert.equal(visibleWidth(painted), 80, 'the bar keeps the granted width')
})

test('the painted Esc span stays in the page own content columns, never terminal columns', async () => {
  // 120 columns keeps the Categories rail, so the page is granted only its own
  // content width: the span must stay local to that grant (the root owns the
  // translation onto the physical row).
  const harness = await open({ columns: 120, rows: 40 })
  const span = harness.panel.paintedEscapeSpan()
  assert.ok(span !== undefined)
  const layout = harness.panel.contentLayout()
  const contentWidth = layout.dual ? layout.leftWidth + 2 + layout.rightWidth : layout.leftWidth
  assert.ok(span.endCol <= contentWidth,
    `the span ends inside the page content (${span.endCol} <= ${contentWidth})`)
  assert.equal(span.endCol - span.startCol, visibleWidth('Back [Esc]'))
})

test('each plugin phase advertises the Esc verb its own handleEscape really runs', async () => {
  const gate = deferred<PluginChangeFact>()
  const harness = await open({
    columns: 80,
    rows: 24,
    installImpl: () => gate.promise,
    cancelImpl: async () => ({ status: 'too-late' }),
  })
  const expectVerb = (verb: string): void => {
    const span = harness.panel.paintedEscapeSpan()
    assert.ok(span !== undefined, `the ${verb} affordance is complete`)
    const text = plain([harness.viewport().at(-1)!])
    assert.equal(text.slice(span.startCol, span.endCol), `${verb} [Esc]`,
      `the bar names the ${verb} effect at this phase`)
  }

  // List root: Esc yields to the Categories rail and never closes the page.
  expectVerb('Back')
  assert.equal(harness.panel.currentView(), 'list')

  // Search editing: Esc CLEARS the query instead of leaving the page.
  harness.vt.sendInput('/')
  await harness.waitForFrame()
  harness.vt.sendInput('foo')
  await harness.waitForFrame()
  expectVerb('Clear')
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list', 'Clear never closed the page')
  assert.match(harness.view(), /Search: \//u, 'the query was cleared')
  expectVerb('Back')

  // Running install: Esc HIDES the view and never cancels the Host operation.
  harness.vt.sendInput('\x1b[F')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  for (let attempt = 0; attempt < 3 && harness.panel.currentView() === 'details'; attempt += 1) {
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  assert.equal(harness.panel.currentView(), 'install', 'the explicit Install action opened the editor')
  harness.vt.sendInput('\r') // explicit install confirm
  await harness.waitForFrame()
  assert.equal(harness.installCalls.length, 1)
  expectVerb('Hide')
  harness.vt.sendInput('\x1b')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'list', 'Hide returned to the List')
  assert.deepEqual(harness.cancelInstallCalls, [], 'Hide never aborted the Host install')
  gate.resolve({ changed: true, application: 'applied', stage: 'install', target: 'x' })
  await harness.waitForFrame()
})

test('a truncated or unpublished bar reports NO Esc geometry', async () => {
  const harness = await open({ columns: 80, rows: 24 })
  harness.panel.setViewport({ width: 9, rows: 3, allowDual: false })
  assert.equal(harness.panel.paintedEscapeSpan(), undefined,
    'a grant change invalidates the previous frame before it repaints')
  harness.panel.render(9)
  assert.equal(harness.panel.paintedEscapeSpan(), undefined,
    'the only surviving segment is cut, so no half affordance is clickable')
})
