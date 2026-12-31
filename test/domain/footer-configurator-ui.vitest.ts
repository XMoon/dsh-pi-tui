/**
 * Headless tests for the footer configurator UI (the hierarchical
 * editor): the fixed shell (title, contextual help, live preview) with a
 * scrollable body, the page navigation through the app's focused-component
 * dispatch, the item/zone/move/add interactions, the searchable Add
 * picker, and the viewport matrix (the preview and the help never scroll
 * away at any tested terminal size).
 * @module @xmoon76/dsh-pi-tui/footer-configurator-ui.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import { waitForFrame } from '../support/frame-wait.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { FooterComposer } from '../../src/tui/footer/composer.ts'
import { FooterConfiguratorModel, sameFooterCustomItem } from '../../src/tui/footer/configurator-model.ts'
import { FooterCustomItemCatalog } from '../../src/tui/footer/custom-item-catalog.ts'
import { FooterItemRegistry } from '../../src/tui/footer/item-registry.ts'
import { DEFAULT_FOOTER_LAYOUT } from '../../src/domain/footer/presets.ts'
import type { FooterLayoutV1 } from '../../src/domain/footer/layout.ts'
import type { FooterCustomItemSettings } from '../../src/domain/footer/custom-items.ts'
import type { StatusSnapshot } from '../../src/domain/status/types.ts'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage } from '../support/embedded-page-harness.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
/** The mounted page teardowns of THIS test: the Settings root owns these in
 * production, so the harness disposes them exactly like a teardown. */
const pageScreens: Array<() => void> = []
afterEach(() => {
  for (const close of pageScreens.splice(0)) {
    try { close() } catch {}
  }
  disposeStartedApps()
})

function startApp(cols = 100, rows = 30): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(cols, rows)
  // The page is mounted on its OWN alt screen by `mountPage`: the app is only
  // the dependency provider here (registry/status/footer runtime), exactly like
  // the command layer is for the real Settings body. It gets its own terminal so
  // its background renders can never bleed into the page viewport.
  const app = new TuiApp(new VirtualTerminal(cols, rows), { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  return { vt, app }
}

/** Mount ONE configurator page with the row grant a Settings frame gives it
 *  (body rows plus the ONE physical Action Bar on the last terminal row). */
function mountPage(
  vt: VirtualTerminal,
  panel: import('../../src/tui/panels/settings-workspace-panel.ts').EmbeddedSpecialistPage,
): { readonly close: () => void; readonly requestRender: () => void } {
  const mount = mountEmbeddedPage(vt, panel)
  const close = (): void => {
    const at = pageScreens.indexOf(close)
    if (at >= 0) pageScreens.splice(at, 1)
    mount.close()
  }
  pageScreens.push(close)
  return { close, requestRender: mount.requestRender }
}

/** Open a configurator page through the APP composition factory (the same
 *  dependencies the Settings root uses) and mount it on the test screen. */
function openPage(
  vt: VirtualTerminal,
  app: TuiApp,
  options: {
    readonly model: FooterConfiguratorModel
    readonly registry: FooterItemRegistry
    readonly composer?: FooterComposer
    readonly onSave?: (layout: import('../../src/domain/footer/layout.ts').FooterLayoutV1, customItems?: readonly import('../../src/domain/footer/custom-items.ts').FooterCustomItemSettings[]) => void | Promise<void>
    readonly onCancel?: () => void
  },
): { readonly model: FooterConfiguratorModel; readonly close: () => void; readonly panel: ReturnType<TuiApp['createFooterConfiguratorPanel']> } {
  let mounted: { close: () => void; requestRender: () => void } | undefined
  let closed = false
  // The app's `requestRender` is the production repaint trigger for the Settings
  // frame; in this page-only harness it must also reach the mounted screen.
  const originalRequestRender = app.requestRender.bind(app)
  app.requestRender = (): void => {
    originalRequestRender()
    mounted?.requestRender()
  }
  const close = (): void => {
    if (closed) return
    closed = true
    app.requestRender = originalRequestRender
    mounted?.close()
  }
  const panel = app.createFooterConfiguratorPanel({
    model: options.model,
    registry: options.registry,
    ...options.composer === undefined ? {} : { composer: options.composer },
    sessionOnly: false,
    onSave: async (layout, customItems) => {
      await options.onSave?.(layout, customItems)
      close()
    },
    onCancel: () => {
      const cancel = options.onCancel
      close()
      cancel?.()
    },
  })
  mounted = mountPage(vt, panel)
  return { model: options.model, close, panel }
}

function openDefault(
  vt: VirtualTerminal,
  app: TuiApp,
  hooks: { onSave?: () => void; onCancel?: () => void } = {},
): FooterConfiguratorModel {
  const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: hooks.onSave ?? (() => {}),
    onCancel: hooks.onCancel ?? (() => {}),
  })
  return model
}

test('the configurator opens on the Row Selector with a live preview', async () => {
  const { vt, app } = startApp()
  app.setStatus({
    model: 'deepseek/flash',
    cwd: '/home/x/proj',
    turns: 2,
    steps: 5,
    usage: {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 8100, firstTokenMs: 0, tokensPerSec: 0 },
      turns: 2,
      steps: 5,
    },
  })
  const model = openDefault(vt, app)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Select row to edit'), `the Row Selector must be painted:\n${view}`)
  assert.ok(view.includes('Preview'), `preview label missing:\n${view}`)
  assert.ok(view.includes('Row 1'), `the row list missing:\n${view}`)
  assert.ok(view.includes('deepseek/flash'), `preview must compose the real snapshot:\n${view}`)
  assert.ok(view.includes('↑↓ Select · Enter Open · S Done · ← Back · Close [Esc]'), `the selector bar missing:\n${view}`)
  app.stop()
})

test('← is the back verb on the Row Selector: a clean page closes, a dirty one asks first', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  // Clean Row Selector: ← closes exactly like Esc.
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  assert.ok(model.state().mode === 'rows', 'the model still holds the clean selector')
  // Open it again through the real factory path.
  const reopened = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // Edit Row 1
  await vt.waitForRender()
  vt.sendInput(' ') // remove one item → dirty
  await vt.waitForRender()
  vt.sendInput('\x1b') // back to the selector
  await vt.waitForRender()
  assert.equal(reopened.state().mode, 'rows')
  assert.ok(reopened.isDirty(), 'precondition — the draft is dirty')
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  assert.equal(reopened.state().mode, 'exit-confirm', 'a dirty ← opens the confirmation, never a silent discard')
  assert.match(vt.getViewport().join('\n'), /Save changes before exiting\?/)
  vt.sendInput('\x1b') // Esc on the confirmation IS Keep Editing
  await vt.waitForRender()
  assert.equal(reopened.state().mode, 'rows', 'Esc keeps editing')
  app.stop()
})

test('← keeps moving the selected item to the Left zone inside Edit Row', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // Edit Row 1
  await vt.waitForRender()
  for (let i = 0; i < 2; i += 1) vt.sendInput('\x1b[B') // move to the 3rd left item
  await vt.waitForRender()
  const before = model.preview().rows[0]!.right.length
  vt.sendInput('\x1b[C') // → the item joins the Right zone
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.right.length, before + 1, '→ is the zone switch')
  vt.sendInput('\x1b[D') // ← is the SAME zone switch, NOT the page back
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row', '← inside the row editor must not leave the page')
  assert.equal(model.preview().rows[0]!.right.length, before, '← moved the item back into the Left zone')
  app.stop()
})

test('Enter edits the row; Esc walks back; Esc on the selector closes', async () => {
  const { vt, app } = startApp()
  let cancelled = 0
  openDefault(vt, app, { onCancel: () => { cancelled += 1 } })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('A Add') && view.includes('Space Remove'), `Enter must open the row editor:\n${view}`)
  assert.ok(view.includes('Left') && view.includes('Right'), `the zones must both be visible:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Select row to edit'), `Esc must return to the selector:\n${view}`)
  assert.equal(cancelled, 0)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(cancelled, 1, 'Esc on the selector closes the configurator')
  assert.equal(app.getFooterMode(), 'default', 'cancelling must not touch the active layout')
  app.stop()
})

test('S saves the draft from the Row Selector', async () => {
  const { vt, app } = startApp()
  let saved: unknown
  let cancelled = 0
  const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: (layout) => { saved = layout },
    onCancel: () => { cancelled += 1 },
  })
  await vt.waitForRender()
  // Enter the row, remove the first item, walk back, save.
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput(' ')
  await vt.waitForRender()
  assert.ok(!model.preview().rows[0]!.left.some(ref => ref.id === 'view-scope'), 'Space removed the item')
  vt.sendInput('\x1b') // → selector
  await vt.waitForRender()
  vt.sendInput('s')
  await vt.waitForRender()
  assert.ok(saved !== undefined, 'S must save the draft')
  const layout = saved as { rows: Array<{ left: Array<{ id: string }> }> }
  assert.ok(!layout.rows[0]!.left.some(ref => ref.id === 'view-scope'), 'the saved layout reflects the edit')
  assert.equal(cancelled, 0, 'saving must not cancel')
  app.stop()
})

test('the Edit Row page moves an item across zones with ←; Space removes; the preview follows', async () => {
  const { vt, app } = startApp()
  app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  // Walk onto the model item (flat cursor) and remove it.
  while (idAt(model) !== 'model') vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput(' ')
  await vt.waitForRender()
  // The FRAME's preview must drop the item (the app's real footer below
  // the frame keeps rendering the ACTIVE layout — the draft is separate).
  let view = vt.getViewport().join('\n')
  const frame = view.split('\n').filter(line => line.includes('│')).join('\n')
  assert.ok(!frame.includes('[deepseek/flash]'), `the removed item must leave the configurator preview:\n${view}`)
  assert.ok(model.availableIds().includes('model'), 'the removed item returns to the pool')
  // ←/→ move the current item to the other zone.
  vt.sendInput('\x1b[C') // → moves the (now active) item to the right zone
  await vt.waitForRender()
  assert.ok(model.preview().rows[0]!.right.length > 0, '→ moved the item to the right zone')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Right'), `the right zone header must be visible:\n${view}`)
  app.stop()
})

/** The id at the model's flat cursor. */
function idAt(model: FooterConfiguratorModel): string | undefined {
  const state = model.state()
  const row = state.layout.rows[state.rowIndex]!
  const ref = state.cursor < row.left.length
    ? row.left[state.cursor]
    : row.right[state.cursor - row.left.length]
  return ref?.id
}

test('M enters Move Mode; arrows reorder; Enter exits', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('m') // → Move Mode
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('◆') && view.includes('↑↓ Move'), `the move banner must show:\n${view}`)
  assert.ok(view.includes('↑↓ Move · ←→ Side · Enter · Done [Esc]'), `the move help must show:\n${view}`)
  vt.sendInput('\x1b[B') // ↓ reorders the first item down
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left[0]!.id, 'permission-preset')
  assert.equal(model.preview().rows[0]!.left[1]!.id, 'view-scope')
  vt.sendInput('\r') // exit Move Mode
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row')
  // Esc exits Move Mode back to the row editor too (never a page skip to
  // the Row Selector — the plan's "Enter/Esc Done").
  vt.sendInput('m')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('A Add'), `Move Mode's Esc must return to the row editor:\n${view}`)
  app.stop()
})

test('A opens the Add picker; typing filters; Enter adds and closes', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('a') // → Add picker
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Search:'), `the Add picker must show its search input:\n${view}`)
  // Type to filter (one input event). The label 'cache
  // hit' pins the match: the unfiltered catalog also carries stats-line,
  // whose description contains 'cache'.
  vt.sendInput('cache hit')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Cache hit'), `the search must filter to the match:\n${view}`)
  assert.ok(!view.includes('Sandbox mode'), `non-matches must be filtered out:\n${view}`)
  // Enter adds AND closes the picker (ccstatusline parity): the row
  // editor shows the cursor on the added item.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.ok(model.preview().rows[0]!.left.some(ref => ref.id === 'cache-hit'), 'the item joined the draft')
  assert.equal(model.state().mode, 'row', 'a successful add closes the picker')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('A Add'), `the picker must close back into the row editor:\n${view}`)
  // Reopen: the query is FRESH, and the added definition is STILL offered
  // (a definition may be placed repeatedly — another Add appends an
  // independent placement).
  vt.sendInput('a')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, '')
  vt.sendInput('cache hit')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Cache hit'), `the placed definition stays addable:\n${view}`)
  // Esc clears the search first, then returns to the row editor.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('(type to filter)'), `the first Esc must clear the search:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row')
  app.stop()
})

test('the Row Editor distinguishes the default row\'s two Performance placements by style', async () => {
  const { vt, app } = startApp()
  app.setStatus({
    model: 'deepseek/flash',
    cwd: '/home/x/proj',
    usage: {
      tokens: { input: 1200, output: 3400, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 8100, firstTokenMs: 2_600, tokensPerSec: 40 },
      turns: 2,
      steps: 5,
    },
  })
  const model = openDefault(vt, app)
  await vt.waitForRender()
  // Enter the DEFAULT stats row (Row 2): its duplicate performance
  // placements must be distinguishable through the existing style column
  // — same label, different Style (Latency vs Speed).
  vt.sendInput('\x1b[B') // Row 2
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  const rowEditor = view.split('\n').filter(line => line.includes('Performance'))
  assert.equal(rowEditor.length, 2, `two Performance placements must be listed:\n${view}`)
  assert.ok(rowEditor.some(line => line.includes('Latency')), `the latency placement must show its style:\n${view}`)
  assert.ok(rowEditor.some(line => line.includes('Speed')), `the speed placement must show its style:\n${view}`)
  // The draft kept both placements (the duplicate id is legal data).
  assert.equal(model.preview().rows[1]!.left.filter(ref => ref.id === 'performance').length, 2)
  app.stop()
})

test('the Item Editor edits style/tone; the picker renders live examples', async () => {
  const { vt, app } = startApp()
  app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // ↓ Row 2 (the context item lives in its right zone)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 2
  await vt.waitForRender()
  // Walk onto the context item (multi-format) and open the item editor.
  while (idAt(model) !== 'context') vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Style') && view.includes('Tone'), `the item editor menu missing:\n${view}`)
  assert.ok(view.includes('Hide in TSP'), `the visibility row missing:\n${view}`)
  assert.ok(view.includes('Advanced…'), `the advanced row missing:\n${view}`)
  assert.ok(view.includes('↑↓ Select · Enter Open · ←→ Change · Back [Esc]'), `item help missing:\n${view}`)
  const contextFormat = (): string | undefined =>
    model.preview().rows[1]!.right.find(ref => ref.id === 'context')!.format
  // ←→ cycles the style inline: full → bar (the definition default drops
  // the override) → percent.
  vt.sendInput('\x1b[C')
  await vt.waitForRender()
  assert.equal(contextFormat(), undefined)
  vt.sendInput('\x1b[C')
  await vt.waitForRender()
  assert.equal(contextFormat(), 'percent')
  // Enter opens the Style picker with live examples (it opens on the
  // CURRENT format: percent — the two ↓ presses below clamp on Full).
  vt.sendInput('\r')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Bar'), `the bar example missing:\n${view}`)
  assert.ok(view.includes('Percent'), `the percent example missing:\n${view}`)
  assert.ok(view.includes('Full'), `the full example missing:\n${view}`)
  // Walk to Full, apply.
  vt.sendInput('\x1b[B')
  vt.sendInput('\x1b[B')
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(contextFormat(), 'full')
  assert.equal(model.state().mode, 'item')
  app.stop()
})

test('the Item Editor exposes the universal Hide in TSP toggle with the id default', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  while (idAt(model) !== 'model') vt.sendInput('\x1b[B')
  vt.sendInput('\r') // → item editor
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Hide in TSP'), `the universal visibility row missing:\n${view}`)
  assert.ok(view.includes('On'), `model must default to Hide in TSP: On:\n${view}`)
  const modelRef = (): import('../../src/domain/footer/layout.ts').FooterItemRef =>
    model.preview().rows[0]!.left.find(ref => ref.id === 'model')!
  // Style → Tone → Hide in TSP, then Enter toggles in place (no sub-page).
  vt.sendInput('\x1b[B')
  vt.sendInput('\x1b[B')
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'item', 'Enter toggles in place')
  assert.equal(modelRef().hideInTsp, false, 'the default-On item stores the real false override')
  assert.equal(model.isDirty(), true, 'a non-default override is dirty')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Off'), `the toggled value must repaint:\n${view}`)
  // Toggle back: the default-equal value is omitted from the saved projection.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(modelRef().hideInTsp, undefined)
  assert.equal(model.isDirty(), false, 'returning to the id default is clean')
  app.stop()
})

test('the Advanced editor edits prefix inline and shows the values', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  while (idAt(model) !== 'model') vt.sendInput('\x1b[B')
  vt.sendInput('\r') // → item editor (model: Style, Tone, Hide in TSP, Advanced)
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // → Tone
  vt.sendInput('\x1b[B') // → Hide in TSP
  vt.sendInput('\x1b[B') // → Advanced…
  vt.sendInput('\r')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Prefix') && view.includes('Suffix'), `the advanced fields missing:\n${view}`)
  assert.ok(view.includes('Importance'), `importance row missing:\n${view}`)
  assert.ok(view.includes('Reset to default'), `reset row missing:\n${view}`)
  // Type a prefix and confirm.
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('PR')
  vt.sendInput('OD')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('PR'), `the edit buffer must render:\n${view}`)
  vt.sendInput('\r') // commit
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left.find(ref => ref.id === 'model')!.prefix, 'PROD')
  app.stop()
})

test('the Advanced page sanitizes hand-built prefix/suffix values too', async () => {
  const { vt, app } = startApp()
  // The Advanced page shows the ref's committed prefix/suffix (and seeds
  // the inline editor from them): a hand-built ref's control characters
  // must not paint through THIS page either, and a commit of the seeded
  // buffer must persist the STRIPPED value (the draft stays parseable).
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{
      left: [{ id: 'model', prefix: '\u001b]52;c;bWFsaWNpb3Vz\u0007P', suffix: 'S\u001b[2J' }],
      right: [],
    }],
  }, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('\r') // → item editor (single item; menu: Style, Tone, Hide in TSP, Advanced)
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // → Tone
  vt.sendInput('\x1b[B') // → Hide in TSP
  vt.sendInput('\x1b[B') // → Advanced…
  vt.sendInput('\r') // → the Advanced page
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(!view.includes('\u001b') && !view.includes('\u0007'), `the advanced page must sanitize the values:\n${view}`)
  assert.ok(view.includes('bWFsaWNpb3Vz'), `the readable residue stays visible:\n${view}`)
  // The inline editor seeds from the stripped value: commit unchanged.
  vt.sendInput('\r') // edit prefix
  await vt.waitForRender()
  vt.sendInput('\r') // commit the stripped seed
  await vt.waitForRender()
  const prefix = model.preview().rows[0]!.left[0]!.prefix!
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(prefix), `the committed prefix must be control-char free:\n${JSON.stringify(prefix)}`)
  app.stop()
})

test('the Add picker refuses a FULL row with an explicit hint (the parse cap)', async () => {
  const { vt, app } = startApp()
  // 32 items is the persisted-layout parser's per-row cap: the picker
  // must say WHY Enter no longer adds, and the model must not mutate.
  const row = Array.from({ length: 32 }, (_, index) => ({ id: `pad-${index}` }))
  const model = new FooterConfiguratorModel({ schemaVersion: 1, rows: [{ left: row, right: [] }] }, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('a') // → Add picker
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('(row is full — remove an item first)'), `the full-row hint must show:\n${view}`)
  vt.sendInput('\r') // Enter at the cap
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left.length, 32, `the cap refuses the 33rd item`)
  app.stop()
})

test('bracketed paste feeds the Add search (single chunk, markers included)', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('a') // → Add picker
  await vt.waitForRender()
  // A terminal wraps a paste between the 200~/201~ markers — the WHOLE
  // chunk is ESC-led, so the old "no ESC = printable" test dropped it.
  vt.sendInput('\x1b[200~cache\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'cache', `the pasted query must land:\n${model.state().addQuery}`)
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Cache hit'), `the pasted query must filter:\n${view}`)
  app.stop()
})

test('bracketed paste feeds the Advanced prefix editor', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  while (idAt(model) !== 'model') vt.sendInput('\x1b[B')
  vt.sendInput('\r') // → item editor
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // → Tone
  vt.sendInput('\x1b[B') // → Hide in TSP
  vt.sendInput('\x1b[B') // → Advanced…
  vt.sendInput('\r') // → the Advanced page
  await vt.waitForRender()
  vt.sendInput('\r') // edit prefix
  await vt.waitForRender()
  vt.sendInput('\x1b[200~PROD\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().editBuffer, 'PROD', `the paste must land in the buffer`)
  vt.sendInput('\r') // commit
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left.find(ref => ref.id === 'model')!.prefix, 'PROD')
  app.stop()
})

test('bracketed paste split across terminal chunks buffers until the end marker', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  // Start/content/end split across chunks (slow terminals deliver paste
  // in pieces). 'cach' filters to Cache hit (the definition catalog lists
  // every item; the substring still isolates the match).
  vt.sendInput('\x1b[200~c')
  await vt.waitForRender()
  vt.sendInput('ac')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, '', 'the buffered paste must not leak into the query mid-stream')
  vt.sendInput('h\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'cach', `the split paste must assemble:\n${model.state().addQuery}`)
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Cache hit'), `the assembled query must filter:\n${view}`)
  app.stop()
})

test('a bracketed-paste start marker split across chunks is recognized', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  // The start marker is split after ESC+[20; the first chunk must not leak
  // into the search and the second chunk must complete the protocol.
  vt.sendInput('\x1b[20')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, '')
  vt.sendInput('0~cach\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'cach')
  assert.ok(vt.getViewport().join('\n').includes('Cache hit'))
  app.stop()
})

test('a bracketed-paste start marker split exactly after ESC is recognized', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  // ESC is ambiguous until the next chunk: it must stay buffered long
  // enough to join the remainder of the bracketed-paste marker.
  vt.sendInput('\x1b')
  vt.sendInput('[200~cach\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'cach')
  assert.ok(vt.getViewport().join('\n').includes('Cache hit'))
  app.stop()
})

test('a paste start clears stale prefix state before later chunks arrive', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()

  // The malformed prefix before the start marker must not remain active while
  // the paste's content and end marker arrive in a later chunk.
  vt.sendInput('\x1b[20\x1b[200~')
  vt.sendInput('one\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'one')

  // Verify that the scanner can immediately accept another split paste and
  // ordinary text after the first paste completes.
  vt.sendInput('\x1b[200~two')
  vt.sendInput('\x1b[201~')
  vt.sendInput('tail')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'onetwotail')
  app.stop()
})

test('a real Escape before a new same-chunk paste is not discarded', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()

  // The first paste ends, then Escape and a second paste follow in the same
  // terminal chunk. Escape must clear the old query before the new paste lands.
  vt.sendInput('\x1b[200~one\x1b[201~\x1b\x1b[200~two\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'add')
  assert.equal(model.state().addQuery, 'two')
  app.stop()
})

test('recovery rescans a valid paste marker after rejected prefixes', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()

  // A longer rejected prefix must not swallow a complete marker in the next
  // chunk.
  vt.sendInput('\x1b[20')
  vt.sendInput('\x1b[200~cach\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'cach')

  // A rejected lone ESC is replayed before a fresh marker. The non-empty
  // query makes both effects observable: Escape clears it, then the marker
  // contributes the new paste text.
  vt.sendInput('seed')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  vt.sendInput('\x1b[200~hit\x1b[201~')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'add')
  assert.equal(model.state().addQuery, 'hit')
  app.stop()
})

test('a lone Escape is replayed as navigation after the paste-prefix timeout', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  vt.sendInput('cache')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, '', 'a standalone Escape must still clear the search')
  app.stop()
})

test('programmatic configurator close disposes a pending paste-prefix timer', async () => {
  const { vt, app } = startApp()
  const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
  const page = openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  vt.sendInput('cache')
  await vt.waitForRender()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    vt.sendInput('\x1b') // arm the ambiguous paste-prefix timer
    page.close()
    vi.advanceTimersByTime(30)
    assert.equal(model.state().addQuery, 'cache', 'closing must prevent stale Escape replay')
  } finally {
    vi.useRealTimers()
  }
  app.stop()
})

test('malformed paste prefixes preserve Escape, arrows, and following text', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  vt.sendInput('cache')
  await vt.waitForRender()

  // A prefix that never becomes 200~ must not consume a later Escape.
  vt.sendInput('\x1b[20')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, '', 'Escape must still clear the pending search')

  // The malformed prefix must not consume a complete arrow sequence either.
  vt.sendInput('\x1b[20')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(model.state().pickerIndex, 1, 'the arrow must still move the picker')

  vt.sendInput('\x1b[20')
  vt.sendInput('x')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'x', 'ordinary input after the prefix must survive')
  app.stop()
})

test('CSI-u encoded printables type into the Add search and the prefix', async () => {
  const { vt, app } = startApp()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('a')
  await vt.waitForRender()
  // Kitty flag 1 sends CSI-u for ALL keys — including plain printables.
  // '\x1b[97u' is 'a'; '\x1b[97:65;2u' is shift+a ('A' via the shifted
  // keycode). Both contain ESC: the old contains-ESC check dropped them.
  vt.sendInput('\x1b[97u')
  await vt.waitForRender()
  vt.sendInput('\x1b[97:65;2u')
  await vt.waitForRender()
  assert.equal(model.state().addQuery, 'aA', `the CSI-u printables must land:\n${JSON.stringify(model.state().addQuery)}`)
  vt.sendInput('\x1b') // clear the query
  await vt.waitForRender()
  vt.sendInput('\x1b') // back to the row
  await vt.waitForRender()
  // modifyOtherKeys shape in the prefix editor.
  while (idAt(model) !== 'model') vt.sendInput('\x1b[B')
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // → Tone
  vt.sendInput('\x1b[B') // → Hide in TSP
  vt.sendInput('\x1b[B') // → Advanced…
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('\r') // edit prefix
  await vt.waitForRender()
  vt.sendInput('\x1b[27;2;80~') // modifyOtherKeys shift+P → 'P'
  await vt.waitForRender()
  assert.equal(model.state().editBuffer, 'P', `the modifyOtherKeys printable must land`)
  vt.sendInput('\r') // commit
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left.find(ref => ref.id === 'model')!.prefix, 'P')
  app.stop()
})

test('resizing the terminal LARGER after opening does not clip the configurator', async () => {
  // The overlay's maxHeight used to be a NUMBER captured at open time:
  // opening at 40x10 clamped it to 10 rows forever, so growing to 80x40
  // let the panel re-budget itself (it thinks the active item is in its
  // viewport) while the overlay hard-cut the output to 10 rows — slicing
  // off the editable body, the preview tail and the bottom border.
  // maxHeight is a live '100%' now.
  const { vt, app } = startApp(40, 10)
  app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
  openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  for (let i = 0; i < 32; i += 1) vt.sendInput('\x1b[B') // → the last item
  await vt.waitForRender()
  vt.resize(80, 40)
  await vt.waitForRender()
  const view = vt.getViewport()
  const text = view.join('\n')
  assert.match(view[view.length - 1]!, /Back \[Esc\]|A Add/u,
    `the ONE Action Bar must remain the last physical row after the resize:\n${text}`)
  assert.ok(text.includes('Extension items'), `the active item must be visible after the resize:\n${text}`)
  assert.ok(text.includes('Preview'), `the preview must stay visible after the resize (80x40):\n${text}`)
  app.stop()
})

test('a legal-but-unlisted persisted tone displays as ITSELF (never Auto)', async () => {
  // The parser accepts all 12 semantic tones; the picker deliberately
  // exposes 8. A hand-written `tone: textStrong` must not collapse into
  // the 'Auto' display (the old fallback) — and applying the picker's
  // own current row must not silently DELETE the persisted token.
  const { vt, app } = startApp()
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{ left: [{ id: 'model', tone: 'textStrong' }], right: [] }],
  }, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('\r') // → item editor (model: Style, Tone, Advanced)
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // → Tone
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Strong'), `the persisted token must display as itself:\n${view}`)
  assert.ok(!view.includes('Auto'), `the unlisted tone must not display as Auto:\n${view}`)
  // Enter opens the tone picker ON the persisted token (marked current):
  // applying its own row keeps the token.
  vt.sendInput('\r')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Strong  (current)'), `the picker must list and mark the persisted token:\n${view}`)
  vt.sendInput('\r') // apply the highlighted (persisted) choice
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left.find(ref => ref.id === 'model')!.tone, 'textStrong',
    'applying the persisted token\'s own row must keep the token')
  // The inline ←→ cycle includes the unlisted token: ← from Strong wraps
  // to the last LISTED tone (Error).
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  assert.equal(model.preview().rows[0]!.left.find(ref => ref.id === 'model')!.tone, 'error',
    'cycling ← from the unlisted token wraps to the last listed one')
  app.stop()
})

test('the preview and the help NEVER scroll away (the fixed shell)', async () => {
  const { vt, app } = startApp(100, 24)
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  // Walk the cursor to the LAST item of the row (the body scrolls; the
  // shell must not).
  for (let i = 0; i < 32; i += 1) vt.sendInput('\x1b[B')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Preview'), `the preview must not scroll away:\n${view}`)
  assert.ok(view.includes('Back [Esc]'), `the contextual help must not scroll away:\n${view}`)
  assert.ok(view.includes('A Add'), `the help head must stay visible:\n${view}`)
  app.stop()
})

test('an UNKNOWN item id renders its label SANITIZED (control chars never reach the panel)', async () => {
  const { vt, app } = startApp()
  // The model carries a ref whose id is NOT in the registry (an unloaded
  // plugin) and contains MULTIPLE terminal control characters: the raw id
  // must never reach the panel (the parser rejects such ids in layouts —
  // this is the defense-in-depth layer for any other id source).
  const malicious = 'ext:gone/\u001b]52;c;bWFsaWNpb3Vz\u0007\u001b[2J'
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{ left: [{ id: malicious }], right: [] }],
  }, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1 (the unknown id is listed there)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('\u001b'), `an ESC must never reach the panel:\n${view}`)
  assert.ok(!view.includes('\u0007'), `a BEL must never reach the panel:\n${view}`)
  assert.ok(view.includes('ext:gone/'), `the sanitized label must still show the id text:\n${view}`)
  app.stop()
})

test('KNOWN-item ref fields are sanitized too (prefix/suffix/format display boundaries)', async () => {
  const { vt, app } = startApp()
  // The item must actually RENDER in the preview (a model badge needs a
  // model in the snapshot).
  app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
  // The parser rejects control characters in ids/prefix/suffix but
  // ACCEPTS unknown format strings, and the model accepts any
  // FooterLayoutV1 — the panel is the last display boundary, so a
  // hand-built ref must not paint ESC/OSC sequences through the style
  // column, the item preview or the pickers.
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{
      left: [{
        id: 'model',
        prefix: 'P\u001b]52;c;bWFsaWNpb3Vz\u0007',
        suffix: 'S\u001b[2J',
        format: 'ba\u001bdge',
      }],
      right: [],
    }],
  }, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1 (the style column shows the format)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(!view.includes('\u001b'), `an ESC must never reach the row page:\n${view}`)
  assert.ok(!view.includes('\u0007'), `a BEL must never reach the row page:\n${view}`)
  assert.ok(view.includes('Badge'), `the sanitized style keeps its readable text:\n${view}`)
  // The item editor's preview renders the DECORATED item (prefix/suffix
  // applied): the same strip must hold there.
  vt.sendInput('\r')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('\u001b') && !view.includes('\u0007'), `the item pages must sanitize the decoration too:\n${view}`)
  assert.ok(view.includes('bWFsaWNpb3Vz'), `the readable prefix residue stays visible:\n${view}`)
  app.stop()
})

test('a definition that ECHOES the ref format cannot paint control sequences (span strip)', async () => {
  const { vt, app } = startApp()
  app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
  // The parser ACCEPTS unknown format strings and a definition receives
  // the ref verbatim: a hostile (or merely buggy) definition that echoes
  // ref.format into its span text must not paint ESC/OSC into the item
  // preview or the style examples — the display boundary strips every
  // span's text.
  const registry = app.getFooterItemRegistry()
  registry.register({
    id: 'echo',
    label: 'Echo',
    description: 'echoes the format into its span',
    defaultZone: 'left',
    defaultImportance: 50,
    formats: ['plain', 'ba\u001bdge'],
    defaultFormat: 'plain',
    render(_snapshot, ref) {
      return { spans: [{ text: `fmt=${ref.format ?? 'plain'}` }] }
    },
  })
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{ left: [{ id: 'echo', format: 'ba\u001bdge' }], right: [] }],
  }, registry)
  openPage(vt, app, {
    model,
    registry,
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1 (single item)
  await vt.waitForRender()
  vt.sendInput('\r') // → the item editor (the preview renders the echo)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('\u001b'), `a format echoed into a span must be stripped:\n${view}`)
  assert.ok(view.includes('fmt=badge'), `the sanitized echo keeps its readable text:\n${view}`)
  app.stop()
})

test('the whole-footer composer preview is sanitized too (SGR survives, OSC/CSI stripped)', async () => {
  // The rows/row/add pages compose the preview through the REAL
  // FooterComposer. A hand-built draft can carry prefix/suffix fields the
  // persisted-layout parser would have rejected: the composed lines must
  // pass the command mode's sanitize boundary — legitimate SGR styling
  // survives, OSC/CSI/C0 never reaches the panel. The assertion inspects
  // the PANEL RENDER output directly (not the terminal viewport).
  const { FooterConfiguratorPanel } = await import('../../src/tui/footer/configurator.ts')
  const { FooterComposer } = await import('../../src/tui/footer/composer.ts')
  const { createBuiltinFooterRegistry } = await import('../../src/tui/footer/builtin-items.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const { vt, app } = startApp(100, 30)
  app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{
      left: [{ id: 'model', prefix: '\u001b]52;c;bWFsaWNpb3Vz\u0007P', suffix: 'S\u001b[2J\u001b[?25h' }],
      right: [],
    }],
  }, app.getFooterItemRegistry())
  const panel = new FooterConfiguratorPanel({
    model,
    registry: app.getFooterItemRegistry(),
    snapshot: () => (app as unknown as { statusStore: { snapshot(): StatusSnapshot } }).statusStore.snapshot(),
    composer: new FooterComposer(createBuiltinFooterRegistry()),
    taskBrowserAvailable: () => true,
    extensionFooterText: () => '',
    maxVisible: () => 100,
    onSave: () => {},
    onCancel: () => {},
  })
  const rendered = panel.render(100).join('\n')
  const rowsIdentity = panel.gestureIdentity()
  model.activate()
  assert.notEqual(panel.gestureIdentity(), rowsIdentity,
    'entering a row changes the page gesture identity')
  assert.ok(!rendered.includes('\u0007'), `a BEL must never reach the panel:\n${rendered}`)
  assert.ok(!rendered.includes('\u001b]52'), `an OSC 52 clipboard write must never reach the panel:\n${rendered}`)
  assert.ok(!rendered.includes('\u001b[2J'), `a CSI screen clear must never reach the panel:\n${rendered}`)
  assert.ok(!rendered.includes('\u001b[?25h'), `a CSI cursor show must never reach the panel:\n${rendered}`)
  assert.ok(rendered.includes('[deepseek/flash]'), `the item must still render (sanitized):\n${rendered}`)
  app.stop()
})

test('the preview context is LIVE: an extension segment update while open shows up', async () => {
  // The panel receives GETTERS for the task-browser gate and the
  // extension footer text: a change while the panel is open must be
  // reflected on the next render.
  let extensionText = ''
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  // Avoid the real extension host: drive the panel directly with getters.
  const { FooterConfiguratorPanel } = await import('../../src/tui/footer/configurator.ts')
  const { FooterComposer } = await import('../../src/tui/footer/composer.ts')
  const { createBuiltinFooterRegistry } = await import('../../src/tui/footer/builtin-items.ts')
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{ left: [{ id: 'ext:*' }], right: [] }],
  }, app.getFooterItemRegistry())
  const panel = new FooterConfiguratorPanel({
    model,
    registry: app.getFooterItemRegistry(),
    snapshot: () => {
      const snap = (app as unknown as { statusStore: { snapshot(): { context?: unknown } & Record<string, unknown> } }).statusStore.snapshot() as { context?: unknown } & Record<string, unknown>
      return { ...snap, view: { subject: { kind: 'main' } } } as never
    },
    composer: new FooterComposer(createBuiltinFooterRegistry()),
    taskBrowserAvailable: () => true,
    extensionFooterText: () => extensionText,
    maxVisible: () => 100,
    onSave: () => {},
    onCancel: () => {},
  })
  const renderAll = (): string => panel.render(100).join('\n')
  assert.ok(!renderAll().includes('fresh-segment'), 'no extension text yet')
  // The extension host updates while the panel is open (a replace()).
  extensionText = 'fresh-segment'
  assert.ok(renderAll().includes('fresh-segment'), `the live getter must show the update`)
  app.stop()
})

test('the preview task-browser getter is LIVE: a draft typed under the panel updates the hint', async () => {
  let taskBrowserAvailable = true
  const { FooterConfiguratorPanel } = await import('../../src/tui/footer/configurator.ts')
  const { FooterComposer } = await import('../../src/tui/footer/composer.ts')
  const { createBuiltinFooterRegistry } = await import('../../src/tui/footer/builtin-items.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  const model = new FooterConfiguratorModel({
    schemaVersion: 1,
    rows: [{ left: [{ id: 'tasks' }], right: [] }],
  }, app.getFooterItemRegistry())
  const panel = new FooterConfiguratorPanel({
    model,
    registry: app.getFooterItemRegistry(),
    snapshot: () => {
      const snap = (app as unknown as { statusStore: { snapshot(): { activity?: { taskCount: number } } & Record<string, unknown> } }).statusStore.snapshot() as { activity?: { taskCount: number } } & Record<string, unknown>
      return { ...snap, view: { subject: { kind: 'main' } }, activity: { taskCount: 1 } } as never
    },
    composer: new FooterComposer(createBuiltinFooterRegistry()),
    taskBrowserAvailable: () => taskBrowserAvailable,
    extensionFooterText: () => '',
    maxVisible: () => 100,
    onSave: () => {},
    onCancel: () => {},
  })
  // The tasks badge advertises the ↓ browser ONLY while the routing gate
  // holds (the empty visible prompt editor) — the getter must be LIVE.
  assert.ok(panel.render(100).join('\n').includes('↓ view'), 'the available hint must show')
  taskBrowserAvailable = false
  assert.ok(!panel.render(100).join('\n').includes('↓ view'), 'an unavailable browser must drop the hint')
  app.stop()
})

for (const rows of [1, 2, 3, 4, 6, 40]) {
  test(`the configurator keeps ONE Action Bar on the last physical row (${rows}-row terminal)`, async () => {
    const { vt, app } = startApp(100, rows)
    openDefault(vt, app)
    await vt.waitForRender()
    const view = vt.getViewport()
    assert.ok(view[rows - 1]?.includes('Close [Esc]'),
      `the ONE Action Bar must be the last physical row at ${rows} rows:\n${view.join('\n')}`)
    assert.ok(!view.some(line => line.includes('╭') || line.includes('╰')),
      `the page paints no overlay Frame chrome at ${rows} rows:\n${view.join('\n')}`)
    if (rows >= 2) {
      assert.ok(view.slice(0, rows - 1).some(line => line.includes('Row 1') || line.includes('Select row to edit')),
        `at least one real body row must paint above the bar at ${rows} rows:\n${view.join('\n')}`)
    }
    app.stop()
  })
}

for (const cols of [40, 80, 120]) {
  for (const rows of [10, 24, 40]) {
    test(`the ONE Action Bar holds at ${cols}x${rows}: preview may yield, the bar may not`, async () => {
      const { vt, app } = startApp(cols, rows)
      app.setStatus({ model: 'deepseek/flash', cwd: '/home/x/proj' })
      openDefault(vt, app)
      await vt.waitForRender()
      // Enter Row 1 and walk the cursor to the LAST item: the body windows
      // around it while the ONE bar stays on the physical last row.
      vt.sendInput('\r')
      await vt.waitForRender()
      for (let i = 0; i < 32; i += 1) vt.sendInput('\x1b[B')
      await vt.waitForRender()
      const view = vt.getViewport()
      const text = view.join('\n')
      assert.ok(view[rows - 1]?.includes('Back [Esc]'),
        `the ONE Action Bar must be the last physical row at ${cols}x${rows}:\n${text}`)
      // THE key guarantee: the EDITABLE body survives — the cursor's item
      // (the last one: Display) must be on screen, never eaten by a preview.
      assert.ok(text.includes('Display'), `the active item must stay visible at ${cols}x${rows}:\n${text}`)
      assert.ok(!view.some(line => line.includes('╭') || line.includes('╰')),
        `no overlay Frame chrome at ${cols}x${rows}:\n${text}`)
      assert.ok(view.every(line => visibleWidth(line) <= cols),
        `no line may overflow the terminal at ${cols}x${rows}:\n${text}`)
      app.stop()
    })
  }
}

test('a 4-physical-row preview cannot eat the editable body (10-row terminal)', async () => {
  // The footer composer legally wraps a status row into up to 4 physical
  // rows: with the OLD shell-wins budget a 10-row terminal could spend
  // its entire budget on title/help/preview and show ZERO editable rows.
  // A very long model id forces the deterministic 4-row wrap.
  const { vt, app } = startApp(40, 10)
  app.setStatus({ model: `a-very-long-model-name/${'x'.repeat(120)}`, cwd: '/home/x/proj' })
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  for (let i = 0; i < 32; i += 1) vt.sendInput('\x1b[B') // → the last item
  await vt.waitForRender()
  const view = vt.getViewport()
  const text = view.join('\n')
  assert.ok(text.includes('Enter Edit') || text.includes('A Add'), `the row-mode bar must stay visible:\n${text}`)
  assert.ok(text.includes('Preview'), `the preview must stay visible:\n${text}`)
  assert.ok(text.includes('Display'), `the ACTIVE item must stay visible (the body must never be eaten):\n${text}`)
  app.stop()
})

/* ─── PR E: explicit save flow + unsaved-exit guard ──────────────────── */

function waitForPageClosed(vt: VirtualTerminal): Promise<void> {
  return waitForFrame(() => vt.getViewport().join('\n'), frame => frame.includes('PAGE CLOSED'), () => vt.waitForRender())
}

function openWith(
  vt: VirtualTerminal,
  app: TuiApp,
  hooks: { onSave?: () => void | Promise<void>; onCancel?: () => void } = {},
): FooterConfiguratorModel {
  const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
  openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: hooks.onSave ?? (() => {}),
    onCancel: hooks.onCancel ?? (() => {}),
  })
  return model
}

/** Enter the row, remove the first item, walk back: a reliably dirty draft
 * sitting on the Row Selector. */
async function makeDirty(vt: VirtualTerminal): Promise<void> {
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput(' ') // remove the cursor's item
  await vt.waitForRender()
  vt.sendInput('\x1b') // → selector (dirty)
  await vt.waitForRender()
}

test('the selector advertises Save changes with Unsaved / No changes', async () => {
  const { vt, app } = startApp()
  openWith(vt, app)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Save changes'), `the save action missing:\n${view}`)
  assert.ok(view.includes('No changes'), `the clean status missing:\n${view}`)
  await makeDirty(vt)
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Unsaved'), `the dirty status missing:\n${view}`)
  app.stop()
})

test('Enter on Save changes saves and closes the configurator', async () => {
  const { vt, app } = startApp()
  let saved = 0
  let cancelled = 0
  openWith(vt, app, { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('\x1b[B') // ↓ Row 2
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // ↓ Save changes
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitForPageClosed(vt)
  assert.equal(saved, 1, 'Enter on the Save action saves')
  assert.equal(cancelled, 0)
  const view = vt.getViewport().join('\n')
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'a successful save closes the page')
  app.stop()
})

test('dirty Esc opens the exit guard; Esc there keeps editing', async () => {
  const { vt, app } = startApp()
  let cancelled = 0
  openWith(vt, app, { onCancel: () => { cancelled += 1 } })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Save changes before exiting?'), `the guard missing:\n${view}`)
  assert.ok(view.includes('Save & Exit') && view.includes('Discard & Exit') && view.includes('Keep Editing'),
    `the three actions missing:\n${view}`)
  assert.equal(cancelled, 0, 'the guard must not close')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Select row to edit'), 'Esc in the guard keeps editing')
  assert.ok(view.includes('Unsaved'), 'the draft stays dirty')
  assert.equal(cancelled, 0)
  app.stop()
})

test('Save & Exit saves; Discard & Exit closes without saving', async () => {
  // Save & Exit.
  {
    const { vt, app } = startApp()
    let saved = 0
    let cancelled = 0
    openWith(vt, app, { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } })
    await vt.waitForRender()
    await makeDirty(vt)
    vt.sendInput('\x1b')
    await vt.waitForRender()
    vt.sendInput('\r') // Save & Exit (cursor 0)
    await waitForPageClosed(vt)
    assert.equal(saved, 1)
    assert.equal(cancelled, 0)
    assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'the page closed after success')
    app.dispose()
  }
  // Discard & Exit.
  {
    const { vt, app } = startApp()
    let saved = 0
    let cancelled = 0
    openWith(vt, app, { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } })
    await vt.waitForRender()
    await makeDirty(vt)
    vt.sendInput('\x1b')
    await vt.waitForRender()
    vt.sendInput('\x1b[B') // → Discard & Exit
    await vt.waitForRender()
    vt.sendInput('\r')
    await waitForPageClosed(vt)
    assert.equal(saved, 0, 'discard never persists')
    assert.equal(cancelled, 1, 'discard closes via onCancel')
    assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'the page closed')
    app.stop()
  }
})

test('Keep Editing returns to the selector with the draft intact', async () => {
  const { vt, app } = startApp()
  let saved = 0
  let cancelled = 0
  const model = openWith(vt, app, { onSave: () => { saved += 1 }, onCancel: () => { cancelled += 1 } })
  await vt.waitForRender()
  await makeDirty(vt)
  const draftBefore = JSON.stringify(model.preview())
  vt.sendInput('\x1b')
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // → Keep Editing
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Select row to edit'), 'back on the selector')
  assert.equal(saved, 0)
  assert.equal(cancelled, 0)
  assert.equal(JSON.stringify(model.preview()), draftBefore, 'the draft is untouched')
  app.stop()
})

test('a failed save keeps the configurator open with the draft dirty', async () => {
  const { vt, app } = startApp()
  let attempts = 0
  let cancelled = 0
  let fail = true
  const model = openWith(vt, app, {
    onSave: async () => {
      attempts += 1
      if (fail) throw new Error('write failed')
    },
    onCancel: () => { cancelled += 1 },
  })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('s')
  await vi.waitFor(() => { assert.equal(attempts, 1); assert.equal(model.state().saving, false) })
  await vt.waitForRender()
  assert.equal(attempts, 1)
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Unsaved'), `a failed save keeps the dirty selector open:\n${view}`)
  assert.ok(view.includes('Unsaved'), 'the draft stays dirty')
  assert.ok(view.includes('Save failed: write failed'), `a failed save surfaces the rejection:\n${view}`)
  // The retry succeeds.
  fail = false
  vt.sendInput('s')
  await waitForPageClosed(vt)
  assert.equal(attempts, 2)
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'the successful retry closes')
  assert.equal(cancelled, 0)
  app.stop()
})

test('a failed Save & Exit keeps the exit guard open with the error painted', async () => {
  const { vt, app } = startApp()
  let attempts = 0
  let cancelled = 0
  const model = openWith(vt, app, {
    onSave: async () => {
      attempts += 1
      throw new Error('disk full')
    },
    onCancel: () => { cancelled += 1 },
  })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Save changes before exiting?'))
  vt.sendInput('\r')
  await vi.waitFor(() => { assert.equal(attempts, 1); assert.equal(model.state().saving, false) })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Save changes before exiting?'), `the exit guard stays open:\n${view}`)
  assert.ok(view.includes('Save failed: disk full'), `the rejection is visible in the guard:\n${view}`)
  assert.equal(cancelled, 0, 'a rejected save never closes the page')
  app.stop()
})

test('a save in flight refuses duplicate saves and Esc-close', async () => {
  const { vt, app } = startApp()
  let attempts = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const model = openWith(vt, app, { onSave: () => { attempts += 1; return gate } })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('s')
  await vi.waitFor(() => assert.equal(attempts, 1))
  vt.sendInput('s') // duplicate — refused by the saving guard
  await vt.waitForRender()
  vt.sendInput('\x1b') // must not close mid-save either
  await vt.waitForRender()
  assert.equal(attempts, 1, 'only one persistence call')
  assert.equal(model.state().saving, true)
  assert.doesNotMatch(vt.getViewport().join('\n'), /PAGE CLOSED/)
  release?.()
  await waitForPageClosed(vt)
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'the gated save still closes on success')
  app.stop()
})

test('the exit guard keeps all three actions visible at 40x10', async () => {
  const { vt, app } = startApp(40, 10)
  let cancelled = 0
  openWith(vt, app, { onCancel: () => { cancelled += 1 } })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Save changes before exiting?'), `the question must be visible:\n${view}`)
  assert.ok(view.includes('Save & Exit'), `Save & Exit must be visible:\n${view}`)
  assert.ok(view.includes('Discard & Exit'), `Discard & Exit must be visible:\n${view}`)
  assert.ok(view.includes('Keep Editing'), `Keep Editing must be visible:\n${view}`)
  assert.ok(view.includes('Keep editing [Esc]'), 'the exit guard bar must be painted')
  assert.equal(cancelled, 0)
  app.stop()
})

test('a clean draft closes WITHOUT persisting (Save changes / S)', async () => {
  const { vt, app } = startApp()
  let saved = 0
  let closed = 0
  openWith(vt, app, { onSave: () => { saved += 1 }, onCancel: () => { closed += 1 } })
  await vt.waitForRender()
  // ↓ ↓ lands on Save changes. Enter with NOTHING edited must close
  // without a save (plan §12: skip the meaningless settings replace — an
  // idle save must never flip the active default/compact footer to
  // custom).
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')
  await waitForPageClosed(vt)
  assert.equal(saved, 0, 'a clean save must not persist')
  assert.equal(closed, 1, 'the configurator closed as the save outcome')
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'))
  app.stop()
})

test('S on a clean draft closes without persisting', async () => {
  const { vt, app } = startApp()
  let saved = 0
  let closed = 0
  openWith(vt, app, { onSave: () => { saved += 1 }, onCancel: () => { closed += 1 } })
  await vt.waitForRender()
  vt.sendInput('s')
  await waitForPageClosed(vt)
  assert.equal(saved, 0, 'the clean S shortcut must not persist')
  assert.equal(closed, 1)
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'))
  app.stop()
})

test('a bar-only Footer grant shows the frozen save, never a back verb it refuses', async () => {
  const { vt, app } = startApp(100, 20)
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  openPage(vt, app, {
    model: new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry()),
    registry: app.getFooterItemRegistry(),
    onSave: () => gate,
    onCancel: () => {},
  })
  await vt.waitForRender()
  await makeDirty(vt)
  // `requestSave` marks the model saving SYNCHRONOUSLY, so the very next frame
  // already shows the frozen bar; the write stays held on the gate.
  vt.sendInput('s')
  vt.resize(100, 1) // bar-only while the write is still held
  await vt.waitForRender()
  const bar = vt.getViewport()[0] ?? ''
  assert.match(bar, /Saving…/u, `a held save outranks the bar-only wording: ${bar}`)
  assert.doesNotMatch(bar, /← Back|Close \[Esc\]|Back \[Esc\]/u,
    `the frozen frame must not advertise a refused back verb: ${bar}`)
  release?.()
  vt.resize(100, 20)
  await vt.waitForRender()
  app.stop()
})

test('a bar-only Footer grant advertises and accepts ← as the root back verb', async () => {
  const { vt, app } = startApp(100, 1)
  let cancelled = 0
  openPage(vt, app, {
    model: new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry()),
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => { cancelled += 1 },
  })
  await vt.waitForRender()
  const bar = vt.getViewport()[0] ?? ''
  assert.match(bar, /← Back/u, `the bar-only root advertises the accepted ← verb: ${bar}`)
  assert.match(bar, /Close \[Esc\]/u, `the bar-only root keeps the Esc verb: ${bar}`)
  assert.doesNotMatch(bar, /S Done|Enter Open/u, `no hidden save/open verb is advertised: ${bar}`)
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  assert.equal(cancelled, 1, '← on the bar-only Row Selector closes back to the source row')
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'the page really closed')
  app.stop()
})

test('a bar-only Footer grant refuses ← inside a sub-page (it is not the root)', async () => {
  const { vt, app } = startApp(100, 10)
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // Edit Row 1
  await vt.waitForRender()
  vt.resize(100, 1)
  await vt.waitForRender()
  const bar = vt.getViewport()[0] ?? ''
  assert.match(bar, /Back \[Esc\]/u, `the sub-page bar keeps only Esc: ${bar}`)
  assert.doesNotMatch(bar, /← Back/u, 'a sub-page never advertises the root back verb')
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row', '← on a bar-only sub-page cannot act on an invisible item')
  app.stop()
})

test('closing during an in-flight save leaves the disposed page untouched (no unhandled rejection)', async () => {
  const { vt, app } = startApp(100, 30)
  let attempts = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const page = openPage(vt, app, {
    model: new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry()),
    registry: app.getFooterItemRegistry(),
    onSave: () => { attempts += 1; return gate },
    onCancel: () => {},
  })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('s')
  await vi.waitFor(() => assert.equal(attempts, 1))
  page.close() // e.g. a session switch disposes the page mid-write
  release?.()
  // One event-loop turn drains the save promise's reaction microtasks.
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(page.panel.isDisposed(), true)
  assert.equal(page.model.state().saving, true, 'a late success settlement does not mutate the disposed page model')
  app.stop()
})

test('a save rejection settling after disposal writes no error and requests no repaint', async () => {
  const { vt, app } = startApp(100, 30)
  let attempts = 0
  let rejectSave!: (error: Error) => void
  const gate = new Promise<void>((_, reject) => { rejectSave = reject })
  const page = openPage(vt, app, {
    model: new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry()),
    registry: app.getFooterItemRegistry(),
    onSave: () => { attempts += 1; return gate },
    onCancel: () => {},
  })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('s')
  await vi.waitFor(() => assert.equal(attempts, 1))
  page.close()
  const originalRequestRender = app.requestRender
  let repaints = 0
  app.requestRender = () => { repaints += 1 }
  try {
    rejectSave(new Error('write failed'))
    // One event-loop turn drains the save promise's reaction microtasks.
    await new Promise<void>(resolve => { setImmediate(resolve) })
    assert.equal(page.panel.isDisposed(), true)
    assert.equal(page.model.state().saving, true, 'a late failure does not mutate the disposed page model')
    assert.equal(repaints, 0, 'a late failure never requests a repaint')
  } finally {
    app.requestRender = originalRequestRender
  }
  app.stop()
})

test('the Save row stays visible at 40x10 and Saving… survives a resize', async () => {
  const { vt, app } = startApp(40, 10)
  let attempts = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  openWith(vt, app, { onSave: () => { attempts += 1; return gate } })
  await vt.waitForRender()
  await makeDirty(vt)
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Save changes'), `the save action must be visible at 40x10:\n${view}`)
  assert.ok(view.includes('Unsaved'), `the dirty status must be visible at 40x10:\n${view}`)
  vt.sendInput('s')
  await vi.waitFor(() => assert.equal(attempts, 1))
  vt.resize(80, 24)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Saving…'), `Saving… must survive a resize mid-save:\n${view}`)
  release?.()
  await waitForPageClosed(vt)
  assert.ok(vt.getViewport().join('\n').includes('PAGE CLOSED'), 'the released save closes on success')
  app.stop()
})
// ── PR D: custom command item UI ─────────────────────────────────────────

/** Open the configurator with a draft catalog whose value source mirrors
 * the real /footer wiring (commands.ts): the committed cache shows ONLY
 * while the draft definition is unchanged, the dim [command] placeholder
 * otherwise. */
function openWithCommand(
  vt: VirtualTerminal,
  app: TuiApp,
  committed: readonly import('../../src/domain/footer/custom-items.ts').FooterCustomItemSettings[],
  draft?: import('../../src/tui/footer/custom-item-catalog.ts').FooterCustomItemCatalog,
): void {
  const registry = new FooterItemRegistry(app.getFooterItemRegistry())
  const customItems = draft ?? new FooterCustomItemCatalog(committed)
  customItems.setCommandValueSource({
    value: (id) => {
      const d = customItems.get(id)
      if (d === undefined || d.kind !== 'command') return undefined
      const c = committed.find(item => item.id === id)
      if (c === undefined || !sameFooterCustomItem(d, c)) return { kind: 'placeholder' }
      const text = app.getFooterCommandItemValue(id)
      return text === undefined ? { kind: 'placeholder' } : { kind: 'value', text }
    },
  })
  registry.setCustomSource(customItems)
  const model = new FooterConfiguratorModel(
    { schemaVersion: 1, rows: [{ left: [{ id: 'user:clock' }], right: [] }] },
    registry,
    customItems,
  )
  openPage(vt, app, {
    model,
    registry,
    composer: new FooterComposer(registry),
    onSave: () => {},
    onCancel: () => {},
  })
}

test('the Add picker offers Create Custom Command and the flow creates + previews it', async () => {
  const { vt, app } = startApp()
  openWithCommand(vt, app, [])
  await vt.waitForRender()
  vt.sendInput('\r') // row
  vt.sendInput('a') // add
  vt.sendInput('no-match')
  await vt.waitForRender()
  const addView = vt.getViewport().join('\n')
  assert.ok(addView.includes('+ Create Custom Text'), `the text create action must stay:\n${addView}`)
  assert.ok(addView.includes('+ Create Custom Command'), `the command create action must appear:\n${addView}`)
  assert.ok(addView.includes('Create a user-defined static footer item.'))
  vt.sendInput('\x1b[B') // down: Create Custom Command
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Create a user-defined command item.'))
  vt.sendInput('\r') // create-name
  vt.sendInput('Clock')
  vt.sendInput('\r') // create-command
  vt.sendInput('date +%H:%M')
  vt.sendInput('\r') // create-refresh (opens on the 5s default)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Refresh'))
  vt.sendInput('\r') // create-timeout (opens on the 300ms default)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Timeout'))
  vt.sendInput('\r') // create-tone
  vt.sendInput('\r') // create with Auto
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Clock'), `the created item must appear in the row:\n${view}`)
  assert.ok(view.includes('[command]'), `the draft command preview must show the dim placeholder:\n${view}`)
  app.stop()
})

test('the item editor exposes Command/Refresh/Timeout for a command item', async () => {
  const { vt, app } = startApp()
  openWithCommand(vt, app, [{ schemaVersion: 1 as const, id: 'user:clock', kind: 'command' as const, command: 'date +%H:%M' }])
  await vt.waitForRender()
  vt.sendInput('\r') // row
  vt.sendInput('\r') // item
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Command'), `the command editor entry missing:\n${view}`)
  assert.ok(view.includes('Refresh'), `the refresh entry missing:\n${view}`)
  assert.ok(view.includes('Timeout'), `the timeout entry missing:\n${view}`)
  assert.ok(view.includes('Default tone'), `the definition tone entry missing:\n${view}`)
  assert.ok(view.includes('Rename definition'), `the rename entry missing:\n${view}`)
  assert.ok(view.includes('Delete definition'), `the delete entry missing:\n${view}`)
  app.stop()
})

test('the preview shows the dim [command] placeholder for a draft and the committed cache when unchanged', async () => {
  const { vt, app } = startApp()
  const committed = [{ schemaVersion: 1 as const, id: 'user:clock', kind: 'command' as const, command: 'date +%H:%M' }]
  openWithCommand(vt, app, committed)
  await vt.waitForRender()
  // No committed cache yet: the row preview shows the placeholder.
  assert.ok(vt.getViewport().join('\n').includes('[command]'), 'the draft preview must show the placeholder')
  // The runtime commits a cache: the unchanged draft now shows the value.
  app.setFooterCommandItemValue('user:clock', '14:30')
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('14:30'), `the committed cache must preview:\n${view}`)
  assert.ok(!view.includes('[command]'), 'the placeholder must disappear once the cache exists')
  app.stop()
})

test('a modified draft command never shows the old committed cache', async () => {
  const { vt, app } = startApp()
  const committed = [{ schemaVersion: 1 as const, id: 'user:clock', kind: 'command' as const, command: 'date +%H:%M' }]
  const draft = new FooterCustomItemCatalog(committed)
  openWithCommand(vt, app, committed, draft)
  app.setFooterCommandItemValue('user:clock', '14:30')
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('14:30'))
  // Edit the command in the draft: the preview must fall back to the
  // placeholder — never pretend the old cache is the new command's result.
  vt.sendInput('\r') // row
  vt.sendInput('\r') // item
  vt.sendInput('\r') // Command editor
  vt.sendInput('!')
  vt.sendInput('\r') // commit
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('[command]'), `a modified draft must show the placeholder:\n${view}`)
  assert.ok(!view.includes('14:30'), 'the stale cache must not be shown for a modified draft')
  app.stop()
})

test('a long custom command and definition name use the real panel width, including unknown ids', async () => {
  const { vt, app } = startApp(140, 30)
  const longName = `custom-command-${'N'.repeat(35)}-NAME-TAIL`
  const longCommand = `echo ${'C'.repeat(60)}-CMD-TAIL`
  const unknownId = `ext:missing/${'U'.repeat(60)}-TAIL-UNKNOWN`
  const custom = [{ schemaVersion: 1 as const, id: `user:${longName}`, kind: 'command' as const, command: longCommand }]
  const catalog = new FooterCustomItemCatalog(custom)
  const registry = new FooterItemRegistry(app.getFooterItemRegistry())
  registry.setCustomSource(catalog)
  const model = new FooterConfiguratorModel(
    { schemaVersion: 1, rows: [{ left: [{ id: `user:${longName}` }, { id: unknownId }], right: [] }] },
    registry,
    catalog,
  )
  const opened = openPage(vt, app, { model, registry, composer: new FooterComposer(registry) })
  await vt.waitForRender()

  vt.sendInput('\r') // Row Selector → Edit Row 1
  vt.sendInput('\r') // first item → Item Editor
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  const wideHeader = stripTerminalSequences(opened.panel.paneHeader(140))
  assert.ok(wideHeader.includes('NAME-TAIL'), `the full definition name must be painted at a wide panel width:\n${wideHeader}`)
  assert.ok(view.includes('CMD-TAIL'), `the full command must be painted past the old 48-char cut:\n${view}`)
  for (const line of vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 140, `a wide footer page row overflows: ${JSON.stringify(line)}`)
  }

  vt.resize(72, 30)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(stripTerminalSequences(opened.panel.paneHeader(72)).endsWith('…'),
    'the page title clips at the real 72-column width')
  assert.ok(view.split('\n').some(line => line.includes('Command') && line.trimEnd().endsWith('…')),
    `the command row clips at the real 72-column width:\n${view}`)
  for (const line of vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 72, `a 72-column footer page row overflows: ${JSON.stringify(line)}`)
  }

  vt.resize(44, 30)
  await vt.waitForRender()
  for (const line of vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 44, `a 44-column footer page row overflows: ${JSON.stringify(line)}`)
  }

  vt.resize(140, 30)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('CMD-TAIL'), 'widening again recovers the full command')

  vt.sendInput('\x1b') // Item Editor → Edit Row
  vt.sendInput('\x1b[B') // second item (unknown id)
  vt.sendInput('\r') // Item Editor for the unknown id
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('TAIL-UNKNOWN'), `an unknown definition id paints its full distinguishable tail:\n${view}`)
  for (const line of vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 140, `an unknown-id row overflows: ${JSON.stringify(line)}`)
  }
})

test('the create-refresh, create-timeout and create-tone pages show the full command at the panel width', async () => {
  const { vt, app } = startApp(140, 30)
  const longName = `create-command-${'N'.repeat(40)}`
  const longCommand = `echo ${'C'.repeat(60)}-CMD-TAIL`
  openWithCommand(vt, app, [])
  await vt.waitForRender()
  vt.sendInput('\r') // row
  vt.sendInput('a') // Add
  vt.sendInput('no-match')
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // Create Custom Command
  vt.sendInput('\r') // create-name
  vt.sendInput(longName)
  vt.sendInput('\r') // create-command
  vt.sendInput(longCommand)
  vt.sendInput('\r') // create-refresh
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Refresh'), `the create-refresh page must be reachable:\n${view}`)
  assert.ok(view.includes('CMD-TAIL'), `create-refresh must show the command past the old 48-char cut:\n${view}`)

  vt.sendInput('\r') // create-timeout
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Timeout'), `the create-timeout page must be reachable:\n${view}`)
  assert.ok(view.includes('CMD-TAIL'), `create-timeout must show the command past the old 48-char cut:\n${view}`)

  vt.sendInput('\r') // create-tone
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Tone'), `the create-tone page must be reachable:\n${view}`)
  assert.ok(view.includes('CMD-TAIL'), `create-tone must show the command past the old 48-char cut:\n${view}`)

  for (const [columns, rows] of [[72, 30], [44, 30]] as const) {
    vt.resize(columns, rows)
    await vt.waitForRender()
    view = vt.getViewport().join('\n')
    assert.ok(view.split('\n').some(line => line.includes('Command') && line.trimEnd().endsWith('…')),
      `the ${columns}-column create page marks command truncation:\n${view}`)
    for (const line of vt.getViewport()) {
      assert.ok(visibleWidth(line) <= columns, `a ${columns}-column create page row overflows: ${JSON.stringify(line)}`)
    }
  }

  vt.resize(140, 30)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('CMD-TAIL'), 'widening again recovers the create-stage command')
})

test('a CJK/emoji preview keeps its cell width and a hostile prefix never becomes terminal control', async () => {
  const { vt, app } = startApp(140, 30)
  const longName = `cjk-name-${'名'.repeat(30)}`
  const longText = `状态正常 🚀 ${'宽字符'.repeat(30)}`
  const custom = [{ schemaVersion: 1 as const, id: `user:${longName}`, kind: 'text' as const, text: longText, tone: 'auto' as const }]
  const catalog = new FooterCustomItemCatalog(custom)
  const registry = new FooterItemRegistry(app.getFooterItemRegistry())
  registry.setCustomSource(catalog)
  const model = new FooterConfiguratorModel(
    { schemaVersion: 1, rows: [{ left: [{ id: `user:${longName}`, prefix: '\x1b]0;PWNED\x07' }], right: [] }] },
    registry,
    catalog,
  )
  openPage(vt, app, { model, registry, composer: new FooterComposer(registry) })
  await vt.waitForRender()
  vt.sendInput('\r') // row
  vt.sendInput('\r') // item page
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('状态正常') && view.includes('🚀'), `the CJK/emoji preview must paint:\n${view}`)
  assert.ok(!vt.writes.join('').includes('\x1b]0;PWNED'),
    'a hostile OSC prefix never reaches the terminal byte stream')
  for (const line of vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 140, `a CJK footer row overflows 140 cells: ${JSON.stringify(line)}`)
  }

  vt.resize(44, 30)
  await vt.waitForRender()
  assert.ok(!vt.writes.join('').includes('\x1b]0;PWNED'),
    'the hostile OSC prefix stays stripped at a narrow width')
  for (const line of vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 44, `a CJK footer row overflows 44 cells: ${JSON.stringify(line)}`)
  }
})

/** SGR press+release on a viewport row (1-based coordinates). */
function mouseClick(vt: VirtualTerminal, row: number, leftBorder: number): void {
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${row + 1}M`)
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${row + 1}m`)
}

/** One SGR wheel notch on a painted viewport row (0-based row; SGR is 1-based).
 *  `alt` adds the SGR Alt bit so the fork applies its 5-line accelerator. */
function mouseWheel(vt: VirtualTerminal, row: number, direction: 'up' | 'down', alt = false): void {
  const button = (direction === 'up' ? 64 : 65) + (alt ? 8 : 0)
  vt.sendInput(`\x1b[<${button};3;${row + 1}M`)
}

/** Build a real Page/Model over ONE long custom-item row (unique labels per
 *  item) so a short grant really has to scroll the body. */
function longRowPage(
  vt: VirtualTerminal,
  app: TuiApp,
  options: { readonly count?: number; readonly columns?: number; readonly rows?: number } = {},
): { readonly model: FooterConfiguratorModel; readonly registry: FooterItemRegistry; readonly panel: ReturnType<TuiApp['createFooterConfiguratorPanel']> } {
  const count = options.count ?? 20
  const custom: FooterCustomItemSettings[] = Array.from({ length: count }, (_, index) => ({
    schemaVersion: 1,
    id: `user:scroll-${String(index).padStart(2, '0')}`,
    kind: 'text',
    text: `value ${index}`,
  }))
  const catalog = new FooterCustomItemCatalog(custom)
  const registry = new FooterItemRegistry(app.getFooterItemRegistry())
  registry.setCustomSource(catalog)
  const layout: FooterLayoutV1 = {
    schemaVersion: 1,
    rows: [{ left: custom.map(item => ({ id: item.id })), right: [] }],
  }
  const model = new FooterConfiguratorModel(layout, registry, catalog)
  const opened = openPage(vt, app, { model, registry, composer: new FooterComposer(registry) })
  return { model, registry, panel: opened.panel }
}

/** The rows the page painted above its ONE physical Action Bar. */
function pageRows(vt: VirtualTerminal): string[] {
  return vt.getViewport().slice(0, -1)
}

/** The painted viewport row of the first line containing `needle`. */
function rowIndexOf(rows: readonly string[], needle: string): number {
  const index = rows.findIndex(line => line.includes(needle))
  assert.ok(index >= 0, `the frame paints ${JSON.stringify(needle)}:\n${rows.join('\n')}`)
  return index
}

test('configurator: rows page mouse click selects a row and Save changes saves (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  let saved = 0
  openWith(vt, app, { onSave: () => { saved += 1 } })
  await vt.waitForRender()
  let viewport = vt.getViewport()
  const row2 = viewport.findIndex(line => line.includes('Row 2'))
  assert.ok(row2 >= 0, `Row 2 missing:\n${viewport.join('\n')}`)
  const leftBorder = 0
  mouseClick(vt, row2, leftBorder)
  await vt.waitForRender()
  viewport = vt.getViewport()
  assert.ok(viewport.some(line => line.includes('Left')), 'clicking Row 2 must open the row editor')
  // Make the draft dirty (remove the cursor's item), then Esc back to the
  // selector and click "Save changes".
  vt.sendInput(' ')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  viewport = vt.getViewport()
  const saveRow = viewport.findIndex(line => line.includes('Save changes'))
  assert.ok(saveRow >= 0, `Save changes missing:\n${viewport.join('\n')}`)
  mouseClick(vt, saveRow, leftBorder)
  await vt.waitForRender()
  assert.equal(saved, 1, 'clicking Save changes must use the single save path')
  app.stop()
})

test('configurator: exit-confirm mouse click routes Discard & Exit (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  let closed = 0
  openWith(vt, app, { onCancel: () => { closed += 1 } })
  await vt.waitForRender()
  await makeDirty(vt)
  vt.sendInput('\x1b') // dirty → exit-confirm
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const discardRow = viewport.findIndex(line => line.includes('Discard & Exit'))
  assert.ok(discardRow >= 0, `Discard & Exit missing:\n${viewport.join('\n')}`)
  const leftBorder = 0
  mouseClick(vt, discardRow, leftBorder)
  await vt.waitForRender()
  assert.equal(closed, 1, 'clicking Discard & Exit must close without saving')
  app.stop()
})

test('configurator: keyboard mutation between press and release cannot transfer the click (mouse parity)', async () => {
  const { vt, app } = startApp(100, 30)
  await vt.waitForRender()
  const model = openWith(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1 (row mode)
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const screenRow = viewport.findIndex(line => line.includes('View scope'))
  assert.ok(screenRow >= 0, `the first item row missing:\n${viewport.join('\n')}`)
  const leftBorder = 0
  // Press the first item (no release yet): the gesture identity is the
  // select semantic target.
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${screenRow + 1}M`)
  await vt.waitForRender()
  // Keyboard removes the pressed item: the next item moves onto the same
  // physical row (and the same ordinal target).
  vt.sendInput(' ')
  await vt.waitForRender()
  // Release on the SAME absolute cell: the synthesized click must NOT
  // activate the item that moved onto the pressed cell.
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${screenRow + 1}m`)
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row', 'the transferred click must not open the replacement item')
  app.stop()
})

test('configurator: the preview block is inert (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  openWith(vt, app)
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const previewRow = viewport.findIndex(line => line.includes('Preview'))
  assert.ok(previewRow >= 0, `Preview missing:\n${viewport.join('\n')}`)
  const leftBorder = 0
  // A click on the preview must not move the selection or open anything.
  mouseClick(vt, previewRow, leftBorder)
  await vt.waitForRender()
  const after = vt.getViewport()
  assert.ok(after.some(line => line.includes('Select row to edit')), 'the selector must stay on the rows page')
  app.stop()
})

test('configurator: a save in flight freezes mouse mutations (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  let resolveSave!: () => void
  const savePromise = new Promise<void>(resolve => { resolveSave = resolve })
  openWith(vt, app, { onSave: () => savePromise })
  await vt.waitForRender()
  await makeDirty(vt)
  const viewport = vt.getViewport()
  const saveRow = viewport.findIndex(line => line.includes('Save changes'))
  assert.ok(saveRow >= 0)
  const leftBorder = 0
  mouseClick(vt, saveRow, leftBorder)
  await vt.waitForRender()
  // Saving… is painted; a click on a row must be ignored (no cursor move).
  const savingView = vt.getViewport()
  assert.ok(savingView.some(line => line.includes('Saving…')), 'the saving state must be painted')
  const row1 = savingView.findIndex(line => line.includes('Row 1'))
  assert.ok(row1 >= 0)
  mouseClick(vt, row1, leftBorder)
  await vt.waitForRender()
  const after = vt.getViewport()
  assert.ok(after.some(line => line.includes('Saving…')), 'the save must still be in flight')
  resolveSave()
  await vt.waitForRender()
  app.stop()
})

test('row-move mode: a mouse click cannot reorder items or exit the mode (mouse parity)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const model = openDefault(vt, app)
  await vt.waitForRender()
  vt.sendInput('\r') // → Edit Row 1
  await vt.waitForRender()
  vt.sendInput('m') // → Move Mode
  await vt.waitForRender()
  const viewport = vt.getViewport()
  assert.ok(viewport.join('\n').includes('◆') && viewport.join('\n').includes('↑↓ Move'), `the move banner must show:\n${viewport.join('\n')}`)
  const before = model.preview().rows[0]!.left.map(row => row.id)
  // Click a NON-active item row (the second item): a click must NOT
  // implicitly reorder (the keyboard ↑/↓ in Move Mode reorder; the
  // mouse-plan boundary says clicks select only) and must NOT exit the
  // mode (Enter/Esc are the Done actions).
  const itemRow = viewport.findIndex(line => line.includes('Permission preset'))
  assert.ok(itemRow >= 0, `item row missing:\n${viewport.join('\n')}`)
  const leftBorder = 0
  mouseClick(vt, itemRow, leftBorder)
  await vt.waitForRender()
  const after = model.preview().rows[0]!.left.map(row => row.id)
  assert.deepEqual(after, before, 'the click must not reorder items in Move Mode')
  assert.equal(model.state().mode, 'row-move', 'the click must not exit Move Mode')
  app.stop()
})

test('the bar publishes the ONE painted Esc span, and nothing when it is cut or frozen', async () => {
  const { vt, app } = startApp()
  const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
  const { panel } = openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  // Paint the frame FIRST: the span always describes the last completed paint.
  const bar = (): string => stripTerminalSequences(panel.render(100).at(-1)!)
  const expectVerb = (verb: string): void => {
    const painted = bar()
    const span = panel.paintedEscapeSpan()
    assert.ok(span !== undefined, `the ${verb} affordance is complete`)
    assert.equal(painted.slice(span.startCol, span.endCol), `${verb} [Esc]`,
      `the span covers exactly the plain ${verb} token`)
    assert.equal(span.endCol - span.startCol, visibleWidth(`${verb} [Esc]`),
      'painting the affordance never changes its visible width')
  }

  // Clean Row Selector: Esc closes the page (the bar names its real effect).
  expectVerb('Close')

  // A dirty Row Selector: Esc opens the EXISTING unsaved-changes gradient, so
  // the verb stays Back (never Close).
  panel.handleInput('\r') // the first row
  panel.handleInput(' ') // remove its first item → dirty
  panel.handleInput('\x1b') // back to the Row Selector
  expectVerb('Back')

  // Esc INSIDE the guard is Keep Editing, the guard's own real outcome.
  panel.handleInput('\x1b') // open the exit-confirm
  expectVerb('Keep editing')

  // A save in flight freezes input: the bar states the fact and advertises no
  // clickable Esc at all.
  model.beginSave()
  panel.render(100)
  assert.equal(panel.paintedEscapeSpan(), undefined,
    'the frozen save bar publishes no Esc geometry')
  model.endSave()

  // A cut row keeps no ghost geometry; the next whole paint restores it.
  panel.render(9)
  assert.equal(panel.paintedEscapeSpan(), undefined, 'a truncated bar is never clickable')
  expectVerb('Keep editing')
})

test('a grant change invalidates the painted Esc span before the repaint', async () => {
  const { vt, app } = startApp()
  const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
  const { panel } = openPage(vt, app, {
    model,
    registry: app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => {},
  })
  await vt.waitForRender()
  panel.render(100)
  assert.ok(panel.paintedEscapeSpan() !== undefined, 'precondition — a whole bar was painted')
  panel.setMaxRows(5)
  assert.equal(panel.paintedEscapeSpan(), undefined,
    'a new grant has not painted yet, so no old geometry stays clickable')
})


/* ─── PR-3 / F3: Footer Configurator body wheel (viewport only) ────────── */

test('wheel scrolls a long row body only: the model selection, layout, draft and preview stay fixed', async () => {
  const { vt, app } = startApp(44, 20)
  const { model } = longRowPage(vt, app, { count: 20 })
  await vt.waitForRender()
  vt.sendInput('\r') // open Row 1: the long Edit Row body is the scrollport
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row')
  const before = vt.getViewport()
  const previewAt = before.findIndex(line => line.includes('Preview'))
  assert.ok(previewAt > 0, `the fixed preview must paint below the body:\n${before.join('\n')}`)
  const beforeBody = before.slice(0, previewAt).join('\n')
  assert.ok(beforeBody.includes('Left') && beforeBody.includes('scroll-00'),
    `the first body page paints the headings and the first item:\n${beforeBody}`)
  assert.ok(!beforeBody.includes('scroll-16'), 'the later items are cut off before scrolling')

  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  const after = vt.getViewport()
  const afterPreviewAt = after.findIndex(line => line.includes('Preview'))
  const afterBody = after.slice(0, afterPreviewAt).join('\n')
  assert.ok(!afterBody.includes('Left'), `the heading scrolled away with the body:\n${afterBody}`)
  assert.ok(afterBody.includes('scroll-16'), `later body rows became visible:\n${afterBody}`)
  assert.equal(after.slice(afterPreviewAt, -1).join('\n'), before.slice(previewAt, -1).join('\n'),
    'the fixed preview block never scrolls with the body')

  const state = model.state()
  assert.equal(state.mode, 'row')
  assert.equal(state.cursor, 0, 'the wheel never moves the model selection')
  assert.equal(state.rowIndex, 0)
  assert.equal(model.isDirty(), false, 'the wheel never dirties the draft')

  // Wheel-up returns; repeated wheel-up clamps at the top without a bounce.
  mouseWheel(vt, 0, 'up')
  await vt.waitForRender()
  mouseWheel(vt, 0, 'up')
  await vt.waitForRender()
  mouseWheel(vt, 0, 'up')
  await vt.waitForRender()
  mouseWheel(vt, 0, 'up')
  await vt.waitForRender()
  mouseWheel(vt, 0, 'up')
  await vt.waitForRender()
  const top = vt.getViewport().join('\n')
  assert.ok(top.includes('Left') && top.includes('scroll-00'), `wheel-up returns to the first page:\n${top}`)

  // Wheel-down clamps at the real last page; a boundary notch is a byte-stable
  // no-op rather than a reverse bounce.
  for (let step = 0; step < 30; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  const bottom = vt.getViewport()
  const bottomBody = bottom.slice(0, bottom.findIndex(line => line.includes('Preview'))).join('\n')
  assert.ok(bottomBody.includes('scroll-19'), `the real last item is reachable:\n${bottomBody}`)
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  assert.equal(vt.getViewport().join('\n'), bottom.join('\n'),
    'a boundary wheel is consumed without moving or repainting a different frame')
  assert.equal(model.state().cursor, 0)
  assert.equal(model.isDirty(), false)
  app.stop()
})


test('wheel uses the fork signed delta once: one Alt notch equals five plain notches', async () => {
  const { vt, app } = startApp(44, 20)
  longRowPage(vt, app, { count: 20 })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  const top = vt.getViewport().join('\n')
  mouseWheel(vt, 1, 'down', true)
  await vt.waitForRender()
  const altOnce = vt.getViewport().join('\n')
  assert.notEqual(altOnce, top, 'one Alt wheel notch really scrolls')
  for (let step = 0; step < 5; step += 1) mouseWheel(vt, 1, 'up')
  await vt.waitForRender()
  assert.equal(vt.getViewport().join('\n'), top, 'five plain wheel-ups return to the same top frame')
  for (let step = 0; step < 5; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  assert.equal(vt.getViewport().join('\n'), altOnce,
    'the panel applies the fork Alt delta exactly once (no second Wheel Lines multiplication)')
  app.stop()
})

test('wheel in row-move mode scrolls the viewport and never reorders; only the explicit keyboard reorders', async () => {
  const { vt, app } = startApp(44, 20)
  const { model } = longRowPage(vt, app, { count: 20 })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  vt.sendInput('m') // Move Mode
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row-move')
  const orderBefore = model.state().layout.rows[0]!.left.map(ref => ref.id)
  const dirtyBefore = model.isDirty()
  for (let step = 0; step < 6; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row-move')
  assert.deepEqual(model.state().layout.rows[0]!.left.map(ref => ref.id), orderBefore,
    'wheel never runs the row-move reorder')
  assert.equal(model.isDirty(), dirtyBefore, 'wheel never dirties the draft')
  const scrolled = vt.getViewport().join('\n')
  assert.ok(!scrolled.includes('Left'), `the row-move body really scrolled:\n${scrolled}`)
  // ONLY the explicit Up/Down keyboard reorders in Move Mode.
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  const orderAfter = model.state().layout.rows[0]!.left.map(ref => ref.id)
  assert.notDeepEqual(orderAfter, orderBefore, 'the explicit keyboard Down still reorders exactly once')
  assert.equal(model.isDirty(), true, 'the keyboard reorder dirties the draft as before')
  app.stop()
})

test('wheel leaves the selector/item/picker cursors and the add query untouched', async () => {
  // Row Selector: a long row list scrolls while homeCursor stays put.
  const rowsApp = startApp(44, 20)
  const manyRows: FooterLayoutV1 = {
    schemaVersion: 1,
    rows: Array.from({ length: 20 }, (_, index) => ({ left: [{ id: 'model', prefix: `r${index}-` }], right: [] })),
  }
  const rowModel = new FooterConfiguratorModel(manyRows, rowsApp.app.getFooterItemRegistry())
  openPage(rowsApp.vt, rowsApp.app, { model: rowModel, registry: rowsApp.app.getFooterItemRegistry() })
  await rowsApp.vt.waitForRender()
  const selectorBefore = rowModel.state()
  mouseWheel(rowsApp.vt, 4, 'down')
  await rowsApp.vt.waitForRender()
  assert.equal(rowModel.state().homeCursor, selectorBefore.homeCursor, 'wheel never moves the Row Selector cursor')
  assert.equal(rowModel.state().rowIndex, selectorBefore.rowIndex)
  assert.equal(rowModel.isDirty(), false)
  rowsApp.app.stop()

  // Item editor (a custom item has the longest menu): a tiny grant scrolls the
  // menu while itemCursor stays put.
  const itemApp = startApp(44, 6)
  const { model: itemModel } = longRowPage(itemApp.vt, itemApp.app, { count: 1 })
  await itemApp.vt.waitForRender()
  itemApp.vt.sendInput('\r') // row mode
  await itemApp.vt.waitForRender()
  itemApp.vt.sendInput('\r') // item editor of the custom item
  await itemApp.vt.waitForRender()
  assert.equal(itemModel.state().mode, 'item')
  const itemBefore = itemModel.state()
  const itemViewBefore = itemApp.vt.getViewport().join('\n')
  mouseWheel(itemApp.vt, 1, 'down')
  await itemApp.vt.waitForRender()
  assert.equal(itemModel.state().itemCursor, itemBefore.itemCursor, 'wheel never moves the item menu cursor')
  assert.equal(itemModel.state().mode, 'item')
  assert.notEqual(itemApp.vt.getViewport().join('\n'), itemViewBefore, 'the tiny item menu really scrolled')
  itemApp.app.stop()

  // Add picker: candidates scroll while pickerIndex/addQuery stay put; the
  // pinned Search row, the description tail, the preview and the ONE bar do
  // not scroll and are wheel-inert.
  const addApp = startApp(44, 20)
  const { model: addModel } = longRowPage(addApp.vt, addApp.app, { count: 20 })
  await addApp.vt.waitForRender()
  addApp.vt.sendInput('\r')
  await addApp.vt.waitForRender()
  addApp.vt.sendInput('a')
  await addApp.vt.waitForRender()
  const addBefore = addModel.state()
  assert.equal(addBefore.mode, 'add')
  const viewBefore = addApp.vt.getViewport()
  const searchRow = viewBefore.findIndex(line => line.includes('Search:'))
  const previewAt = viewBefore.findIndex(line => line.includes('Preview'))
  assert.ok(searchRow >= 0 && previewAt > searchRow, `the add picker pins Search above its body:\n${viewBefore.join('\n')}`)
  const bodyBefore = viewBefore.slice(searchRow + 1, previewAt).join('\n')
  const tailBefore = viewBefore[previewAt - 1]!
  const inertView = viewBefore.join('\n')
  mouseWheel(addApp.vt, searchRow, 'down') // pinned Search row is inert
  await addApp.vt.waitForRender()
  assert.equal(addApp.vt.getViewport().join('\n'), inertView, 'the pinned Search row is not a wheel sink')
  mouseWheel(addApp.vt, viewBefore.length - 1, 'down') // the ONE bar is inert
  await addApp.vt.waitForRender()
  assert.equal(addApp.vt.getViewport().join('\n'), inertView, 'the ONE Action Bar is not a wheel sink')
  mouseWheel(addApp.vt, searchRow + 1, 'down') // the real candidate body
  await addApp.vt.waitForRender()
  const viewAfter = addApp.vt.getViewport()
  const previewAfter = viewAfter.findIndex(line => line.includes('Preview'))
  assert.equal(viewAfter[searchRow], viewBefore[searchRow], 'the pinned Search row never scrolls')
  assert.equal(viewAfter[previewAfter - 1], tailBefore, 'the pinned description tail never scrolls')
  assert.deepEqual(viewAfter.slice(previewAfter, -1), viewBefore.slice(previewAt, -1),
    'the fixed Preview never scrolls with the body')
  assert.equal(viewAfter[viewAfter.length - 1], viewBefore[viewBefore.length - 1], 'the ONE bar never scrolls')
  assert.notEqual(viewAfter.slice(searchRow + 1, previewAfter).join('\n'), bodyBefore,
    'the candidate body really scrolled')
  const addAfter = addModel.state()
  assert.equal(addAfter.pickerIndex, addBefore.pickerIndex, 'wheel never moves the Add picker cursor')
  assert.equal(addAfter.addQuery, addBefore.addQuery, 'wheel never edits the Add query')
  assert.equal(addModel.isDirty(), false)
  // A wheel directly on the pinned description tail or preview is inert too.
  const scrolledFrame = addApp.vt.getViewport().join('\n')
  mouseWheel(addApp.vt, previewAfter - 1, 'down')
  await addApp.vt.waitForRender()
  assert.equal(addApp.vt.getViewport().join('\n'), scrolledFrame, 'the pinned description tail is inert')
  mouseWheel(addApp.vt, previewAfter, 'down')
  await addApp.vt.waitForRender()
  assert.equal(addApp.vt.getViewport().join('\n'), scrolledFrame, 'the fixed preview is inert')
  addApp.app.stop()
})


test('a manual wheel window restores the hidden cursor before the first dangerous key', async () => {
  const { vt, app } = startApp(44, 20)
  const { model } = longRowPage(vt, app, { count: 20 })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  for (let step = 0; step < 8; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  assert.equal(model.state().cursor, 0)
  assert.ok(!vt.getViewport().some(line => line.includes('›') && line.includes('scroll-00')),
    `the cursor row is scrolled out of the painted slice:\n${vt.getViewport().join('\n')}`)

  // The FIRST dangerous key only restores the visible cursor: no item editor.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row', 'the hidden selection is never activated by the first Enter')
  assert.equal(vt.getViewport().some(line => line.includes('›') && line.includes('scroll-00')), true,
    'cursor-follow repaints the SAME selection before the next action')

  // The second explicit Enter follows the normal model path.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'item')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row')

  // Keyboard navigation is not a dangerous action: one Down moves once and
  // render follows the cursor again.
  for (let step = 0; step < 8; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(model.state().cursor, 1, 'keyboard navigation runs exactly one model move')
  assert.ok(vt.getViewport().some(line => line.includes('›') && line.includes('scroll-01')),
    'the next ordinary frame follows the moved cursor')

  // The first Space only restores the visible cursor; the SECOND explicit
  // Space runs the original remove.
  for (let step = 0; step < 8; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  const itemsBefore = model.state().layout.rows[0]!.left.length
  vt.sendInput(' ')
  await vt.waitForRender()
  assert.equal(model.state().layout.rows[0]!.left.length, itemsBefore,
    'the hidden selection is never removed by the first Space')
  vt.sendInput(' ')
  await vt.waitForRender()
  assert.equal(model.state().layout.rows[0]!.left.length, itemsBefore - 1,
    'the second explicit Space follows the normal remove path')

  // Esc is never intercepted by the hidden-cursor gate.
  for (let step = 0; step < 8; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(model.state().mode, 'rows', 'Esc still leaves the row page')
  app.stop()
})

test('a click after a manual wheel acts on the painted item, never the hidden cursor', async () => {
  const { vt, app } = startApp(44, 20)
  const { model } = longRowPage(vt, app, { count: 20 })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  for (let step = 0; step < 5; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  const view = vt.getViewport()
  const targetLine = view.findIndex(line => line.includes('scroll-10'))
  assert.ok(targetLine >= 0, `the painted item target exists:\n${view.join('\n')}`)
  mouseClick(vt, targetLine, 0)
  await vt.waitForRender()
  assert.equal(model.state().mode, 'item', 'the click opens the item painted under the pointer')
  assert.equal(model.state().cursor, 10, 'the click target is the painted item, not the old hidden cursor')
  app.stop()
})

test('the wheel is inert in text editors, the delete prompt and while a save is in flight', async () => {
  // Inline advanced editor: a tiny grant would allow scrolling, but the text
  // editor owns its buffer and the wheel must not change it.
  const editing = startApp(44, 6)
  const { model: editModel } = longRowPage(editing.vt, editing.app, { count: 1 })
  await editing.vt.waitForRender()
  editing.vt.sendInput('\r')
  await editing.vt.waitForRender()
  editing.vt.sendInput('\r') // item editor (custom menu: advanced is index 4)
  await editing.vt.waitForRender()
  for (let step = 0; step < 4; step += 1) editing.vt.sendInput('\x1b[B')
  editing.vt.sendInput('\r')
  await editing.vt.waitForRender()
  assert.equal(editModel.state().mode, 'advanced')
  editing.vt.sendInput('\r') // open the inline Prefix editor
  await editing.vt.waitForRender()
  assert.equal(editModel.state().editing, true)
  editing.vt.sendInput('abc')
  await editing.vt.waitForRender()
  const buffer = editModel.state().editBuffer
  const editorFrame = editing.vt.getViewport().join('\n')
  mouseWheel(editing.vt, 0, 'down')
  await editing.vt.waitForRender()
  mouseWheel(editing.vt, 0, 'up')
  await editing.vt.waitForRender()
  assert.equal(editModel.state().editBuffer, buffer, 'wheel never edits the inline buffer')
  assert.equal(editing.vt.getViewport().join('\n'), editorFrame, 'wheel is inert in the inline editor')
  editing.app.stop()

  // Delete prompt: inert, never confirms or scrolls the transaction away.
  const deleting = startApp(44, 6)
  const { model: deleteModel } = longRowPage(deleting.vt, deleting.app, { count: 1 })
  await deleting.vt.waitForRender()
  deleting.vt.sendInput('\r')
  await deleting.vt.waitForRender()
  deleting.vt.sendInput('\r')
  await deleting.vt.waitForRender()
  for (let step = 0; step < 6; step += 1) deleting.vt.sendInput('\x1b[B')
  deleting.vt.sendInput('\r')
  await deleting.vt.waitForRender()
  assert.equal(deleteModel.state().mode, 'custom-delete')
  // Shrink to a grant where the two-line delete prompt is REALLY clipped: a
  // broken inert guard would scroll the second line into view.
  deleting.vt.resize(44, 2)
  await deleting.vt.waitForRender()
  const deleteFrame = deleting.vt.getViewport().join('\n')
  assert.ok(!deleteFrame.includes('layout reference'), `the second prompt line is clipped:\n${deleteFrame}`)
  mouseWheel(deleting.vt, 0, 'down')
  await deleting.vt.waitForRender()
  assert.equal(deleteModel.state().mode, 'custom-delete')
  assert.equal(deleting.vt.getViewport().join('\n'), deleteFrame, 'wheel is inert in the clipped delete prompt')
  assert.ok(deleteModel.customItem('user:scroll-00') !== undefined, 'wheel never deletes the custom item')
  deleting.app.stop()

  // Saving: the wheel never scrolls or starts a second write.
  const saving = startApp(44, 20)
  let resolveSave!: () => void
  const savePromise = new Promise<void>(resolve => { resolveSave = resolve })
  let saves = 0
  const saveModel = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, saving.app.getFooterItemRegistry())
  openPage(saving.vt, saving.app, {
    model: saveModel,
    registry: saving.app.getFooterItemRegistry(),
    onSave: () => { saves += 1; return savePromise },
  })
  await saving.vt.waitForRender()
  await makeDirty(saving.vt)
  saving.vt.sendInput('s')
  await saving.vt.waitForRender()
  assert.equal(saveModel.state().saving, true)
  assert.equal(saves, 1)
  const savingFrame = saving.vt.getViewport().join('\n')
  mouseWheel(saving.vt, 1, 'down')
  await saving.vt.waitForRender()
  mouseWheel(saving.vt, 1, 'up')
  await saving.vt.waitForRender()
  assert.equal(saving.vt.getViewport().join('\n'), savingFrame, 'wheel is inert while a save is in flight')
  assert.equal(saves, 1, 'wheel never starts a second save')
  // Shrink WHILE saving so the selector body is really clipped (4 lines in a
  // 3-row body window): a broken saving guard would scroll the frame.
  saving.vt.resize(44, 4)
  await saving.vt.waitForRender()
  const clippedSaving = saving.vt.getViewport().join('\n')
  assert.equal(saveModel.state().saving, true)
  mouseWheel(saving.vt, 0, 'down')
  await saving.vt.waitForRender()
  assert.equal(saving.vt.getViewport().join('\n'), clippedSaving,
    'wheel is inert while the saving frame is really clipped')
  assert.equal(saves, 1, 'the clipped saving wheel never starts a second save')
  resolveSave()
  saving.app.stop()

  // Create-name input: clipped body + typed buffer must stay untouched.
  const creating = startApp(44, 20)
  const { model: createModel } = longRowPage(creating.vt, creating.app, { count: 1 })
  await creating.vt.waitForRender()
  creating.vt.sendInput('\r')
  await creating.vt.waitForRender()
  creating.vt.sendInput('a')
  await creating.vt.waitForRender()
  const matches = createModel.addMatches().length
  for (let step = 0; step < matches; step += 1) {
    creating.vt.sendInput('\x1b[B') // walk to + Create Custom Text
  }
  creating.vt.sendInput('\r')
  await creating.vt.waitForRender()
  assert.equal(createModel.state().mode, 'create-name')
  creating.vt.sendInput('abc')
  await creating.vt.waitForRender()
  assert.equal(createModel.state().customName, 'abc')
  creating.vt.resize(44, 2)
  await creating.vt.waitForRender()
  const createFrame = creating.vt.getViewport().join('\n')
  mouseWheel(creating.vt, 0, 'down')
  await creating.vt.waitForRender()
  assert.equal(creating.vt.getViewport().join('\n'), createFrame, 'wheel is inert in the clipped create input')
  assert.equal(createModel.state().customName, 'abc', 'wheel never edits the create-name buffer')
  creating.app.stop()
})

test('press -> real wheel -> release is inert; zero delta keeps the press; a fresh press still acts', async () => {
  const { vt, app } = startApp(44, 20)
  const { model, panel } = longRowPage(vt, app, { count: 20 })
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  for (let step = 0; step < 5; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()

  let targetLine = vt.getViewport().findIndex(line => line.includes('scroll-10'))
  assert.ok(targetLine >= 0)
  vt.sendInput(`\x1b[<0;3;${targetLine + 1}M`)
  await vt.waitForRender()
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;3;${targetLine + 1}m`)
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row', 'a real wheel retires the pressed item action')

  // A boundary wheel is a real intent too: the same cell cannot activate.
  for (let step = 0; step < 40; step += 1) mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  targetLine = vt.getViewport().findIndex(line => line.includes('scroll-19'))
  assert.ok(targetLine >= 0)
  vt.sendInput(`\x1b[<0;3;${targetLine + 1}M`)
  await vt.waitForRender()
  mouseWheel(vt, 1, 'down')
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;3;${targetLine + 1}m`)
  await vt.waitForRender()
  assert.equal(model.state().mode, 'row', 'a boundary wheel still retires the old press')

  // Zero delta keeps a legal press: the direct call is the only negative
  // control here (the Fork never produces a zero-delta notch).
  targetLine = vt.getViewport().findIndex(line => line.includes('scroll-19'))
  vt.sendInput(`\x1b[<0;3;${targetLine + 1}M`)
  await vt.waitForRender()
  assert.deepEqual(panel.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 2,
    y: 1,
    screenX: 2,
    screenY: 1,
    width: 44,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 0,
  }), { handled: true, render: false })
  vt.sendInput(`\x1b[<0;3;${targetLine + 1}m`)
  await vt.waitForRender()
  assert.equal(model.state().mode, 'item', 'a zero-delta wheel never cancels the legal press')

  // A fresh press on the next visible item still activates normally.
  mouseClick(vt, vt.getViewport().findIndex(line => line.includes('scroll-19')), 0)
  await vt.waitForRender()
  assert.equal(model.state().mode, 'item')
  app.stop()
})

test('the wheel only hits really painted body rows on tiny and short frames', async () => {
  // Bar-only frame (1 row): no body, nothing scrolls.
  const barOnly = startApp(44, 1)
  longRowPage(barOnly.vt, barOnly.app, { count: 20 })
  await barOnly.vt.waitForRender()
  const oneFrame = barOnly.vt.getViewport().join('\n')
  mouseWheel(barOnly.vt, 0, 'down')
  await barOnly.vt.waitForRender()
  assert.equal(barOnly.vt.getViewport().join('\n'), oneFrame, 'a bar-only frame has no wheel sink')
  barOnly.app.stop()

  // 2-row frame: the ONE painted body row scrolls; the bar row is inert.
  const twoRows = startApp(44, 2)
  const { model: twoModel } = longRowPage(twoRows.vt, twoRows.app, { count: 20 })
  await twoRows.vt.waitForRender()
  const twoBefore = twoRows.vt.getViewport().join('\n')
  mouseWheel(twoRows.vt, 0, 'down')
  await twoRows.vt.waitForRender()
  assert.notEqual(twoRows.vt.getViewport().join('\n'), twoBefore, 'the ONE painted body row scrolls')
  const twoAfter = twoRows.vt.getViewport().join('\n')
  mouseWheel(twoRows.vt, 1, 'down') // the real Action Bar row
  await twoRows.vt.waitForRender()
  assert.equal(twoRows.vt.getViewport().join('\n'), twoAfter, 'the tiny Action Bar row is not a wheel sink')
  assert.equal(twoModel.state().mode, 'rows')

  // 80x10 short frame: a long row body scrolls and the bar stays last.
  const short = startApp(80, 10)
  const { model: shortModel } = longRowPage(short.vt, short.app, { count: 20 })
  await short.vt.waitForRender()
  short.vt.sendInput('\r')
  await short.vt.waitForRender()
  const shortView = short.vt.getViewport()
  assert.ok(shortView[shortView.length - 1]!.includes('Back [Esc]'), 'the ONE bar stays the last row')
  const shortBefore = short.vt.getViewport().join('\n')
  mouseWheel(short.vt, 1, 'down')
  await short.vt.waitForRender()
  assert.notEqual(short.vt.getViewport().join('\n'), shortBefore, 'the short frame really scrolls its body')
  assert.equal(shortModel.state().mode, 'row')
  mouseWheel(short.vt, shortView.length - 1, 'down')
  await short.vt.waitForRender()
  assert.equal(short.vt.getViewport()[shortView.length - 1], shortView[shortView.length - 1]!,
    'the short frame Action Bar is inert')
  short.app.stop()
})


test('a real wheel retires a pressed Save/Discard action; zero delta keeps it and a fresh press acts', async () => {
  // The painted "Save changes" row is a sensitive sink.
  const saveApp = startApp(44, 20)
  let saves = 0
  const saveModel = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, saveApp.app.getFooterItemRegistry())
  const openedSave = openPage(saveApp.vt, saveApp.app, {
    model: saveModel,
    registry: saveApp.app.getFooterItemRegistry(),
    onSave: () => { saves += 1 },
  })
  await saveApp.vt.waitForRender()
  await makeDirty(saveApp.vt)
  let view = saveApp.vt.getViewport()
  let saveRow = rowIndexOf(view, 'Save changes')
  saveApp.vt.sendInput(`\x1b[<0;3;${saveRow + 1}M`)
  await saveApp.vt.waitForRender()
  mouseWheel(saveApp.vt, 1, 'down') // nonzero, body fits → boundary no-op
  await saveApp.vt.waitForRender()
  saveApp.vt.sendInput(`\x1b[<0;3;${saveRow + 1}m`)
  await saveApp.vt.waitForRender()
  assert.equal(saves, 0, 'a nonzero wheel retires the pressed Save action even at a boundary')
  assert.equal(saveModel.state().mode, 'rows')
  // Zero delta keeps the legal press; the release runs the ONE save path.
  view = saveApp.vt.getViewport()
  saveRow = rowIndexOf(view, 'Save changes')
  saveApp.vt.sendInput(`\x1b[<0;3;${saveRow + 1}M`)
  await saveApp.vt.waitForRender()
  assert.deepEqual(openedSave.panel.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 2,
    y: 1,
    screenX: 2,
    screenY: 1,
    width: 44,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 0,
  }), { handled: true, render: false })
  saveApp.vt.sendInput(`\x1b[<0;3;${saveRow + 1}m`)
  await saveApp.vt.waitForRender()
  assert.equal(saves, 1, 'a zero-delta wheel never cancels the painted Save press')
  saveApp.app.stop()

  // The exit guard's Discard & Exit is the other sensitive painted sink.
  const exitApp = startApp(44, 20)
  let cancels = 0
  const exitModel = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, exitApp.app.getFooterItemRegistry())
  const openedExit = openPage(exitApp.vt, exitApp.app, {
    model: exitModel,
    registry: exitApp.app.getFooterItemRegistry(),
    onSave: () => {},
    onCancel: () => { cancels += 1 },
  })
  await exitApp.vt.waitForRender()
  await makeDirty(exitApp.vt)
  exitApp.vt.sendInput('\x1b') // dirty selector → exit-confirm
  await exitApp.vt.waitForRender()
  assert.equal(exitModel.state().mode, 'exit-confirm')
  view = exitApp.vt.getViewport()
  let discardRow = rowIndexOf(view, 'Discard & Exit')
  exitApp.vt.sendInput(`\x1b[<0;3;${discardRow + 1}M`)
  await exitApp.vt.waitForRender()
  mouseWheel(exitApp.vt, 1, 'down')
  await exitApp.vt.waitForRender()
  exitApp.vt.sendInput(`\x1b[<0;3;${discardRow + 1}m`)
  await exitApp.vt.waitForRender()
  assert.equal(cancels, 0, 'a nonzero wheel retires the pressed Discard & Exit action')
  assert.equal(exitModel.state().mode, 'exit-confirm')
  // Zero delta keeps that legal press too.
  view = exitApp.vt.getViewport()
  discardRow = rowIndexOf(view, 'Discard & Exit')
  exitApp.vt.sendInput(`\x1b[<0;3;${discardRow + 1}M`)
  await exitApp.vt.waitForRender()
  assert.deepEqual(openedExit.panel.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 2,
    y: 1,
    screenX: 2,
    screenY: 1,
    width: 44,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 0,
  }), { handled: true, render: false })
  exitApp.vt.sendInput(`\x1b[<0;3;${discardRow + 1}m`)
  await exitApp.vt.waitForRender()
  assert.equal(cancels, 1, 'a zero-delta wheel leaves the painted Discard press legal')
  exitApp.app.stop()
})


test('a hidden wheel cursor consumes the first mutating Left/Right before it changes the draft', async () => {
  // row-move: ←/→ changes the hidden item's ZONE (a persisted mutation).
  const moveApp = startApp(44, 20)
  const { model: moveModel } = longRowPage(moveApp.vt, moveApp.app, { count: 20 })
  await moveApp.vt.waitForRender()
  moveApp.vt.sendInput('\r')
  await moveApp.vt.waitForRender()
  moveApp.vt.sendInput('m')
  await moveApp.vt.waitForRender()
  assert.equal(moveModel.state().mode, 'row-move')
  for (let step = 0; step < 8; step += 1) mouseWheel(moveApp.vt, 1, 'down')
  await moveApp.vt.waitForRender()
  assert.ok(!moveApp.vt.getViewport().some(line => line.includes('›')),
    `the Move Mode cursor is hidden:\n${moveApp.vt.getViewport().join('\n')}`)
  const zonesBefore = {
    left: moveModel.state().layout.rows[0]!.left.map(ref => ref.id),
    right: moveModel.state().layout.rows[0]!.right.map(ref => ref.id),
  }
  moveApp.vt.sendInput('\x1b[C')
  await moveApp.vt.waitForRender()
  assert.deepEqual(moveModel.state().layout.rows[0]!.left.map(ref => ref.id), zonesBefore.left,
    'the first Right only restores the hidden Move Mode cursor')
  assert.deepEqual(moveModel.state().layout.rows[0]!.right.map(ref => ref.id), zonesBefore.right)
  assert.equal(moveModel.isDirty(), false)
  assert.ok(moveApp.vt.getViewport().some(line => line.includes('◆')), 'the restored frame paints the Move Mode cursor')
  moveApp.vt.sendInput('\r') // no-op safe key
  moveApp.vt.sendInput('\x1b[C') // second explicit Right: the real zone change
  await moveApp.vt.waitForRender()
  assert.equal(moveModel.state().layout.rows[0]!.left.length, zonesBefore.left.length - 1,
    'the second explicit Right executes the original model zone change')
  assert.equal(moveModel.state().layout.rows[0]!.right.length, zonesBefore.right.length + 1)
  assert.equal(moveModel.isDirty(), true)
  moveApp.app.stop()

  // item: ←/→ cycles the hidden menu row's format/tone value in the draft.
  const itemApp = startApp(44, 4)
  const { model: itemModel } = longRowPage(itemApp.vt, itemApp.app, { count: 1 })
  await itemApp.vt.waitForRender()
  itemApp.vt.sendInput('\r')
  await itemApp.vt.waitForRender()
  itemApp.vt.sendInput('\r') // item editor
  await itemApp.vt.waitForRender()
  itemApp.vt.sendInput('\x1b[B') // custom-tone
  itemApp.vt.sendInput('\x1b[B') // tone: ←/→ cycles the persisted value
  await itemApp.vt.waitForRender()
  assert.equal(itemModel.state().mode, 'item')
  assert.equal(itemModel.state().itemCursor, 2)
  for (let step = 0; step < 3; step += 1) mouseWheel(itemApp.vt, 0, 'down')
  await itemApp.vt.waitForRender()
  assert.ok(!itemApp.vt.getViewport().some(line => line.includes('›')),
    `the item-menu cursor is hidden:\n${itemApp.vt.getViewport().join('\n')}`)
  const ref = itemModel.state().layout.rows[0]!.left[0]!
  assert.equal(ref.tone, undefined)
  itemApp.vt.sendInput('\x1b[C')
  await itemApp.vt.waitForRender()
  assert.equal(itemModel.state().layout.rows[0]!.left[0]!.tone, undefined,
    'the first Right only restores the hidden item cursor')
  assert.equal(itemModel.isDirty(), false)
  assert.ok(itemApp.vt.getViewport().some(line => line.includes('›')), 'the restored frame paints the cursor')
  itemApp.vt.sendInput('\x1b[C') // second explicit Right: the real tone cycle
  await itemApp.vt.waitForRender()
  assert.equal(itemModel.state().layout.rows[0]!.left[0]!.tone, 'primary',
    'the second explicit Right executes the original model tone cycle')
  assert.equal(itemModel.isDirty(), true)
  itemApp.app.stop()
})

test('the empty Add search cursor names the selected Create row, never the inert placeholder', async () => {
  // 44x3: only the placeholder fits; the REAL selected create row must drive
  // cursor-follow (before this fix the placeholder carried the cursor and the
  // first Enter could activate a hidden Create option).
  const tiny = startApp(44, 3)
  const { model: tinyModel } = longRowPage(tiny.vt, tiny.app, { count: 1 })
  await tiny.vt.waitForRender()
  tiny.vt.sendInput('\r') // Row 1
  await tiny.vt.waitForRender()
  tiny.vt.sendInput('a')
  await tiny.vt.waitForRender()
  tiny.vt.sendInput('zzzz') // no matches: only Create rows remain
  await tiny.vt.waitForRender()
  assert.equal(tinyModel.state().mode, 'add')
  assert.ok(tinyModel.addMatches().length === 0)
  const noMatchView = tiny.vt.getViewport().join('\n')
  assert.ok(noMatchView.includes('+ Create Custom Text'),
    `cursor-follow reveals the real selected Create row at 44x3:\n${noMatchView}`)
  assert.ok(noMatchView.split('\n').some(line => line.includes('›') && line.includes('+ Create Custom Text')),
    `the marker is on the selected Create row, never the placeholder:\n${noMatchView}`)
  // Wheel up reveals the inert placeholder; the selected Create row is now
  // hidden, so the first Enter only restores it.
  mouseWheel(tiny.vt, 1, 'up')
  await tiny.vt.waitForRender()
  assert.ok(tiny.vt.getViewport().join('\n').includes('(no matching items)'))
  tiny.vt.sendInput('\r')
  await tiny.vt.waitForRender()
  assert.equal(tinyModel.state().mode, 'add', 'the first Enter never activates the hidden Create row')
  assert.ok(tiny.vt.getViewport().join('\n').split('\n')
    .some(line => line.includes('›') && line.includes('+ Create Custom Text')),
  'the restored frame paints the real selected Create row')
  tiny.vt.sendInput('\r')
  await tiny.vt.waitForRender()
  assert.equal(tinyModel.state().mode, 'create-name', 'the second explicit Enter creates')
  tiny.app.stop()

  // 44x4: the placeholder and the selected Create row are both painted; the
  // first Enter is a genuinely visible selection.
  const small = startApp(44, 4)
  const { model: smallModel } = longRowPage(small.vt, small.app, { count: 1 })
  await small.vt.waitForRender()
  small.vt.sendInput('\r')
  await small.vt.waitForRender()
  small.vt.sendInput('a')
  await small.vt.waitForRender()
  small.vt.sendInput('zzzz')
  await small.vt.waitForRender()
  const smallView = small.vt.getViewport().join('\n')
  assert.ok(smallView.includes('(no matching items)') && smallView.includes('+ Create Custom Text'),
    `both rows fit at 44x4:\n${smallView}`)
  assert.ok(smallView.split('\n').some(line => line.includes('›') && line.includes('+ Create Custom Text')))
  small.vt.sendInput('\r')
  await small.vt.waitForRender()
  assert.equal(smallModel.state().mode, 'create-name', 'the visible selected Create action runs on the first Enter')
  small.app.stop()
})
