/** Source-qualified theme catalog, resolution and filesystem trust boundary. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { customThemesDir } from '../../src/client/theme/files.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { resolveThemeSelection, themePickerRows } from '../../src/app/surface/theme-selection.ts'
import { themeDisplayName } from '../../src/tui/pickers/theme-menu.ts'

test('catalog labels stay unique without changing the selectable identities', () => {
  const dir = customThemesDir()
  mkdirSync(dir, { recursive: true })
  const files = ['dark', 'X', 'X (plugin)', 'Y']
  for (const name of files) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify({ name, colors: { primary: '#112233' } }))
  }
  const registry = new ThemeRegistry()
  try {
    registry.register({ id: 'a', name: 'X', palette: { text: '#111111' } as never }, 'oa', 'pluginA')
    registry.register({ id: 'b', name: 'X (plugin)', palette: { text: '#222222' } as never }, 'ob', 'pluginB')
    registry.register({ id: 'c', name: 'Y', palette: { text: '#333333' } as never }, 'oc', 'pluginC')
    registry.register({ id: 'd', name: 'Y (plugin)', palette: { text: '#444444' } as never }, 'od', 'pluginD')
    const rows = themePickerRows(registry)
    const labels = rows.map(row => row.displayName)
    assert.equal(new Set(labels).size, labels.length)
    assert.deepEqual(rows.slice(0, 3).map(row => [row.value, row.displayName]), [
      ['auto', 'auto'], ['dark', 'dark'], ['light', 'light'],
    ])
    const label = (value: string) => rows.find(row => row.value === value)?.displayName
    assert.equal(label('file:dark'), 'dark (file)')
    assert.equal(label('file:X'), 'X')
    assert.equal(label('file:X (plugin)'), 'X (plugin)')
    assert.equal(label('plugin:pluginA/a'), 'X (plugin 2)')
    assert.equal(label('plugin:pluginB/b'), 'X (plugin) (plugin)')
    assert.equal(label('plugin:pluginC/c'), 'Y (plugin)')
    assert.equal(label('plugin:pluginD/d'), 'Y (plugin) (plugin)')
    assert.equal(resolveThemeSelection('file:X', registry)?.palette.primary, '#112233')
    assert.equal(resolveThemeSelection('plugin:pluginA/a', registry)?.palette.text, '#111111')
    assert.equal(resolveThemeSelection('plugin:pluginB/b', registry)?.palette.text, '#222222')
    assert.equal(themeDisplayName('custom:dark', registry), 'dark (file)')
    assert.equal(themeDisplayName('file:dark', registry), 'dark (file)')
  } finally {
    for (const name of files) rmSync(join(dir, name + '.json'), { force: true })
  }
})

test('a retired plugin theme identity cannot resolve to a same-label replacement', () => {
  const registry = new ThemeRegistry()
  const old = registry.register({ id: 'solarized', name: 'Solarized', palette: { text: '#123456' } as never }, 'owner-a-owner', 'owner-a')
  const captured = themePickerRows(registry).find(row => row.value === 'plugin:owner-a/solarized')
  assert.ok(captured)
  assert.equal(resolveThemeSelection(captured.value, registry)?.palette.text, '#123456')
  old.dispose()
  const replacement = registry.register({ id: 'solarized', name: 'Solarized', palette: { text: '#fedcba' } as never }, 'owner-b-owner', 'owner-b')
  try {
    assert.equal(resolveThemeSelection(captured.value, registry), undefined)
    assert.equal(themeDisplayName(captured.value, registry), captured.value)
    assert.equal(resolveThemeSelection('plugin:owner-b/solarized', registry)?.palette.text, '#fedcba')
  } finally {
    replacement.dispose()
  }
})

test('a persisted `file:` value with traversal can never read outside the themes directory', () => {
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
  mkdirSync(customThemesDir(), { recursive: true })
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
