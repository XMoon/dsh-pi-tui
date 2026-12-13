/** Source-qualified theme catalog, resolution and filesystem trust boundary. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { customThemesDir } from '../../src/client/theme/files.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { resolveThemeSelection, themePickerRows } from '../../src/app/surface/theme-selection.ts'
import { themeDisplayName } from '../../src/tui/pickers/theme-menu.ts'

// Every catalog read uses the real filesystem under an owned home, never the
// developer's theme directory. Both names are needed by os.homedir on the
// supported platforms. The lifecycle restores them before removing the root.
function isolatedThemeHome(t: { onTestFinished(fn: () => unknown): void }): string {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-theme-selection-')
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  life.defer(() => {
    for (const name of ['HOME', 'USERPROFILE'] as const) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  })
  process.env.HOME = home
  process.env.USERPROFILE = home
  const dir = customThemesDir()
  assert.equal(dir, join(home, '.dsh-pi-tui', 'themes'), 'the real loader must use the owned home')
  mkdirSync(dir, { recursive: true })
  return dir
}

test('catalog labels stay unique without changing the selectable identities', (t) => {
  const dir = isolatedThemeHome(t)
  const files = ['dark', 'X', 'X (plugin)', 'Y']
  for (const name of files) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify({ name, colors: { primary: '#112233' } }))
  }
  const registry = new ThemeRegistry()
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
})

test('a retired plugin theme identity cannot resolve to a same-label replacement', (t) => {
  isolatedThemeHome(t)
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

test('a persisted `file:` value cannot resolve a traversal or symlink outside the themes directory', (t) => {
  const dir = isolatedThemeHome(t)
  // Real valid files on both sides of the directory boundary: refusal must
  // not be caused by an absent or malformed target.
  const outside = join(dirname(dir), 'escape.json')
  writeFileSync(outside, JSON.stringify({ name: 'escape', colors: { primary: '#0a0b0c' } }))
  writeFileSync(join(dir, 'safe.json'), JSON.stringify({ name: 'safe', colors: { primary: '#010203' } }))
  const selection = resolveThemeSelection('file:safe', undefined)
  assert.equal(selection?.kind, 'file')
  assert.equal(selection?.palette.primary, '#010203')

  for (const value of [
    'file:..', 'file:.', 'file:../escape', 'file:..\\escape',
    'file:sub/dir', 'file:sub\\dir', 'file:', 'file:a\u0000b', 'file:a\u001fb',
  ]) {
    assert.equal(resolveThemeSelection(value, undefined), undefined,
      `a traversal/unsafe file value must not resolve: ${JSON.stringify(value)}`)
  }

  symlinkSync(outside, join(dir, 'link.json'))
  assert.equal(resolveThemeSelection('file:link', undefined), undefined,
    'a symlink to the real valid file outside the themes directory must not resolve')
})
