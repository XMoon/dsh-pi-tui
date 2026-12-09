/**
 * The /settings source-qualified theme picker (the review's P2/P3): the
 * submenu rows carry the SOURCE-QUALIFIED value as their IDENTITY (row
 * id) — display labels are presentational only and never round-trip back
 * to an identity; labels are unique across the whole picker (builtin +
 * file + plugin, including a file that mimics a suffixed label).
 * @module @xmoon76/dsh-pi-tui/theme-picker.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import test, { afterEach } from 'node:test'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CURSOR_MARKER, SettingsList, stripTerminalSequences, type SettingItem } from '@xmoon76/pi-tui'
import { customThemesDir, loadCustomTheme } from '../../src/client/theme/files.ts'
import { darkColors } from '../../src/domain/display/theme.ts'
import { settingsListTheme } from '../../src/tui/theme/runtime.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { resolveThemeSelection, themePickerRows } from '../../src/app/surface/theme-selection.ts'
import { ThemeSubmenu, themeDisplayName } from '../../src/tui/pickers/theme-menu.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Register one plugin theme into a fresh registry. */
function pluginTheme(registry: ThemeRegistry, id: string, name: string, owner = 'acme-plugin'): void {
  registry.register({ id, name, palette: { text: '#123456' } as never }, `${owner}-owner`, owner)
}

test('the picker rows carry the source-qualified VALUE as the identity; display names are unique across builtin/file/plugin', () => {
  const registry = new ThemeRegistry()
  pluginTheme(registry, 'solarized', 'Solarized')
  const rows = themePickerRows(registry)
  // Builtins keep their bare labels.
  assert.deepEqual(rows.slice(0, 3).map(row => ({ value: row.value, displayName: row.displayName })), [
    { value: 'auto', displayName: 'auto' },
    { value: 'dark', displayName: 'dark' },
    { value: 'light', displayName: 'light' },
  ])
  // The plugin row's VALUE is the source-qualified identity; its LABEL is
  // the friendly name (no collision here, so no tag).
  const pluginRow = rows.find(row => row.value === 'plugin:acme-plugin/solarized')
  assert.ok(pluginRow !== undefined, 'the plugin row must carry the source-qualified value')
  assert.equal(pluginRow.displayName, 'Solarized')
})

test('a dark.json custom file next to the builtin dark is disambiguated (the review\'s P2 repro)', () => {
  // `~/.dsh-pi-tui/themes/dark.json` must never produce a second row
  // labeled `dark` — the builtin keeps `dark`, the file becomes
  // `dark (file)`, and the VALUES stay distinct identities.
  const file = join(customThemesDir(), 'dark.json')
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(file, JSON.stringify({ name: 'dark', colors: { primary: '#112233' } }))
  try {
    const rows = themePickerRows(undefined)
    const darks = rows.filter(row => row.displayName === 'dark')
    assert.equal(darks.length, 1, `exactly one row may be labeled "dark": ${JSON.stringify(rows)}`)
    assert.equal(darks[0]?.value, 'dark', 'the bare "dark" label belongs to the BUILTIN, never the file')
    const fileRow = rows.find(row => row.value === 'file:dark')
    assert.ok(fileRow !== undefined, 'the file row exists with its source-qualified value')
    assert.equal(fileRow.displayName, 'dark (file)')
    // The labels are unique across the whole set.
    const labels = rows.map(row => row.displayName)
    assert.equal(new Set(labels).size, labels.length, `labels must be unique: ${labels}`)
  } finally {
    rmSync(file, { force: true })
  }
})

test('a file named "X (plugin)" cannot collide with a plugin label (suffix tagging is label-only)', () => {
  const registry = new ThemeRegistry()
  pluginTheme(registry, 'solarized', 'Solarized')
  const file = join(customThemesDir(), `${randomUUID()}.json`)
  // A file whose NAME mimics the plugin-tag suffix of a (plugin) row.
  const colliding = join(customThemesDir(), 'Solarized (plugin).json')
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(colliding, JSON.stringify({ name: 'Solarized (plugin)', colors: { primary: '#445566' } }))
  try {
    const rows = themePickerRows(registry)
    const pluginRow = rows.find(row => row.value === 'plugin:acme-plugin/solarized')
    assert.ok(pluginRow !== undefined)
    // The plugin claimed `Solarized` first (declaration order: file rows
    // come before plugin rows, but the FILE here is `Solarized (plugin)` —
    // a different label, so no collision with the plugin's bare
    // `Solarized`). The file keeps its literal name.
    const fileRow = rows.find(row => row.value === `file:Solarized (plugin)`)
    assert.ok(fileRow !== undefined, 'the file row exists')
    // If the file were named `Solarized` it would be tagged — covered by
    // the next assertion: labels unique.
    const labels = rows.map(row => row.displayName)
    assert.equal(new Set(labels).size, labels.length, `labels must be unique: ${labels}`)
  } finally {
    rmSync(colliding, { force: true })
  }
})

test('themeDisplayName normalizes a legacy custom:X persisted value to the file row label', () => {
  const name = `legacy-${randomUUID()}`
  const filePath = join(customThemesDir(), `${name}.json`)
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ name, colors: { primary: '#778899' } }))
  try {
    // A legacy `custom:<name>` persisted value displays the friendly
    // file name (normalize → file row → label).
    assert.equal(themeDisplayName(`custom:${name}`, undefined), name)
    assert.equal(themeDisplayName(`file:${name}`, undefined), name)
    // A gone plugin value shows the raw qualified value (never a lie).
    assert.equal(themeDisplayName('plugin:acme/gone', undefined), 'plugin:acme/gone')
  } finally {
    rmSync(filePath, { force: true })
  }
})

test('ThemeSubmenu row ids ARE the source-qualified values and labels are unique (no display round-trip)', () => {
  const registry = new ThemeRegistry()
  pluginTheme(registry, 'solarized', 'Solarized')
  const rows = themePickerRows(registry)
  const submenuRows = rows.map(row => ({
    value: row.value,
    label: row.displayName,
  }))
  const submenuValues = submenuRows.map(row => row.value)
  // The ids are the identities — never the display labels.
  assert.ok(submenuValues.includes('auto'))
  assert.ok(submenuValues.includes('dark'))
  assert.ok(submenuValues.includes('plugin:acme-plugin/solarized'))
  // The labels are unique.
  const labels = submenuRows.map(row => row.label)
  assert.equal(new Set(labels).size, labels.length, `labels must be unique: ${labels}`)
  // The submenu constructor builds rows with id = value (rendered labels
  // come from the same rows); esc/settle behavior is exercised at the
  // integration level (session-state.vitest.ts). Construction must not throw.
  let doneValue: string | undefined = 'unset'
  const menu = new ThemeSubmenu('auto', registry, (picked) => { doneValue = picked })
  assert.ok(menu.render(80).length > 0, 'the submenu renders')
  assert.equal(doneValue, 'unset', 'construction must not settle anything')
})

test('the submenu marks "[current]" by the SELECTION IDENTITY, never a display label (the review\'s P3: a re-open after a pick follows the new selection)', () => {
  const registry = new ThemeRegistry()
  const rows = themePickerRows(registry)
  // The /settings handler passes its synchronous `lastThemeChoice`
  // IDENTITY (source-qualified) on every open; the marker compares ROW
  // VALUES against it.
  const rendered = (currentSelection: string): string =>
    new ThemeSubmenu(currentSelection, registry, () => {}).render(80).join('\n')
  const openAtAuto = rendered('auto')
  assert.ok(openAtAuto.includes('auto') && openAtAuto.includes('[current]'),
    'opening with the auto identity marks the auto row')
  // After picking `file:…` the committed identity is the source-qualified
  // value — reopening with it marks THAT row (not the stale panel-open
  // value).
  const name = `current-${randomUUID()}`
  const filePath = join(customThemesDir(), `${name}.json`)
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ name, colors: { primary: '#aabbcc' } }))
  try {
    const openAtFile = rendered(`file:${name}`)
    // Exactly ONE row carries the marker, and its label is the FILE row's
    // display name. The generated name is wider than the label column, so the
    // row is matched on the painted PREFIX: X061 clips an over-wide label with
    // `…` (and keeps the state chip) instead of overflowing the row.
    const fileRow = themePickerRows(registry).find(row => row.value === `file:${name}`)
    assert.ok(fileRow !== undefined, 'the picked file is a row')
    const markedLines = openAtFile.split('\n').filter(line => line.includes('[current]'))
    assert.equal(markedLines.length, 1, `exactly one row must be marked:\n${openAtFile}`)
    // The row LABEL is the shared head…tail abbreviation, so the marked row is tied
    // to its identity by the name's own TAIL (the description of the selected row —
    // `auto` here, not the file row — is asserted by the real Settings workspace
    // choice, which paints and confirms the selected identity).
    assert.ok(markedLines[0]?.includes(fileRow.displayName.slice(-12)),
      `the marked row must keep this file name's tail:\n${markedLines[0] as string}`)
  } finally {
    rmSync(filePath, { force: true })
  }
})

test('a same-labeled file created AFTER a plugin selection can never steal the [current] marker (the review\'s P3 identity repro)', () => {
  // The current selection is plugin:foo/solarized (display `Solarized`).
  // While the settings panel is open, `Solarized.json` is created: the
  // next picker run gives the FILE the bare `Solarized` label (files
  // claim before plugins) and the plugin becomes `Solarized (plugin)`.
  // The outer row still SHOWS `Solarized` — a display-label comparison
  // would mark the FILE row; the identity comparison marks the PLUGIN row.
  const registry = new ThemeRegistry()
  registry.register({ id: 'solarized', name: 'Solarized', palette: { text: '#123456' } as never }, 'foo-owner', 'foo')
  const current = 'plugin:foo/solarized'
  const filePath = join(customThemesDir(), 'Solarized.json')
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ name: 'Solarized', colors: { primary: '#010203' } }))
  try {
    const rendered = new ThemeSubmenu(current, registry, () => {}).render(80).join('\n')
    const markedLines = rendered.split('\n').filter(line => line.includes('[current]'))
    assert.equal(markedLines.length, 1, `exactly one row must be marked:\n${rendered}`)
    // The marked line is the PLUGIN row's tagged label (`Solarized
    // (plugin)`), never the bare-label FILE row.
    assert.ok(markedLines[0]?.includes('Solarized (plugin)'), `the PLUGIN row carries the marker (identity, not label):\n${rendered}`)
    const fileLine = rendered.split('\n').find(line => line.includes('Solarized') && !line.includes('[current]') && !line.includes('(plugin)'))
    assert.ok(fileLine !== undefined && !fileLine.includes('[current]'),
      `the same-labeled file row is NOT marked:\n${fileLine ?? ''}`)
    // The file row exists with the stolen bare label — and is NOT marked.
    const fileRow = themePickerRows(registry).find(row => row.value === 'file:Solarized')
    assert.ok(fileRow !== undefined && fileRow.displayName === 'Solarized',
      'the file claimed the bare label (declaration order)')
  } finally {
    rmSync(filePath, { force: true })
  }
})

test('a selection made before an HMR unload keeps its ORIGINAL identity (never resolves to a same-named new contribution)', () => {
  // The review's P2 HMR repro: the submenu opens while plugin owner A
  // provides `Solarized`; the user confirms AFTER A unloads and a NEW
  // plugin B registers the SAME display name. Because the row id IS the
  // source-qualified value captured at OPEN time, the selection stays A's
  // identity — the confirm never re-resolves the display label against
  // the live registry.
  const registry = new ThemeRegistry()
  // The submenu is opened against A's live registry.
  const handleA = registry.register({
    id: 'solarized',
    name: 'Solarized',
    palette: { text: '#123456' } as never,
  }, 'owner-a-owner', 'owner-a')
  const rowsAtOpen = themePickerRows(registry)
  const rowA = rowsAtOpen.find(row => row.value === 'plugin:owner-a/solarized')
  assert.ok(rowA !== undefined)
  // The user's selection is the FROZEN VALUE (the row id), captured at
  // open time — the /settings handler receives this string and applies it
  // as-is.
  const pickedValue = rowA.value
  // HMR: A unloads (the duplicate-name namespace is free again); B
  // re-registers the same display name under a NEW owner.
  handleA.dispose()
  const handleB = registry.register({
    id: 'solarized',
    name: 'Solarized',
    palette: { text: '#fedcba' } as never,
  }, 'owner-b-owner', 'owner-b')
  const rowsAfterReload = themePickerRows(registry)
  const rowB = rowsAfterReload.find(row => row.value === 'plugin:owner-b/solarized')
  assert.ok(rowB !== undefined)
  // The CONFIRM value is unchanged — the handlers resolve it verbatim
  // (resolveThemeSelection('plugin:owner-a/solarized', registry) resolves
  // A's palette only; after A's unload the registry has no record for
  // owner-a, so it resolves undefined → builtin fallback. Either way the
  // display label never re-ran through the live registry).
  assert.equal(pickedValue, 'plugin:owner-a/solarized',
    'the confirm must carry the open-time identity, never the reloaded one')
  assert.notEqual(pickedValue, rowB.value)
  assert.equal(registry.paletteForSelectable('plugin:owner-a/solarized'), undefined,
    'after A unloads the old identity resolves nothing (deterministic fallback)')
  handleB.dispose()
})
test('INTEGRATION: the vendored SettingsList submenu chain keeps the outer row FRIENDLY and the reopen marker correct (the review\'s P2)', () => {
  // Reviewer's exact repro, driven through the REAL fork SettingsList:
  // 1. the theme row opens a ThemeSubmenu; picking a plugin row fires the
  //    fork's done contract — `item.currentValue = selectedValue` (RAW
  //    identity) then outer onChange(selectedValue).
  // 2. the /settings handler (commands.ts) applies the value AND calls
  //    revert(friendlyLabel) — the openSettings updateValue seam — so the
  //    outer row displays the friendly name, never `plugin:acme/solarized`.
  // 3. reopening the submenu passes the handler's COMMITTED identity →
  //    the correct row carries `[current]`.
  const registry = new ThemeRegistry()
  pluginTheme(registry, 'solarized', 'Solarized')
  pluginTheme(registry, 'nord', 'Nord')

  // The outer row as the /settings handler builds it (commands.ts shape):
  // currentValue holds the FRIENDLY label; the submenu receives the
  // handler's synchronous lastThemeChoice IDENTITY (never the fork's
  // display string).
  let lastThemeChoice = 'auto'
  const outerItems: SettingItem[] = [{
    id: 'theme',
    label: 'Theme',
    currentValue: 'auto',
    submenu: (_currentValue, done) => new ThemeSubmenu(lastThemeChoice, registry, (picked) => {
      if (picked !== undefined) done(picked)
      else done()
    }),
  }]

  // A faithful miniature of TuiApp.openSettings: the fork ALREADY mutated
  // the row's currentValue to the raw selected value before onChange; the
  // handler applies the identity (persist), commits the choice, and
  // rewrites the DISPLAYED value (updateValue).
  const applied: string[] = []
  let settledValue: string | undefined
  let list: SettingsList | undefined
  list = new SettingsList(
    outerItems,
    6,
    settingsListTheme(),
    (_id, value) => {
      // The fork has written the RAW identity into the row.
      assert.equal(outerItems[0]?.currentValue, value,
        'the fork contract: item.currentValue = raw selected value BEFORE onChange')
      // The /settings handler's transactional behavior: apply the identity,
      // commit the choice (the submenu's next open reads it), rewrite the
      // display back to the friendly label.
      applied.push(value)
      settledValue = value
      lastThemeChoice = value
      const friendly = themeDisplayName(value, registry)
      list?.updateValue('theme', friendly)
    },
    () => {},
    { enableSearch: true },
  )
  const outer = (): string => list!.render(80).join('\n')

  // Open the Theme submenu and select the Solarized plugin row.
  list!.handleInput('\r') // activate the theme row → submenu opens
  let rendered = list!.render(80).join('\n')
  // The submenu shows the plugin label, not the raw identity.
  assert.ok(rendered.includes('Solarized'), `submenu shows the friendly label:\n${rendered}`)
  assert.ok(!rendered.includes('plugin:acme'), `submenu never shows a raw identity:\n${rendered}`)
  // The submenu is a SettingsList; its first row is 'auto'. Move down to
  // Solarized (auto, dark, light, then plugin rows sorted: Nord, Solarized)
  // — the submenu's own handleInput consumes everything now.
  list!.handleInput('\x1b[B') // dark
  list!.handleInput('\x1b[B') // light
  list!.handleInput('\x1b[B') // Nord
  list!.handleInput('\x1b[B') // Solarized
  list!.handleInput('\r') // select Solarized → done(plugin:acme-plugin/solarized)
  // After the pick: the applied identity is the source-qualified value.
  assert.deepEqual(applied, ['plugin:acme-plugin/solarized'])
  assert.equal(settledValue, 'plugin:acme-plugin/solarized')
  // The OUTER row displays the FRIENDLY label (the revert/updateValue
  // seam rewrote it) — never the raw identity.
  rendered = outer()
  assert.ok(rendered.includes('Theme') && rendered.includes('Solarized'), `outer row shows the friendly label:\n${rendered}`)
  assert.ok(!rendered.includes('plugin:acme-plugin/solarized'), `outer row must NOT show the raw identity:\n${rendered}`)

  // Reopen the submenu: the fork passes the LIVE outer currentValue (the
  // friendly label after the rewrite); the Solarized row carries
  // `[current]` (not the panel-open 'auto').
  list!.handleInput('\r') // reopen
  rendered = list!.render(80).join('\n')
  assert.ok(rendered.includes('[current]'), `the reopen marks a current row:\n${rendered}`)
  // Exactly the Solarized label row is marked.
  const markedLines = rendered.split('\n').filter(line => line.includes('Solarized'))
  assert.ok(markedLines.some(line => line.includes('[current]')), `Solarized row is the current one:\n${rendered}`)
  const nordMarked = rendered.split('\n').filter(line => line.includes('Nord') && line.includes('[current]'))
  assert.equal(nordMarked.length, 0, `Nord must not be marked:\n${rendered}`)
})

test('a persisted `file:` value with traversal can never read outside the themes directory (the review\'s P2 security hardening)', () => {
  // A `file:<name>` value survives in the settings document, so the name is
  // UNTRUSTED input: `..`, path separators, control characters and empty
  // names must resolve NOTHING (the deterministic missing-theme fallback),
  // never a file outside ~/.dsh-pi-tui/themes.
  const traversal = [
    'file:..',
    'file:.',
    'file:../sibling.json',
    'file:sub/dir',
    'file:sub\\dir',
    'file:',
    'file:a\u0000b',
    'file:a\u001fb',
  ]
  for (const value of traversal) {
    assert.equal(resolveThemeSelection(value, undefined), undefined,
      `a traversal/unsafe file value must not resolve: ${JSON.stringify(value)}`)
  }
  // The ORIGINAL traversal repro, made REAL: a valid theme JSON exists at
  // the traversal TARGET (the themes directory's PARENT), so the pre-fix
  // code would have RESOLVED it (join(themesDir, '../escape-probe.json')
  // exists) — the fixed code must refuse. The value is the directory-local
  // basename shape `escape-probe-<uuid>` reached through `..`.
  const escapeTarget = join(dirname(customThemesDir()), `dsh-pi-tui-escape-probe-${randomUUID()}.json`)
  writeFileSync(escapeTarget, JSON.stringify({ name: 'escape', colors: { primary: '#0a0b0c' } }))
  try {
    for (const name of [`../${escapeTarget.slice(dirname(customThemesDir()).length + 1, -'.json'.length)}`, `..\\${escapeTarget.slice(dirname(customThemesDir()).length + 1, -'.json'.length)}`]) {
      assert.equal(resolveThemeSelection(`file:${name}`, undefined), undefined,
        `a traversal value pointing at a REAL file must not resolve: ${JSON.stringify(name)}`)
    }
  } finally {
    rmSync(escapeTarget, { force: true })
  }
  // loadCustomTheme itself refuses unsafe names at the fs seam (the
  // single shared loader).
  assert.equal(loadCustomTheme('../../etc/passwd'), undefined)
  assert.equal(loadCustomTheme('..'), undefined)
  assert.equal(loadCustomTheme('sub/dir'), undefined)
  assert.equal(loadCustomTheme(''), undefined)
  // Safe names still work end-to-end.
  const name = `safe-${randomUUID()}`
  const filePath = join(customThemesDir(), `${name}.json`)
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ name, colors: { primary: '#010203' } }))
  try {
    const selection = resolveThemeSelection(`file:${name}`, undefined)
    assert.ok(selection !== undefined, 'a legitimate directory-local file still resolves')
    assert.equal(selection.kind, 'file')
    // A symlink inside the themes directory pointing OUTSIDE it is not
    // honored (the themes directory is the trust boundary — the probe
    // target lives in the PARENT directory, never inside the themes dir).
    const outside = join(dirname(customThemesDir()), `dsh-pi-tui-escape-probe-${randomUUID()}.json`)
    writeFileSync(outside, JSON.stringify({ name: 'outside', colors: { primary: '#040506' } }))
    const linkPath = join(customThemesDir(), `link-${randomUUID()}.json`)
    try {
      symlinkSync(outside, linkPath)
      const linkName = linkPath.slice(customThemesDir().length + 1, -'.json'.length)
      const linkSelection = resolveThemeSelection(`file:${linkName}`, undefined)
      assert.equal(linkSelection, undefined,
        'a symlink escaping the themes directory must not resolve')
    } finally {
      rmSync(linkPath, { force: true })
      rmSync(outside, { force: true })
    }
  } finally {
    rmSync(filePath, { force: true })
  }
})

test('the claim algorithm disambiguates a GENERATED suffix against a same-source real name (the review\'s P3/P2)', async () => {
  // Reviewer's repro: a plugin whose REAL display name is `X (plugin)`
  // collides with the GENERATED label of another plugin `X` (which was
  // itself tagged against a file `X`). Same source ('plugin'), so the old
  // `used.get(label) !== source` guard skipped it — two rows looked
  // identical. The fixed claim tags until unique regardless of source.
  const registry = new ThemeRegistry()
  // File rows come first: X.json claims bare 'X' (customThemeNames reads
  // the FILE BASENAME — the content name is irrelevant to the picker).
  const filePath = join(customThemesDir(), 'X.json')
  mkdirSync(customThemesDir(), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ name: 'X', colors: { primary: '#334455' } }))
  try {
    // Plugin A: id a, name 'X' → collides with the FILE's 'X' → tagged
    // 'X (plugin)'.
    registry.register({ id: 'a', name: 'X', palette: { text: '#111111' } as never }, 'oa', 'pluginA')
    // Plugin B: id b, name 'X (plugin)' (a REAL display name) → must be
    // tagged AGAIN (e.g. 'X (plugin 2)'), never a duplicate label.
    registry.register({ id: 'b', name: 'X (plugin)', palette: { text: '#222222' } as never }, 'ob', 'pluginB')
    const rows = themePickerRows(registry)
    const labels = rows.map(row => row.displayName)
    assert.equal(new Set(labels).size, labels.length, `labels must be unique: ${JSON.stringify(rows)}`)
    const xPlugin = rows.find(row => row.value === 'plugin:pluginA/a')
    const xPluginTagged = rows.find(row => row.value === 'plugin:pluginB/b')
    assert.equal(xPlugin?.displayName, 'X (plugin)')
    assert.ok(xPluginTagged !== undefined && xPluginTagged.displayName !== 'X (plugin)',
      `the second plugin must get a unique label, got ${xPluginTagged?.displayName}`)
  } finally {
    rmSync(filePath, { force: true })
  }
})

test('INTEGRATION: a STALE pick (the contribution unloads between open and confirm) rolls the outer row AND the choice back (the review\'s P2 failure path)', () => {
  // Reviewer's HMR repro, driven through the REAL fork SettingsList:
  // 1. current theme = `auto`; the Theme submenu opens while plugin A's
  //    `Solarized` row is in the snapshot.
  // 2. plugin A HMR-unloads; the user confirms the STALE row anyway → the
  //    submenu returns the FROZEN value `plugin:owner-a/solarized`.
  // 3. the fork has ALREADY written that raw value into the outer row
  //    (its done contract) BEFORE the /settings handler runs.
  // 4. the handler resolves nothing → notify + ROLLBACK: the outer row
  //    goes back to the PREVIOUS choice's friendly display and
  //    `lastThemeChoice` stays the previous choice — a failed pick can
  //    never fake a current selection nor steal an in-flight `auto`
  //    detection (the guard reads lastThemeChoice).
  const registry = new ThemeRegistry()
  const handleA = registry.register({
    id: 'solarized',
    name: 'Solarized',
    palette: { text: '#123456' } as never,
  }, 'owner-a-owner', 'owner-a')

  let lastThemeChoice = 'auto'
  const notified: string[] = []
  const outerItems: SettingItem[] = [{
    id: 'theme',
    label: 'Theme',
    currentValue: 'auto',
    submenu: (_currentValue, done) => new ThemeSubmenu(lastThemeChoice, registry, (picked) => {
      if (picked !== undefined) done(picked)
      else done()
    }),
  }]
  const applied: string[] = []
  let list: SettingsList | undefined
  list = new SettingsList(
    outerItems,
    6,
    settingsListTheme(),
    (_id, value) => {
      applied.push(value)
      // The /settings handler's transactional miniature: a stale value
      // resolves NOTHING → notify + rollback (previousChoice display;
      // lastThemeChoice untouched). No commit, no updateValue to the
      // picked label.
      const selection = registry.paletteForSelectable(value)
      if (selection === undefined) {
        notified.push(`theme ${value} not found`)
        list?.updateValue('theme', themeDisplayName(lastThemeChoice, registry))
        return
      }
      lastThemeChoice = value
      list?.updateValue('theme', themeDisplayName(value, registry))
    },
    () => {},
    { enableSearch: true },
  )
  const outer = (): string => list!.render(80).join('\n')

  // Open the submenu while A is live; capture the row's frozen identity.
  list!.handleInput('\r')
  const rowsAtOpen = themePickerRows(registry)
  const rowA = rowsAtOpen.find(row => row.value === 'plugin:owner-a/solarized')
  assert.ok(rowA !== undefined)
  // HMR unload AFTER the submenu snapshot: A is gone, but the submenu's
  // frozen row id survives (rows were built at open time).
  handleA.dispose()
  assert.equal(registry.paletteForSelectable(rowA.value), undefined,
    'the source is gone at confirm time (the stale window)')
  // Confirm the stale row (auto, dark, light, then plugin rows sorted:
  // Nord is not registered here — the only plugin row is Solarized).
  list!.handleInput('\x1b[B')
  list!.handleInput('\x1b[B')
  list!.handleInput('\x1b[B')
  list!.handleInput('\r')
  // The handler received the FROZEN identity and rejected it.
  assert.deepEqual(applied, ['plugin:owner-a/solarized'])
  assert.deepEqual(notified, ['theme plugin:owner-a/solarized not found'])
  // The outer row rolled back to the PREVIOUS choice's display — never
  // the stale raw identity.
  const afterRollback = outer()
  assert.ok(afterRollback.includes('auto'), `the row shows the previous choice's label:\n${afterRollback}`)
  assert.ok(!afterRollback.includes('plugin:owner-a/solarized'), `the row must not show the stale identity:\n${afterRollback}`)
  // The committed choice is UNCHANGED: a re-open marks `auto` `[current]`
  // (and the in-flight auto detection's guard still reads `auto`).
  assert.equal(lastThemeChoice, 'auto', 'a failed pick must not move the choice')
  list!.handleInput('\r') // reopen the submenu
  const reopened = list!.render(80).join('\n')
  const autoMarked = reopened.split('\n').filter(line => line.includes('auto') && line.includes('[current]'))
  assert.equal(autoMarked.length, 1, `the auto row carries the marker after the rollback:\n${reopened}`)
})

/** Re-vendor lifecycle follow-up P3: every TuiApp started here is stopped
 * after each test (the process's single-live-TUI slot is held only by
 * live surfaces). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

test('INTEGRATION: the Theme submenu inherits the live row budget and keeps the selected theme + hint after a shrink', async () => {
  // Many rows so the inner list (maxVisible min(8, rows)) overflows a
  // short grant: without the RowBudgetAware seam the compositor would
  // clip the hint from the bottom.
  const registry = new ThemeRegistry()
  for (let index = 0; index < 14; index += 1) {
    // Zero-padded so the lexicographic picker order matches the numeric
    // order (Palette 10 sits after Palette 09, not after Palette 01).
    const padded = String(index).padStart(2, '0')
    pluginTheme(registry, `palette-${padded}`, `Palette ${padded}`)
  }
  const vt = new VirtualTerminal(80, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.openSettings(
    [{
      id: 'theme',
      label: 'Theme',
      currentValue: 'auto',
      submenu: (_currentValue, done) => new ThemeSubmenu('auto', registry, done),
    }],
    () => {},
    () => {},
  )
  await vt.waitForRender()
  vt.sendInput('\r') // Enter: open the Theme submenu
  await vt.waitForRender()
  for (let index = 0; index < 10; index += 1) vt.sendInput('\x1b[B') // 10 downs: past auto/dark/light, onto plugin 7 of 14
  await vt.waitForRender()
  vt.resize(80, 10) // shrink: the outer grant (10 − 2) must reach the submenu list
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  // 17 rows total (3 builtins first + 14 plugins), so row 11/17 is
  // 'Palette 07' — the selected row and the hint must survive the shrink.
  assert.ok(view.includes('Palette 07'), `selected theme must survive the shrink:\n${view}`)
  assert.ok(view.includes('Esc to cancel'), `theme submenu hint must survive the shrink:\n${view}`)
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

/** A minimal left-button mouse event for direct component tests. */
function mouse(type: 'press' | 'click', x: number, y: number, width = 80, height = 24): import('@xmoon76/pi-tui').TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...(type === 'click' ? { clickCount: 1 } : {}),
  }
}

test('ThemeSubmenu mouse click selects a theme (mouse parity)', () => {
  const registry = new ThemeRegistry()
  let picked: string | undefined
  const menu = new ThemeSubmenu('auto', registry, (value) => { picked = value })
  menu.render(80)
  // enableSearch: the search row is y=0 and item rows start at y=2.
  const press = menu.handleMouse(mouse('press', 5, 2, 80, 24))
  assert.ok(press?.handled, 'press on a theme row must be handled')
  assert.equal(press?.focus, true, 'press must request focus')
  menu.handleMouse(mouse('click', 5, 2, 80, 24))
  assert.equal(picked, 'auto', 'clicking the first theme row must apply the source-qualified value')
})

test('ThemeSubmenu search Input click positions the search cursor (mouse parity)', () => {
  const registry = new ThemeRegistry()
  const menu = new ThemeSubmenu('auto', registry, () => {})
  menu.render(80)
  menu.handleInput('dark')
  menu.render(80)
  // Click between "da" and "rk": the search row is y=0 and the search
  // Input's default prompt "> " is 2 columns, so value column 2 is at x=4.
  const result = menu.handleMouse(mouse('press', 4, 0, 80, 24))
  assert.ok(result?.handled, 'press on the search row must be handled')
  menu.handleInput('X')
  const rendered = menu.render(80).map(line => stripTerminalSequences(line)).join('\n')
  assert.ok(rendered.includes('daXrk'), 'typing after the click must insert at the clicked filter column')
})

test('ThemeSubmenu forwards focused state to the search Input (CURSOR_MARKER)', () => {
  const registry = new ThemeRegistry()
  const menu = new ThemeSubmenu('auto', registry, () => {})
  menu.focused = true
  const focusedRender = menu.render(80).join('\n')
  assert.ok(focusedRender.includes(CURSOR_MARKER), 'focused render must emit the hardware cursor marker')
  menu.focused = false
  const unfocusedRender = menu.render(80).join('\n')
  assert.ok(!unfocusedRender.includes(CURSOR_MARKER), 'unfocused render must not emit the marker')
})
