/**
 * Unit tests for the split theme owners (TS8-E): background detection and the
 * neutral palette vocabulary (`domain/display/theme.ts`), custom theme
 * resolution/schema validation (`client/theme/files.ts`), environment
 * detection (`client/theme/environment.ts`) and live theme application
 * (`tui/theme/runtime.ts`).
 * @module @xmoon76/dsh-pi-tui/theme.vitest
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  darkColors,
  detectThemeFromBackground,
  lightColors,
  withSearchCurrentTokens,
} from '../../src/domain/display/theme.ts'
import {
  customThemesDir,
  loadCustomTheme,
  resolveCustomTheme,
  validateCustomTheme,
} from '../../src/client/theme/files.ts'
import { detectThemeFromColorFgBg, themeOptOut } from '../../src/client/theme/environment.ts'
import {
  color,
  setTheme,
} from '../../src/tui/theme/runtime.ts'

test('detectThemeFromBackground picks light for bright backgrounds', () => {
  assert.equal(detectThemeFromBackground({ r: 255, g: 255, b: 255 }), 'light')
  assert.equal(detectThemeFromBackground({ r: 0, g: 0, b: 0 }), 'dark')
  assert.equal(detectThemeFromBackground({ r: 120, g: 120, b: 120 }), 'dark')
  assert.equal(detectThemeFromBackground({ r: 140, g: 140, b: 140 }), 'light')
})

test('detectThemeFromColorFgBg reads the VT100 background index', () => {
  // Dark ANSI backgrounds: 0-6 and 8.
  assert.equal(detectThemeFromColorFgBg('15;0'), 'dark')
  assert.equal(detectThemeFromColorFgBg('15;4'), 'dark')
  assert.equal(detectThemeFromColorFgBg('15;8'), 'dark')
  // Light backgrounds: 7 (light grey) and 9-15.
  assert.equal(detectThemeFromColorFgBg('0;7'), 'light')
  // The three-part form (fg;default;bg) reads the LAST token.
  assert.equal(detectThemeFromColorFgBg('0;default;15'), 'light')
  // Unset or unparsable values leave the theme alone.
  assert.equal(detectThemeFromColorFgBg(undefined), undefined)
  assert.equal(detectThemeFromColorFgBg(''), undefined)
  assert.equal(detectThemeFromColorFgBg('not-a-number'), undefined)
})

test('themeOptOut honours NO_COLOR, FORCE_COLOR=0 and CI', () => {
  const saved = {
    NO_COLOR: process.env.NO_COLOR,
    FORCE_COLOR: process.env.FORCE_COLOR,
    CI: process.env.CI,
  }
  try {
    delete process.env.NO_COLOR
    delete process.env.FORCE_COLOR
    delete process.env.CI
    assert.equal(themeOptOut(), false, 'a clean environment keeps auto-detection')
    process.env.NO_COLOR = '1'
    assert.equal(themeOptOut(), true, 'NO_COLOR opts out')
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '0'
    assert.equal(themeOptOut(), true, 'FORCE_COLOR=0 opts out')
    delete process.env.FORCE_COLOR
    process.env.CI = '1'
    assert.equal(themeOptOut(), true, 'CI opts out')
    process.env.CI = '0'
    assert.equal(themeOptOut(), false, 'CI=0 keeps auto-detection')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('the palettes carry the diff tokens and custom themes may override them', () => {
  assert.equal(darkColors.diffAdded, '#4EC87E')
  assert.equal(darkColors.diffRemoved, '#E85454')
  assert.equal(lightColors.diffAdded, '#0E7A38')
  assert.equal(lightColors.diffRemoved, '#B91C1C')
  assert.ok('diffGutter' in lightColors && 'diffMeta' in lightColors, 'gutter/meta tokens exist')
  const file = validateCustomTheme({ name: 'solarized', base: 'light', colors: { diffAdded: '#859900', diffRemoved: '#DC322F' } })
  assert.ok(file)
  const resolved = resolveCustomTheme(file)
  assert.equal(resolved.diffAdded, '#859900')
  assert.equal(resolved.diffRemoved, '#DC322F')
  assert.equal(resolved.text, lightColors.text, 'unset tokens still inherit')
})

test('resolveCustomTheme merges overrides onto the base palette', () => {
  const resolved = resolveCustomTheme({ name: 'test', base: 'light', colors: { primary: '#FF0000' } })
  assert.equal(resolved.primary, '#FF0000')
  assert.equal(resolved.text, lightColors.text, 'unset tokens inherit the base')
  const darkResolved = resolveCustomTheme({ name: 'test', colors: { error: '#00FF00' } })
  assert.equal(darkResolved.error, '#00FF00')
  assert.equal(darkResolved.text, darkColors.text)
})

test('withSearchCurrentTokens inherits the matching family search block (perf plan S3)', () => {
  const withoutSearchTokens = (palette: typeof darkColors): typeof darkColors => {
    const {
      searchMatchFg: _matchFg,
      searchMatchBg: _matchBg,
      searchCurrentFg: _fg,
      searchCurrentBg: _bg,
      searchAnchorBg: _anchor,
      ...legacy
    } = palette
    void _matchFg
    void _matchBg
    void _fg
    void _bg
    void _anchor
    return legacy as typeof darkColors
  }
  const darkFamily = withSearchCurrentTokens(withoutSearchTokens(darkColors))
  assert.equal(darkFamily.searchMatchBg, darkColors.searchMatchBg, 'light ink inherits the dark-family ordinary block')
  assert.equal(darkFamily.searchMatchFg, darkColors.searchMatchFg)
  assert.equal(darkFamily.searchCurrentBg, darkColors.searchCurrentBg, 'light ink inherits the dark current block')
  assert.equal(darkFamily.searchCurrentFg, darkColors.searchCurrentFg)
  assert.equal(darkFamily.searchAnchorBg, darkColors.searchAnchorBg)
  const lightFamily = withSearchCurrentTokens(withoutSearchTokens(lightColors))
  assert.equal(lightFamily.searchMatchBg, lightColors.searchMatchBg, 'dark ink inherits the light-family ordinary block')
  assert.equal(lightFamily.searchMatchFg, lightColors.searchMatchFg)
  assert.equal(lightFamily.searchCurrentBg, lightColors.searchCurrentBg, 'dark ink inherits the light current block')
  assert.equal(lightFamily.searchCurrentFg, lightColors.searchCurrentFg)
  const explicit = withSearchCurrentTokens({ ...withoutSearchTokens(darkColors), searchCurrentBg: '#123456' })
  assert.equal(explicit.searchCurrentBg, '#123456', 'an explicit current token is never overwritten')
  assert.equal(explicit.searchCurrentFg, darkColors.searchCurrentFg, 'the omitted current sibling is filled')
  assert.equal(explicit.searchMatchBg, darkColors.searchMatchBg, 'custom Current colors do not replace normal tokens')
  const alphaLight = withSearchCurrentTokens({ ...withoutSearchTokens(darkColors), text: '#E0E0E0FF' })
  assert.equal(alphaLight.searchMatchBg, darkColors.searchMatchBg, '8-digit light-ink text picks the dark family')
  const alphaDark = withSearchCurrentTokens({ ...withoutSearchTokens(lightColors), text: '#1A1A1AFF' })
  assert.equal(alphaDark.searchMatchBg, lightColors.searchMatchBg, '8-digit dark-ink text picks the light family')
})

test('built-in search colors reach the VirtualTerminal as yellow and orange RGB cells', async () => {
  const vt = new VirtualTerminal(16, 1)
  try {
    for (const [mode, palette] of [['dark', darkColors], ['light', lightColors]] as const) {
      vt.reset()
      setTheme(mode)
      vt.write(`${color.searchMatch('match')}${color.searchCurrent('current')}`)
      await vt.flush()
      assert.equal(vt.getCellBgRgb(0, 0), Number.parseInt(palette.searchMatchBg!.slice(1), 16), `${mode} ordinary background`)
      assert.equal(vt.getCellFgRgb(0, 0), Number.parseInt(palette.searchMatchFg!.slice(1), 16), `${mode} ordinary foreground`)
      assert.equal(vt.getCellBold(0, 0), false, `${mode} ordinary match weight`)
      assert.equal(vt.getCellBgRgb(0, 5), Number.parseInt(palette.searchCurrentBg!.slice(1), 16), `${mode} current background`)
      assert.equal(vt.getCellFgRgb(0, 5), Number.parseInt(palette.searchCurrentFg!.slice(1), 16), `${mode} current foreground`)
      assert.equal(vt.getCellBold(0, 5), true, `${mode} current weight`)
    }
  } finally {
    vt.stop()
    setTheme('dark')
  }
})

test('custom search tokens survive validation, resolution, live theme apply and VirtualTerminal paint', async () => {
  const file = validateCustomTheme({
    name: 'find-colors',
    base: 'light',
    colors: {
      searchMatchFg: '#112233',
      searchMatchBg: '#234567',
      searchCurrentFg: '#F0F0F0',
      searchCurrentBg: '#765432',
    },
  })
  assert.ok(file, 'the custom theme schema accepts both new search tokens')
  const palette = resolveCustomTheme(file)
  const vt = new VirtualTerminal(16, 1)
  try {
    setTheme('custom', palette)
    vt.write(`${color.searchMatch('match')}${color.searchCurrent('current')}`)
    await vt.flush()
    assert.equal(vt.getCellBgRgb(0, 0), 0x234567, 'ordinary occurrence uses custom RGB background')
    assert.equal(vt.getCellFgRgb(0, 0), 0x112233, 'ordinary occurrence uses custom RGB foreground')
    assert.equal(vt.getCellBold(0, 0), false, 'ordinary occurrence is not bold')
    assert.equal(vt.getCellBgRgb(0, 5), 0x765432, 'current occurrence uses custom RGB background')
    assert.equal(vt.getCellFgRgb(0, 5), 0xF0F0F0, 'current occurrence uses custom RGB foreground')
    assert.equal(vt.getCellBold(0, 5), true, 'current occurrence is bold')
  } finally {
    vt.stop()
    setTheme('dark')
  }
})

test('validateCustomTheme accepts a well-formed file and rejects malformed ones', () => {
  assert.deepEqual(
    validateCustomTheme({ name: 'nord', base: 'light', colors: { primary: '#4FA8FF', text: '#111111' } }),
    { name: 'nord', base: 'light', colors: { primary: '#4FA8FF', text: '#111111' } },
  )
  assert.deepEqual(validateCustomTheme({ name: 'minimal' }), { name: 'minimal' })
  // Unknown token keys are rejected.
  assert.equal(validateCustomTheme({ name: 'x', colors: { primary: '#fff', bogus: '#000' } }), undefined)
  // Non-hex colour values are rejected.
  assert.equal(validateCustomTheme({ name: 'x', colors: { primary: 'red' } }), undefined)
  assert.equal(validateCustomTheme({ name: 'x', colors: { primary: 'rgb(1,2,3)' } }), undefined)
  // Bad base, missing name, and non-object shapes are rejected.
  assert.equal(validateCustomTheme({ name: 'x', base: 'solarized' }), undefined)
  assert.equal(validateCustomTheme({ colors: { primary: '#fff' } }), undefined)
  assert.equal(validateCustomTheme('nord'), undefined)
  assert.equal(validateCustomTheme(null), undefined)
  assert.equal(validateCustomTheme({ name: 'x', colors: [] }), undefined)
})

test('loadCustomTheme follows dotfiles symlinks and distinguishes missing, invalid and unreadable files', (t) => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pi-tui-theme-files-')
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  t.onTestFinished(() => {
    for (const name of ['HOME', 'USERPROFILE'] as const) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  })
  process.env.HOME = home
  process.env.USERPROFILE = home
  const dir = customThemesDir()
  mkdirSync(dir, { recursive: true })
  const dotfiles = join(home, 'dotfiles')
  mkdirSync(dotfiles, { recursive: true })
  const linked = join(dotfiles, 'nord.json')
  writeFileSync(linked, JSON.stringify({ name: 'nord', colors: { primary: '#112233' } }))
  symlinkSync(linked, join(dir, 'nord.json'))
  assert.equal(loadCustomTheme('nord')?.primary, '#112233', 'a dotfiles symlink theme loads')
  assert.equal(loadCustomTheme('missing'), undefined, 'a missing theme is silently absent')

  const lines: string[] = []
  const originalWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    writeFileSync(join(dir, 'broken.json'), '{not json')
    assert.equal(loadCustomTheme('broken'), undefined)
    assert.equal(loadCustomTheme('broken'), undefined)
    assert.equal((lines.join('').match(/custom theme "broken" is not valid JSON/gu) ?? []).length, 1,
      'a corrupt theme is reported once')
    writeFileSync(join(dir, 'schema.json'), JSON.stringify({ name: 'bad', colors: { primary: 'red' } }))
    assert.equal(loadCustomTheme('schema'), undefined)
    assert.match(lines.join(''), /custom theme "schema" has an invalid schema/u)
    if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
      writeFileSync(join(dir, 'unreadable.json'), JSON.stringify({ name: 'unreadable' }))
      chmodSync(join(dir, 'unreadable.json'), 0o000)
      assert.equal(loadCustomTheme('unreadable'), undefined)
      assert.match(lines.join(''), /custom theme "unreadable" could not be read \(EACCES\)/u)
      chmodSync(join(dir, 'unreadable.json'), 0o600)
    }
  } finally {
    process.stderr.write = originalWrite
  }
})
