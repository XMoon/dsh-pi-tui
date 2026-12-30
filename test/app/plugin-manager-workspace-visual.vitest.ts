/**
 * Embedded Plugin Manager visual suite (S4-D1 D1-A07/A13 + PR2): REAL
 * `TuiAltScreen` frames of the Settings workspace lease over the production
 * controller/panel at the frozen terminal matrix, section order, truthful
 * state chips, the atomic Experimental section, search/filter, mouse
 * selection and CJK truncation.
 * @module @xmoon76/dsh-pi-tui/plugin-manager-workspace-visual.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import { darkColors, lightColors } from '../../src/domain/display/theme.ts'
import { PluginManagerController } from '../../src/app/plugin-manager/controller.ts'
import { PluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { PluginBundleFact, PluginChangeFact, PluginManagerPort, PluginManagerSnapshot, PluginVersionListFact } from '../../src/runtime/plugin-manager-port.ts'
import { SELF_BUNDLE } from '../../src/app/plugin-manager/classify.ts'
import type { TuiApp } from '../../src/tui-app.ts'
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

const rowOf = (harness: WorkspaceHarness, text: string): number =>
  harness.viewport().findIndex(line => plain([line]).includes(text))

/** The DETAIL column of the painted frame as one whitespace-collapsed string.
 *  A dual grant shares each physical row with the List column, so a prose
 *  assertion must read only the column the sentence is painted in. */
const detailColumn = (harness: WorkspaceHarness): string => {
  const lines = harness.viewport().map(line => plain([line]))
  if (!harness.panel.contentLayout().dual) return lines.join(' ').replace(/\s+/gu, ' ').trim()
  // The focused pane header carries `[Details]`; the breadcrumb's own
  // `Details` word must not be mistaken for the column origin.
  const header = lines.findIndex(line => line.includes('[Details]'))
  assert.ok(header >= 0, `the focused Details pane header must be painted:\n${harness.view()}`)
  const start = Math.max(0, lines[header]!.indexOf('[Details]'))
  return lines.map(line => line.slice(start)).join(' ').replace(/\s+/gu, ' ').trim()
}

const press = (harness: WorkspaceHarness, row: number, col: number): void => {
  harness.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}
const release = (harness: WorkspaceHarness, row: number, col: number): void => {
  harness.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}



test('the four sections keep their order, truthful chips and the Experimental tail', async () => {
  const harness = await open({ columns: 140, rows: 40 })
  const view = harness.view()
  const indexOf = (text: string): number => view.indexOf(text)
  assert.ok(indexOf('TUI & Extensions') >= 0)
  assert.ok(indexOf('TUI & Extensions') < indexOf('Official DSH'))
  assert.ok(indexOf('Official DSH') < indexOf('Third-party'))
  assert.ok(indexOf('Third-party') < indexOf('Experimental'))
  assert.match(view, /\[current\]/, 'Current TUI is an explicit state chip')
  assert.match(view, /\[enabled\]/, 'a Host-enabled bundle is enabled, never "active"')
  assert.match(view, /\[disabled\]/, 'a Host-disabled bundle is disabled')
  assert.match(view, /\[available\]/, 'a missing official catalog entry is available')
  assert.doesNotMatch(view, /\[active\]/, 'enabled is never painted as an active/running chip')
  // The atomic Experimental section is the LAST group and carries all 14 Host
  // items; the two external children are last.
  assert.ok(view.includes('Experimental'))
  // The list abbreviates long identities; the ORDER is asserted on the model.
  const experimental = harness.controller.model().sections.at(-1)!.cards.map(card => card.name)
  assert.deepEqual(experimental, [...EXPERIMENTAL_NAMES])
})

test('the Detail is a truthful preview; official missing Install opens inspect/confirm/install', async () => {
  const harness = await open({ columns: 140, rows: 40 })
  harness.vt.sendInput('\x1b[F') // End: last experimental card
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const detail = harness.view()
  assert.match(detail, /Official DSH catalog entry/)
  assert.match(detail, /Availability\s+Missing/)
  assert.match(detail, /Install…/)
  assert.doesNotMatch(detail, /Status[^\n]*Active/)

  // The explicit Install action starts from the Host installTarget.
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const install = harness.view()
  assert.match(install, /Official catalog · @deepseek-ai\/dsh-subagent-claude-code/)
  assert.match(install, /offered version 0.2.1-rc.2/, 'the explicit official action already inspected the Host target')
  assert.match(install, /Install/)
  assert.match(plain([harness.viewport().at(-1)!]), /Esc/)
  harness.vt.sendInput('\r') // explicit install confirm
  await harness.waitForFrame()
  assert.equal(harness.installCalls.length, 1)
  assert.equal(harness.installCalls[0]!.spec, '@deepseek-ai/dsh-subagent-claude-code@0.2.1-rc.2')
  assert.match(harness.view(), /installed version 0.2.1-rc.2/)
})

test('search and the Tab status filter are local projections that keep identity', async () => {
  const harness = await open({ columns: 120, rows: 40 })
  harness.vt.sendInput('/')
  await harness.waitForFrame()
  for (const character of 'voice') harness.vt.sendInput(character)
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const searched = harness.view()
  assert.match(searched, /input-bundle/)
  assert.doesNotMatch(searched, /@vendor\/foo/, 'the query filters the section projection')
  assert.match(searched, /Experimental/)

  harness.vt.sendInput('/')
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b') // clear search, stay in the list
  await harness.waitForFrame()
  assert.match(harness.view(), /@vendor\/foo/, 'Esc clears the query')

  // Select an ENABLED card first: a filter keeps the selected identity while it
  // survives, and re-anchors on the nearest surviving card otherwise.
  harness.vt.sendInput('\x1b[H') // Home: the first card (self bundle, enabled)
  // Fixed wait with a stated window: Home is a semantic step whose repaint must be
  // observed before the filter assertion reads the frame.
  await harness.waitForFrame()
  const selected = harness.panel.selectedCardValue()
  assert.ok(selected !== undefined, 'the list has a selected identity')
  harness.vt.sendInput('\t') // All -> Enabled
  await harness.waitForFrame()
  assert.doesNotMatch(harness.view(), /\[disabled\]/, 'the Enabled projection excludes disabled cards')
  assert.match(harness.view(), /\[enabled\]/)
  assert.equal(harness.panel.selectedCardValue(), selected, 'the filter keeps the surviving identity selected')
  assert.equal(harness.snapshotCalls(), 1, 'filters are local projections, never a new inventory read')
  harness.vt.sendInput('\t') // Enabled -> Installed
  harness.vt.sendInput('\t') // Installed -> Available
  await harness.waitForFrame()
  assert.match(harness.view(), /\[available\]/, 'the Available projection keeps the catalog entries')
})

test('plugin search ranks official keys and keeps third-party proven/unverified navigation in painted order', async () => {
  const PROVEN_PREFIX = 'compact-proven'
  const PROVEN_SUBSTR = '@vendor/proven-compact'
  const UNVERIFIED_PREFIX = 'compact-unverified'
  const REFACTOR = '@vendor/refactor'
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: [
      bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui', rows: [] }),
      bundle({
        name: PROVEN_PREFIX, title: 'Proven prefix', source: 'file:/tmp/proven-prefix',
        rows: [{ rowId: 'row-other', moduleName: 'mod-other', title: 'Row Other' }],
      }),
      bundle({
        name: PROVEN_SUBSTR, title: 'Proven substring', description: 'continuous prose needle',
        source: 'file:/tmp/proven-substr',
        rows: [{ rowId: 'row-compact', moduleName: 'mod-proven', title: 'Row Proven', description: 'row prose needle' }],
      }),
      bundle({
        name: UNVERIFIED_PREFIX, title: 'Unverified prefix', installed: false, enabled: false,
        source: undefined, rows: [],
      }),
      bundle({
        name: REFACTOR, title: 'Refactor build', description: 'Refactoring prose',
        source: 'file:/tmp/refactor', rows: [],
      }),
    ],
    plugins: [],
  })
  const reads = harness.snapshotCalls()
  const search = async (query: string): Promise<void> => {
    harness.vt.sendInput('/')
    await harness.waitForFrame()
    for (const character of query) harness.vt.sendInput(character)
    await harness.waitForFrame()
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
  }
  const clear = async (): Promise<void> => {
    harness.vt.sendInput('/')
    await harness.waitForFrame()
    harness.vt.sendInput('\x1b')
    await harness.waitForFrame()
  }
  await search('comp')
  const comp = harness.view()
  assert.ok(
    comp.indexOf('Proven prefix') >= 0
    && comp.indexOf('Proven prefix') < comp.indexOf('Proven substring')
    && comp.indexOf('Proven substring') < comp.indexOf('Unverified origin')
    && comp.indexOf('Unverified origin') < comp.indexOf('Unverified prefix'),
    `third-party proven cards keep rank order before the unverified partition:\n${comp}`,
  )
  assert.equal(harness.panel.selectedCardValue(), `bundle:${PROVEN_PREFIX}`)
  harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  assert.equal(harness.panel.selectedCardValue(), `bundle:${PROVEN_SUBSTR}`, 'Down reaches the second proven row')
  harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  assert.equal(harness.panel.selectedCardValue(), `bundle:${UNVERIFIED_PREFIX}`,
    'Down crosses Unverified origin in painted order, not the raw relevance order')
  harness.vt.sendInput('\x1b[A')
  await harness.waitForFrame()
  assert.equal(harness.panel.selectedCardValue(), `bundle:${PROVEN_SUBSTR}`, 'Up returns to the proven partition')
  harness.vt.sendInput('\x1b[F')
  await harness.waitForFrame()
  assert.equal(harness.panel.selectedCardValue(), `bundle:${UNVERIFIED_PREFIX}`, 'End selects the painted tail')
  harness.vt.sendInput('\x1b[H')
  await harness.waitForFrame()
  assert.equal(harness.panel.selectedCardValue(), `bundle:${PROVEN_PREFIX}`, 'Home selects the painted head')

  await clear()
  await search('contnd')
  assert.ok(!harness.view().includes('Proven substring'),
    'scattered description letters must not fuzzy-match substring-only prose')
  await clear()
  await search('prose needle')
  assert.match(harness.view(), /Proven substring/u, 'contiguous description words still match')
  await clear()
  await search('rcomp')
  assert.match(harness.view(), /Proven substring/u, 'rowId participates as a fuzzy identity key')
  await clear()
  await search('proven needle')
  assert.match(harness.view(), /Proven substring/u, 'every term must match a key')
  await clear()
  await search('fab')
  assert.ok(!harness.view().includes('Refactor build'), 'fab must not match inside Refactor build')
  assert.equal(harness.snapshotCalls(), reads, 'plugin search never requests another Host inventory')
})

const hexToRgb = (hex: string): number =>
  (parseInt(hex.slice(1, 3), 16) << 16) | (parseInt(hex.slice(3, 5), 16) << 8) | parseInt(hex.slice(5, 7), 16)

test('the page paints the live palette tokens in dark, light and custom themes', async () => {
  for (const [theme, palette] of [['dark', darkColors], ['light', lightColors]] as const) {
    const harness = await open({ columns: 120, rows: 30 })
    harness.app.applyTheme(theme)
    await harness.waitForFrame()

    const chipRow = rowOf(harness, '[current]')
    const chipCol = plain([harness.viewport()[chipRow]!]).indexOf('[current]')
    assert.equal(harness.vt.getCellFgRgb(chipRow, chipCol), hexToRgb(palette.textMuted),
      `${theme}: a state chip uses the textMuted role`)

    const paneRow = rowOf(harness, '[Plugins]')
    const paneCol = plain([harness.viewport()[paneRow]!]).indexOf('[Plugins]')
    assert.equal(harness.vt.getCellFgRgb(paneRow, paneCol), hexToRgb(palette.primary),
      `${theme}: the focused pane label uses primary`)

    harness.app.applyTheme('dark')
    harness.app.dispose()
    started.delete(harness)
  }

  const harness = await open({ columns: 120, rows: 30 })
  const custom = { ...darkColors, primary: '#445566', textMuted: '#112233' }
  harness.app.applyPalette(custom)
  await harness.waitForFrame()
  const chipRow = rowOf(harness, '[current]')
  const chipCol = plain([harness.viewport()[chipRow]!]).indexOf('[current]')
  assert.equal(harness.vt.getCellFgRgb(chipRow, chipCol), hexToRgb('#112233'), 'custom textMuted is live')
  const paneRow = rowOf(harness, '[Plugins]')
  const paneCol = plain([harness.viewport()[paneRow]!]).indexOf('[Plugins]')
  assert.equal(harness.vt.getCellFgRgb(paneRow, paneCol), hexToRgb('#445566'), 'custom primary is live')
  harness.app.applyTheme('dark')
  harness.app.dispose()
  started.delete(harness)
})

test('reader exemption warnings are visible on the page', async () => {
  const harness = await open({ columns: 120, rows: 30, exemptionWarnings: ['unreadable exemption record'] })
  assert.match(harness.view(), /version exemptions: unreadable exemption record/,
    'the model reader warning reaches the plugin notice row')
  assert.match(plain([harness.viewport().at(-1)!]), /Back \[Esc\]/u, 'the warning never displaces the last-row Action Bar')
})

test('mouse selection is not an action; a second click enters Details and actions dispatch', async () => {
  const harness = await open({ columns: 140, rows: 40 })
  const targetRow = rowOf(harness, '@vendor/foo')
  assert.ok(targetRow >= 0)
  // The click must land on the REAL painted cell of the plugin content (the
  // >=120 projection keeps the Categories rail, so the list starts at x=24).
  const targetColumn = plain([harness.viewport()[targetRow]!]).indexOf('@vendor/foo')
  assert.ok(targetColumn >= 24, `the card is painted inside the plugin content:\n${harness.view()}`)
  press(harness, targetRow, targetColumn)
  release(harness, targetRow, targetColumn)
  await harness.waitForFrame()
  assert.match(harness.view(), /> @vendor\/foo/, 'a single click selects only')
  assert.equal(harness.setBundle.length, 0, 'a single click never toggles')

  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.match(harness.view(), /\[Details\]/, 'Enter takes the Details focus')
  assert.match(harness.view(), /Enable…/)
  // A click on the painted action line dispatches the SAME intent as Enter.
  const enableRow = rowOf(harness, 'Enable…')
  assert.ok(enableRow >= 0)
  const enableColumn = plain([harness.viewport()[enableRow]!]).indexOf('Enable…')
  press(harness, enableRow, enableColumn)
  release(harness, enableRow, enableColumn)
  await harness.waitForFrame()
  assert.deepEqual(harness.setBundle, [{ name: '@vendor/foo', enabled: true }])
})

test('a model refresh whose repaint has NOT run refuses a click on the old Enable action', async () => {
  let enabled = false
  const setBundle: Array<{ name: string; enabled: boolean }> = []
  const snapshotOf = (): PluginManagerSnapshot => ({
    bundles: [bundle({ name: '@vendor/foo', enabled, source: 'file:/tmp/foo' })],
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: [],
    exemptionWarnings: [],
  })
  const change = (): PluginChangeFact => ({ changed: true, application: 'applied', stage: 'enable', target: '@vendor/foo' })
  const port: PluginManagerPort = {
    snapshot: async () => snapshotOf(),
    readInventory: async () => {
      const { bundles, plugins } = snapshotOf()
      return { bundles, plugins }
    },
    readPluginRows: async () => snapshotOf().plugins,
    inspect: async () => ({ status: 'refused', problem: 'unknown', reason: 'not used' }),
    setBundleEnabled: async (name, next) => { setBundle.push({ name, enabled: next }); enabled = next; return change() },
    setPluginEnabled: async () => change(),
    removeBundle: async () => ({ ...change(), stage: 'remove' }),
    startInstall: async () => ({ ...change(), stage: 'install' }),
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: () => () => {},
    listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'the fixture has no updatable bundle', attempts: [] }),
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  })
  const panel = new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  })
  const paint = (): string[] => {
    // The embedded page only paints inside its granted local viewport.
    panel.setViewport({ width: 120, rows: 40, allowDual: true })
    return panel.render(120)
  }
  try {
  controller.open()
  await vi.waitFor(() => assert.equal(controller.model().cards[0]?.name, '@vendor/foo'))
  paint() // the frame must exist before any body-based admission
  panel.handleInput('\r') // Details
  const painted = paint().map(line => line.replace(/\x1b\[[0-9;]*m/g, ''))
  const actionRow = painted.findIndex(line => line.includes('Enable…'))
  assert.ok(actionRow >= 0, `the detail paints Enable…:\n${painted.join('\n')}`)

  // The Host invalidation changes the authoritative model; the panel's queued
  // repaint has NOT run yet, so the painted action still reads Enable….
  enabled = true
  controller.refresh()
  await vi.waitFor(() => assert.equal(controller.model().cards[0]?.enabled, true, 'the authoritative model changed'))

  const col = painted[actionRow]!.indexOf('Enable…') + 1
  panel.onCellPress(col, actionRow)
  panel.onCellClick(col, actionRow)
  assert.deepEqual(setBundle, [], 'the stale Enable… click must not become a Disable on the newer model')
  const fresh = paint().map(line => line.replace(/\x1b\[[0-9;]*m/g, ''))
  const disableRow = fresh.findIndex(line => line.includes('Disable…'))
  assert.ok(disableRow >= 0)
  const disableCol = fresh[disableRow]!.indexOf('Disable…') + 1
  panel.onCellPress(disableCol, disableRow)
  panel.onCellClick(disableCol, disableRow)
  await vi.waitFor(() => assert.deepEqual(setBundle, [{ name: '@vendor/foo', enabled: false }]))
  } finally {
    controller.dispose()
    panel.dispose()
  }
})

test('CJK identities stay width-safe in the list and complete in Detail/copy', async () => {
  const longName = '@vendor/非常长的中文插件名称用于截断验证'
  const harness = await open({
    columns: 44,
    rows: 20,
    bundles: [
      bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui' }),
      bundle({ name: longName, title: longName, source: 'https://user:secret@example.com/foo.git' }),
    ],
    plugins: [],
  })
  for (const line of harness.viewport()) {
    assert.ok(visibleWidth(line) <= 44, `line exceeds 44 columns: ${JSON.stringify(line)}`)
  }
  const cjkLine = plain([harness.viewport()[rowOf(harness, '非常长')]!])
  assert.match(cjkLine, /\[(current|enabled|disabled|available)\]/,
    'the status chip stays whole beside the long CJK identity')
  // With only two cards, Down selects the CJK bundle; Enter opens Detail.
  harness.vt.sendInput('\x1b[B')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  const detail = harness.view()
  assert.ok(detail.replace(/\s+/g, '').includes(longName), `the complete CJK identity is readable:\n${detail}`)
  // The ordinary Detail now places its action group right after Status; the
  // Source facts (including the masked URL) stay reachable through the SAME
  // existing Detail scroll.
  let maskedSeen = false
  let scrollPages = 0
  while (!maskedSeen && scrollPages < 12) {
    const text = harness.view()
    maskedSeen = /https:\/\/\*\*\*@example\.com\/foo\.git/.test(text.replace(/\s+/g, ''))
    if (maskedSeen) break
    harness.vt.sendInput('\x1b[6~')
    await harness.waitForFrame()
    scrollPages += 1
  }
  assert.ok(maskedSeen, `URL credentials are masked:\n${harness.view()}`)
  assert.doesNotMatch(harness.view(), /secret/)
  // Back at the top the action group is already reachable at 44x20.
  for (let page = 0; page < 12 && !/Actions/.test(harness.view()); page += 1) {
    harness.vt.sendInput('\x1b[5~')
    await harness.waitForFrame()
  }
  const withActions = harness.view()
  assert.match(withActions, /Actions/, 'the action block is reachable at 44x20')
  assert.match(withActions, /(Back|Remove|Enable)/, 'an action is painted at 44x20')
  harness.vt.sendInput('c')
  await harness.waitForFrame()
  assert.equal(harness.copied[0], `${longName}\nsource: https://***@example.com/foo.git`)
})

// ── B03 Auto Review safety confirmation (D2-2) ─────────────────────────────

const AUTO_REVIEW_VISUAL = '@deepseek-ai/dsh-experimental-auto-review'

async function selectCard(harness: WorkspaceHarness, value: string): Promise<void> {
  for (let step = 0; step < 30; step += 1) {
    if (harness.panel.selectedCardValue() === value) return
    harness.vt.sendInput('\x1b[B')
    await harness.waitForFrame()
  }
  assert.fail(`card ${value} was not selectable`)
}

test('risk confirmation keeps the frozen warning readable with Cancel default at 80×10 and 44×20', async () => {
  const warning = 'Disabling Auto Review can change existing Auto sessions to Full access. Auto Review is not a sandbox. Continue?'
  for (const [columns, rows] of [[80, 10], [44, 20]] as const) {
    const harness = await open({
      columns,
      rows,
      bundles: [
        bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui', rows: [{ rowId: 'tui-app', moduleName: SELF_BUNDLE, entryId: 'e-tui' }] }),
        bundle({ name: '@deepseek-ai/dsh-base', availability: 'installation', source: undefined }),
        bundle({
          name: AUTO_REVIEW_VISUAL,
          official: true,
          availability: 'installation',
          installed: false,
          optional: true,
          removable: false,
          enabled: true,
          source: undefined,
          rows: [{ rowId: 'auto-review', moduleName: AUTO_REVIEW_VISUAL, entryId: 'e-auto', title: 'Auto Review' }],
        }),
        ...EXPERIMENTAL_NAMES.filter(name => name !== AUTO_REVIEW_VISUAL).map(name => bundle({
          name,
          official: true,
          availability: 'missing',
          installed: false,
          optional: true,
          removable: false,
          source: undefined,
          installTarget: { spec: `${name}@0.2.1-rc.2`, version: '0.2.1-rc.2' },
        })),
      ],
      plugins: [
        row({ entryId: 'e-tui', moduleName: SELF_BUNDLE, patchId: 'tui-app' }),
        row({ entryId: 'e-auto', moduleName: AUTO_REVIEW_VISUAL, patchId: 'auto-review', enabled: true, fiberPhase: 'active' }),
      ],
    })
    await selectCard(harness, `bundle:${AUTO_REVIEW_VISUAL}`)
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
    // A short screen may reveal the selected Detail action first; Enter is the
    // ONE admission path for both the reveal and the explicit action.
    for (let step = 0; step < 3 && harness.panel.currentView() === 'details'; step += 1) {
      harness.vt.sendInput('\r')
      await harness.waitForFrame()
    }
    assert.equal(harness.panel.currentView(), 'confirm', `${columns}x${rows} opens the shared confirmation`)
    const frame = harness.view()
    assert.doesNotMatch(frame, /\[Details\]/, 'the confirmation is a page, not a detail overlay')
    // The frozen consequence is fully carried by the painted frame; a long
    // wrap is allowed, a missing/truncated word is not.
    const compacted = frame.replace(/\s+/gu, ' ')
    assert.ok(compacted.includes(warning), `${columns}x${rows} must paint the whole consequence:\n${frame}`)
    // The warning really wears the semantic warning token.
    const warningRow = rowOf(harness, 'Disabling Auto Review')
    assert.ok(warningRow >= 0, `${columns}x${rows} must paint the warning:\n${frame}`)
    const warningCol = plain([harness.viewport()[warningRow]!]).indexOf('Disabling Auto Review')
    assert.equal(harness.vt.getCellFgRgb(warningRow, warningCol), hexToRgb(darkColors.warning),
      `${columns}x${rows} paints the consequence in warning ink`)
    // Cancel is the default and the visible primary is never Enter-confirmed
    // by accident.
    assert.match(plain([harness.viewport().at(-1)!]), /Enter confirm/)
    harness.vt.sendInput('\r') // default Cancel
    await harness.waitForFrame()
    assert.equal(harness.panel.currentView(), 'details')
    assert.deepEqual(harness.setBundle, [], `${columns}x${rows} default Cancel writes nothing`)
    for (let step = 0; step < 3 && harness.panel.currentView() === 'details'; step += 1) {
      harness.vt.sendInput('\r') // Disable… again (reveal then dispatch on short screens)
      await harness.waitForFrame()
    }
    assert.equal(harness.panel.currentView(), 'confirm')
    const confirmFrame = harness.view()
    if (/PgUp\/PgDn details/u.test(plain([harness.viewport().at(-1)!]))) {
      // A short screen scrolls the explanation; after scrolling to the end the
      // entire consequence remains readable, and the pinned choices stay.
      harness.vt.sendInput('\x1b[6~')
      await harness.waitForFrame()
      assert.match(plain([harness.viewport().at(-1)!]), /Cancel \[Esc\]/)
    }
    assert.match(confirmFrame, /Disable Auto Review/)
    started.delete(harness)
    harness.app.dispose()
  }
})

// ── D3-0: bounded capability copy stays readable on the real page ──────────

const INSPECTOR = '@deepseek-ai/dsh-experimental-inspector-profile'

test('the Inspector surface/risk copy is fully readable (scrolled) at 80×24, 72×24 and 44×20', async () => {
  for (const [columns, rows] of [[80, 24], [72, 24], [44, 20]] as const) {
    const harness = await open({
      columns,
      rows,
      bundles: [
        bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui' }),
        bundle({ name: '@deepseek-ai/dsh-base', availability: 'installation', source: undefined }),
        bundle({
          name: INSPECTOR,
          official: true,
          availability: 'installation',
          installed: false,
          optional: true,
          removable: false,
          enabled: true,
          source: undefined,
        }),
      ],
      plugins: [],
    })
    harness.vt.sendInput('\x1b[F') // End: the Inspector card is the last row
    await harness.waitForFrame()
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
    // Read the Detail through its pages: the ordinary Detail now places its
    // action group right after Status, so the capability copy is reached by
    // the SAME existing scroll and can span a page break.
    const pages: string[] = []
    let riskInk: number | undefined
    for (let page = 0; page < 12; page += 1) {
      const lines = harness.viewport()
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= columns, `${columns}x${rows} capability copy never exceeds the width: ${JSON.stringify(line)}`)
      }
      pages.push(detailColumn(harness))
      if (riskInk === undefined) {
        const row = lines.findIndex(line => plain([line]).includes('Requires Web transport'))
        if (row >= 0) {
          const col = plain([lines[row]!]).indexOf('Requires Web transport')
          riskInk = harness.vt.getCellFgRgb(row, col)
        }
      }
      harness.vt.sendInput('\x1b[6~')
      await harness.waitForFrame()
    }
    const read = pages.join(' ').replace(/\s+/gu, ' ')
    assert.match(read, /TUI surface Browser\/Node Inspector has no PiTui inspection page\./u,
      `${columns}x${rows} exposes the surface fact via the existing Detail scroll`)
    assert.match(read, /Risk Requires Web transport; captureFetch may expose unredacted debugging data\./u)
    assert.match(read, /Host activation is not qualified here\./u)
    // The Risk fact keeps the semantic warning ink (not a text/dim token).
    assert.equal(riskInk, hexToRgb(darkColors.warning),
      `${columns}x${rows} paints the hazard in warning ink`)
    started.delete(harness)
    harness.app.dispose()
  }
})

test('keeps its unverified host limit visible in the real Detail', async () => {
  const harness = await open({
    columns: 80,
    rows: 24,
    bundles: [
      bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui' }),
      bundle({
        name: INSPECTOR,
        official: true,
        availability: 'missing',
        installed: false,
        optional: true,
        removable: false,
        source: undefined,
        installTarget: { spec: `${INSPECTOR}@0.2.1-rc.2`, version: '0.2.1-rc.2' },
      }),
    ],
    plugins: [],
  })
  harness.vt.sendInput('\x1b[F')
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  // The ordinary Detail places its action group after Status, so the bounded
  // capability facts are read through the existing Detail scroll across pages.
  const pages: string[] = []
  for (let page = 0; page < 12; page += 1) {
    pages.push(detailColumn(harness))
    harness.vt.sendInput('\x1b[6~')
    await harness.waitForFrame()
  }
  const frame = pages.join(' ').replace(/\s+/gu, ' ')
  assert.match(frame, /TUI surface Browser\/Node Inspector has no PiTui inspection page\./u)
  assert.match(frame, /Risk Requires Web transport; captureFetch may expose unredacted debugging data\./u)
  assert.match(frame, /Host activation is not qualified here\./u)
  assert.doesNotMatch(frame, /Host capability not yet qualified for TUI/u)
})

test('the hidden-bundle search hint is discoverable WITHOUT scrolling at 80×24, 72×24 and 44×20', async () => {
  const hidden = '@deepseek-ai/dsh-experimental-hidden-optional'
  for (const [columns, rows] of [[80, 24], [72, 24], [44, 20]] as const) {
    // Enough visible cards that a tail-placed hint would sit below the list
    // viewport: discoverability must not depend on list paging.
    const visible = Array.from({ length: 14 }, (_, index) => bundle({
      name: `@vendor/visible-${index}`,
      title: `Visible bundle ${index}`,
      source: `file:/tmp/visible-${index}`,
    }))
    const harness = await open({
      columns,
      rows,
      bundles: [
        bundle({ name: SELF_BUNDLE, source: 'file:/tmp/tui', rows: [{ rowId: 'tui-app', moduleName: SELF_BUNDLE, entryId: 'e-tui' }] }),
        ...visible,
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
    // First frame, no key pressed: the untouched list is the Host default
    // listing and the ONE search hint sits at the TOP of the list body, so it
    // is painted even though the visible cards exceed the viewport.
    const view = harness.view()
    assert.match(view, /\/ searches hidden/u,
      `${columns}x${rows} must reveal the explicit search route without scrolling:\n${view}`)
    const hintRow = rowOf(harness, '/ searches hidden')
    const firstCardRow = rowOf(harness, 'Visible bundle 0')
    assert.ok(hintRow >= 0, `${columns}x${rows} paints the search hint`)
    assert.ok(firstCardRow > hintRow,
      `${columns}x${rows} places the hint above the card list, never below its viewport (hint ${hintRow}, first card ${firstCardRow})`)
    assert.doesNotMatch(view, new RegExp(hidden.replace('/', '\\/')),
      `${columns}x${rows} keeps the default-hidden bundle out of the untouched list`)
    started.delete(harness)
    harness.app.dispose()
  }
})

// ── S5-PR2: the Update page at the frozen terminal matrix ──────────────────

const UPDATE_SIZES = [[200, 50], [120, 40], [100, 40], [80, 24], [80, 10], [72, 24], [44, 20]] as const

/** A painted primary ACTION row (the withheld explanation merely names it). */
function primaryActionPainted(text: string): boolean {
  return /^\s*(?:> )?Confirm update\s*$/mu.test(text)
}

function updatableBundles(): readonly PluginBundleFact[] {
  return [bundle({
    name: 'updatable',
    update: 'registry',
    version: '1.0.0',
    source: 'https://registry.example/updatable',
    enabled: false,
  })]
}

function updateVersions(): PluginVersionListFact {
  return {
    status: 'listed',
    installed: '1.0.0',
    registry: 'https://user:secret@registry.example/really/long/registry/path/',
    attempts: [{ registry: 'https://user:secret@registry.example/really/long/registry/path/' }],
    versions: [
      {
        version: '1.1.0',
        publishedAt: '2026-01-02T03:04:05.000Z',
        tags: ['latest'],
        prerelease: false,
        bundle: true,
      },
      {
        version: '1.2.0-rc.1',
        tags: ['next'],
        prerelease: true,
        deprecated: '这是一个较长的弃用说明，仅用于视觉换行验证。',
        bundle: false,
      },
    ],
    omitted: 0,
  }
}

async function enterUpdate(harness: WorkspaceHarness): Promise<void> {
  harness.vt.sendInput('\r') // Details on the first (only) card
  await harness.waitForFrame()
  harness.vt.sendInput('\x1b[B') // Disable… -> Check updates…
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.panel.currentView(), 'update')
}

async function completeUpdate(harness: WorkspaceHarness): Promise<void> {
  await enterUpdate(harness)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'confirm')
  harness.vt.sendInput('\x1b[A') // Cancel -> Confirm update
  await harness.waitForFrame()
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  await vi.waitFor(() => assert.equal(harness.controller.updateView()?.phase, 'done'))
  await harness.waitForFrame()
}

test('the Update page keeps the Settings skeleton, ONE cursor, a pinned bar and masked facts at every size', async () => {
  for (const [columns, rows] of UPDATE_SIZES) {
    const harness = await open({
      columns,
      rows,
      bundles: updatableBundles(),
      plugins: [],
      versionsImpl: async () => updateVersions(),
    })
    await enterUpdate(harness)
    const view = harness.viewport()
    const text = plain(view)
    assert.match(plain([view[0]!]), /Settings · Plugins/u, `${columns}x${rows} header`)
    assert.match(plain([view.at(-1)!]), /Esc/u, `${columns}x${rows} keeps the real Esc on the last row`)
    for (const [index, line] of view.entries()) {
      assert.ok(visibleWidth(line) <= columns, `${columns}x${rows} line ${index} exceeds the width`)
    }
    assert.equal(text.split('\n').filter(line => /^> /u.test(line)).length, 1,
      `${columns}x${rows} has exactly ONE active indicator`)
    assert.ok(text.includes('Update bundle · updatable'), `${columns}x${rows} fixed identity header`)
    assert.ok(text.includes('1.1.0'), `${columns}x${rows} paints the target version`)
    if (rows >= 24) {
      assert.ok(text.includes('Installed'), `${columns}x${rows} paints the installed version fact`)
    }
    assert.ok(!text.includes('secret'), `${columns}x${rows} never leaks registry credentials`)
    if (rows >= 24) {
      assert.ok(text.includes('bundle: yes'), `${columns}x${rows} paints the bundle fact`)
      assert.ok(text.includes('prerelease'), `${columns}x${rows} paints the prerelease fact`)
      assert.ok(text.includes('弃用说明'), `${columns}x${rows} paints the CJK deprecation text`)
    }

    // Enter selects the version and opens the confirmation; Cancel is default.
    harness.vt.sendInput('\r')
    await harness.waitForFrame()
    assert.equal(harness.controller.updateView()?.phase, 'confirm', `${columns}x${rows} confirmation`)
    const confirm = plain(harness.viewport())
    const flatConfirm = confirm.replace(/\s+/gu, ' ')
    assert.match(confirm, /> Cancel/u, `${columns}x${rows} defaults to Cancel`)
    if (primaryActionPainted(confirm)) {
      // The dangerous primary is painted ONLY with its whole consequence.
      assert.ok(flatConfirm.includes('Plugins may stop during the update.'), `${columns}x${rows} shows the consequence with the primary`)
      assert.ok(flatConfirm.includes('a restart may be required.'), `${columns}x${rows} shows the whole warning with the primary`)
    }
    harness.vt.sendInput('\r') // default Cancel
    await harness.waitForFrame()
    assert.equal(harness.controller.updateView()?.phase, 'selecting', `${columns}x${rows} Cancel never writes`)
    assert.equal(harness.updateCalls.length, 0)
    started.delete(harness)
    harness.app.dispose()
  }
})

test('a short confirmation frame withholds the dangerous primary until the whole warning fits', async () => {
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: updatableBundles(),
    plugins: [],
    versionsImpl: async () => ({
      status: 'listed',
      installed: '1.0.0',
      registry: 'https://registry.example/',
      attempts: [{ registry: 'https://registry.example/' }],
      versions: [{ version: '1.1.0-rc.1', tags: ['next'], prerelease: true, bundle: true }],
      omitted: 0,
    }),
  })
  await enterUpdate(harness)
  // The only target is a prerelease: no default selection, an explicit choice.
  assert.equal(harness.controller.updateView()?.selectedExactVersion, undefined)
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.equal(harness.controller.updateView()?.phase, 'confirm')

  // A too-short body cannot show the whole warning: the primary is withheld.
  harness.panel.setViewport({ width: 80, rows: 5, allowDual: false })
  const tiny = plain(harness.panel.render(80))
  assert.ok(!primaryActionPainted(tiny), 'the dangerous primary is not painted when clipped')
  assert.ok(tiny.includes('Enlarge the terminal'), 'the frame states why the primary is withheld')
  assert.ok(tiny.includes('> Cancel'), 'Cancel stays the reachable choice')

  // A frame that fits the whole warning paints the primary (and the prerelease warning).
  harness.panel.setViewport({ width: 80, rows: 24, allowDual: false })
  const tall = plain(harness.panel.render(80))
  const flatTall = tall.replace(/\s+/gu, ' ')
  assert.ok(primaryActionPainted(tall), 'the primary returns when its warning is fully readable')
  assert.ok(flatTall.includes('This is a prerelease version'), 'the prerelease risk is explicit')
  assert.ok(flatTall.includes('Plugins may stop during the update.'), 'the standard consequence is explicit')
  assert.ok(flatTall.includes('a restart may be required.'), 'the whole warning is visible')
})

test('the completed Update result explains restart guidance and every package failure fact', async () => {
  const logPath = '/tmp/dsh-profile/logs/pnpm-update-123.log'
  const harness = await open({
    columns: 200,
    rows: 50,
    bundles: updatableBundles(),
    plugins: [],
    versionsImpl: async () => updateVersions(),
    updateImpl: async () => ({
      from: '1.0.0',
      to: '1.1.0',
      step: 'install',
      result: {
        changed: true,
        application: 'restart-required',
        stage: 'install',
        target: 'updatable@1.1.0',
        bundle: 'updatable',
        version: '1.1.0',
        restartReason: 'host-module',
        packageResult: {
          exitCode: 1,
          output: 'pnpm failed',
          truncated: true,
          logPath,
          kind: 'network',
          timedOut: true,
          unmet: 'unexpected-package',
          incompatible: [{
            name: 'dep',
            version: '1.0.0',
            runtimeVersion: '0.3.0-rc.3',
            requirements: { 'engines.dsh': '>=9' },
          }],
        },
      },
    }),
  })
  await completeUpdate(harness)
  const view = harness.view()
  assert.match(view, /Restart\s+Changed a module already loaded by the Host — restart DSH to apply/u)
  assert.match(view, /Package failure\s+network/u)
  assert.match(view, /Timeout\s+Package command timed out/u)
  assert.match(view, /Unmet\s+unexpected-package/u)
  assert.match(view, /Incompatible\s+dep@1\.0\.0 rejects DSH 0\.3\.0-rc\.3/u)
  assert.match(view, /Full log\s+\/tmp\/dsh-profile\/logs\/pnpm-update-123\.log/u)
  for (const line of harness.viewport()) assert.ok(visibleWidth(line) <= 200)
  for (const theme of ['light', 'dark'] as const) {
    harness.app.applyTheme(theme)
    await harness.waitForFrame()
    const themed = harness.view()
    assert.match(themed, /Restart\s+Changed a module already loaded by the Host — restart DSH to apply/u)
    assert.match(themed, /Package failure\s+network/u)
    for (const line of harness.viewport()) assert.ok(visibleWidth(line) <= 200)
  }
  for (const [columns, rows] of [[120, 40], [80, 24], [44, 20]] as const) {
    harness.vt.resize(columns, rows)
    await harness.waitForFrame()
    for (const line of harness.viewport()) {
      assert.ok(visibleWidth(line) <= columns, `${columns}x${rows} line exceeds the frame: ${plain([line])}`)
    }
  }
})

test('a restart-required Update result without a Host reason still shows restart guidance', async () => {
  const harness = await open({
    columns: 120,
    rows: 40,
    bundles: updatableBundles(),
    plugins: [],
    versionsImpl: async () => updateVersions(),
    updateImpl: async () => ({
      from: '1.0.0',
      to: '1.1.0',
      step: 'install',
      result: {
        changed: true,
        application: 'restart-required',
        stage: 'install',
        target: 'updatable@1.1.0',
        bundle: 'updatable',
        version: '1.1.0',
      },
    }),
  })
  await completeUpdate(harness)
  assert.match(harness.view(), /Restart\s+Restart DSH to apply/u)
})

test('the SAME Detail paints Host installed/selected and CURRENT Client status separately (PR-4)', async () => {
  let observations: import('../../src/app/client-extensions/mount-owner.ts').ClientExtensionObservation[] = [
    { packageName: '@r8/a', phase: 'active', entryId: 'client-a', configRevision: 3 },
  ]
  let revision = 1
  const listeners = new Set<() => void>()
  const source: import('../../src/app/client-extensions/mount-owner.ts').ClientExtensionObservationSource = {
    observation: () => observations,
    revision: () => revision,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const harness = await open({
    columns: 160,
    rows: 40,
    bundles: [bundle({ name: '@r8/a', enabled: true, installed: true })],
    plugins: [],
    clientExtensions: () => source,
  })
  // The real 160-column Settings layout paints an elastic 54-column List pane; the
  // source-labelled Client signal must be reachable BEFORE opening Detail.
  assert.match(harness.view(), /Client:act/u, 'the real wide List pane carries the compact Client status')
  harness.vt.sendInput('\r')
  await harness.waitForFrame()
  assert.match(harness.view(), /Host package\s+Installed/u)
  assert.match(harness.view(), /Host profile\s+Selected/u)
  assert.match(harness.view(), /This Client \.\/tui\s+Active/u)

  observations = [{ packageName: '@r8/a', phase: 'error', entryId: 'client-a', reason: 'apply failed' }]
  revision += 1
  for (const listener of [...listeners]) listener()
  await harness.waitForFrame()
  assert.match(harness.view(), /This Client \.\/tui\s+Error/u)
  assert.match(harness.view(), /Client reason\s+apply failed/u)
  assert.match(harness.view(), /Client:err/u, 'the real List pane follows the same observation revision')
  assert.match(harness.view(), /Host profile\s+Selected/u, 'a Client error never rewrites the Host selection')

  // At 120 columns the List is 39 cells: the Client suffix yields so the name
  // keeps its readable floor, while the Detail still carries the Client state.
  harness.vt.resize(120, 40)
  await harness.waitForFrame()
  const narrowLayout = harness.panel.contentLayout()
  assert.equal(narrowLayout.leftWidth, 39)
  const lines = harness.viewport().map(line => plain([line]))
  const headerRow = lines.findIndex(line => line.includes('[Details]'))
  assert.ok(headerRow >= 0, `the dual pane header must be painted:\n${harness.view()}`)
  const listStart = lines[headerRow]!.indexOf('Plugins')
  assert.ok(listStart >= 0)
  const narrowList = lines.map(line => line.slice(listStart, listStart + narrowLayout.leftWidth)).join('\n')
  assert.match(narrowList, /@r8\/a/u, 'the plugin name stays readable')
  assert.doesNotMatch(narrowList, /Client:/u, 'the Client suffix does not squeeze the 39-cell List')
  assert.match(harness.view(), /This Client \.\/tui\s+Error/u, 'the Detail keeps the Client state')

  // A present but EMPTY observation source is the initial inventory-read-failed
  // shape, not a proven negative opt-in.
  observations = []
  revision += 1
  for (const listener of [...listeners]) listener()
  await harness.waitForFrame()
  assert.match(harness.view(), /This Client \.\/tui\s+Unavailable/u)
  assert.match(harness.view(), /Client reason[\s]+the CURRENT Client has not observed[\s]+this package yet/u)
  assert.match(harness.view(), /Host profile\s+Selected/u)

  // Only a successful discovery outcome may paint the negative opt-in fact.
  observations = [{ packageName: '@r8/a', phase: 'not-opted-in' }]
  revision += 1
  for (const listener of [...listeners]) listener()
  await harness.waitForFrame()
  assert.match(harness.view(), /This Client \.\/tui\s+Not opted in/u)
  assert.doesNotMatch(harness.view(), /Client reason\s+the CURRENT Client has not observed/u)
})
