/**
 * Unit tests for the Host-owned SearchablePicker (migrated from the
 * vendored SelectList fork divergences X001/X002/X041 and the SelectList
 * side of X042): search, canonical query state, selection preservation,
 * groups, page keys, the responsive row budget, and search-Input focus
 * forwarding.
 * @module @xmoon76/dsh-pi-tui/searchable-picker.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CURSOR_MARKER, stripTerminalSequences, Text, TuiAltScreen, visibleWidth } from '@xmoon76/pi-tui'
import {
  SearchablePicker,
  type SearchablePickerTheme,
} from '../../src/tui/pickers/searchable-picker.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { ResponsiveOverlayFrame } from '../../src/tui/components/frame.ts'

const testTheme: SearchablePickerTheme = {
  selectedPrefix: (text: string) => text,
  selectedText: (text: string) => text,
  description: (text: string) => text,
  scrollInfo: (text: string) => text,
  noMatch: (text: string) => text,
}

/** Plain text of one row: the ` · count` group suffix is a separate styled
 *  span, so the label/count boundary carries ANSI even under a plain theme. */
const plainRow = (line: string): string => line.replace(/\x1b\[[0-9;]*m/gu, '')

test('search filters labels by case-insensitive substring', () => {
  const items = [
    { value: 'session-a', label: 'alpha', description: 'first' },
    { value: 'session-b', label: 'zulu', description: 'second' },
    { value: 'session-c', label: 'mike', description: 'third' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true, header: 'sessions' })

  let rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('sessions')), 'header missing')
  assert.ok(rendered.some((line) => line.includes('> ')), 'search input missing')

  picker.handleInput('a')
  rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('alpha')), "alpha should match 'a'")
  assert.ok(!rendered.some((line) => line.includes('zulu')), "zulu should not match 'a'")

  // Case-insensitive: 'Z' matches 'zulu'
  picker.handleInput('\b')
  picker.handleInput('Z')
  rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('zulu')), "zulu should match 'Z'")
  assert.ok(!rendered.some((line) => line.includes('alpha')), "alpha should not match 'Z'")
})

test('search matches description and value text', () => {
  const items = [
    { value: 'session-abc-111', label: 'one', description: 'rewrite footer' },
    { value: 'session-xyz-222', label: 'two', description: 'add search' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })

  picker.handleInput('rewrite')
  let rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('one')), 'description match missed')

  for (let i = 0; i < 7; i++) picker.handleInput('\b')
  picker.handleInput('xyz')
  rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('two')), 'value match missed')
})

test('search selects the filtered item on Enter', () => {
  const items = [
    { value: 'a', label: 'alpha' },
    { value: 'b', label: 'beta' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  const selected: string[] = []
  picker.onSelect = (item) => { selected.push(item.value) }

  picker.handleInput('b')
  picker.handleInput('\r')
  assert.deepEqual(selected, ['b'])
})

test('no match renders the no-match message and keeps the search input usable', () => {
  const picker = new SearchablePicker(
    [{ value: 'a', label: 'alpha' }],
    5,
    testTheme,
    {},
    { enableSearch: true, noMatchText: 'nothing here' },
  )
  picker.handleInput('zzz')
  const rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('nothing here')), 'no-match text missing')
  // Typing still refines the query after a no-match state.
  picker.handleInput('\b')
  picker.handleInput('a')
  assert.equal(picker.getFilter(), 'zza')
})

test('programmatic filter, typed continuation and refresh share the canonical query', () => {
  const items = [
    { value: 'session-a', label: 'alpha', description: 'first' },
    { value: 'session-b', label: 'zulu', description: 'second' },
    { value: 'session-c', label: 'mike', description: 'third' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.setFilter('alp')
  assert.equal(picker.getFilter(), 'alp')
  assert.ok(picker.render(80).some(line => stripTerminalSequences(line).trim() === '> alp'))
  picker.handleInput('h')
  picker.setItems(items.map(item => ({ ...item, description: 'refreshed' })))

  assert.equal(picker.getFilter(), 'alph', 'the typed char must extend the programmatic query')
  assert.equal(picker.getSelectedItem()?.value, 'session-a')
})

test('initialQuery prefill leaves the cursor at the end (typing appends)', () => {
  const items = [
    { value: 'session-a', label: 'alpha', description: 'first' },
    { value: 'session-b', label: 'zulu', description: 'second' },
    { value: 'session-c', label: 'mike', description: 'third' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true, initialQuery: 'al' })
  assert.equal(picker.getFilter(), 'al')
  assert.ok(picker.render(80).some(line => line.includes('alpha')))
  assert.ok(!picker.render(80).some(line => line.includes('zulu')))
  picker.handleInput('p')

  assert.equal(picker.getFilter(), 'alp', 'the first keystroke must append, not prepend')
  assert.equal(picker.getSelectedItem()?.value, 'session-a')
})

test('re-applies the active query when items are replaced', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme, {}, { enableSearch: true })
  picker.handleInput('beta')
  let rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('No matching')), 'expected no-match before setItems')

  picker.setItems([
    { value: 'a', label: 'alpha' },
    { value: 'b', label: 'beta' },
  ])
  rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('beta')), 'setItems did not re-filter')
  assert.ok(!rendered.some((line) => line.includes('alpha')), 'setItems kept non-matching item')
})

test('search matches subsequence fuzzily and requires every whitespace token', () => {
  const items = [
    { value: 'one', label: 'dsh-pi-tui', description: 'workspace alpha' },
    { value: 'two', label: 'tui helper', description: 'dsh tools' },
    { value: 'three', label: 'unrelated', description: 'other' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.setFilter('dpui')
  const fuzzy = picker.render(80).map(plainRow).join('\n')
  assert.ok(fuzzy.includes('dsh-pi-tui'), 'subsequence characters in order match')
  assert.ok(!fuzzy.includes('unrelated'), 'a non-matching row is dropped')

  picker.setFilter('dsh alpha')
  const andMatched = picker.render(80).map(plainRow).join('\n')
  assert.ok(andMatched.includes('dsh-pi-tui'), 'all whitespace tokens must match the same row')
  assert.ok(!andMatched.includes('tui helper'), 'a row matching only one token is dropped')
  assert.ok(!andMatched.includes('unrelated'))

  picker.setFilter('dsh missing')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('No matching'), 'AND semantics reject a row missing one token')
})

test('fuzzy subsequence cannot scatter across separate fields while substring search still covers descriptions', () => {
  const picker = new SearchablePicker([
    { value: 'c', label: 'u', description: 's t o m' },
    { value: 'dsh-pi-tui', label: 'dsh-pi-tui', description: 'workspace' },
  ], 5, testTheme, {}, { enableSearch: true })
  picker.setFilter('custom')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('No matching'),
    'letters scattered across value/label/description are not a fuzzy hit')
  picker.setFilter('s t o m')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('s t o m'),
    'existing description substring matching still works')
})

test('ungrouped fuzzy results put exact substrings first and order fuzzy matches by score', () => {
  const items = [
    { value: 'fuzzy-worse', label: 'd-x-s-x-h' },
    { value: 'exact', label: 'dsh-pi-tui' },
    { value: 'exact-late', label: 'my dsh' },
    { value: 'fuzzy-better', label: 'd-s-h' },
  ]
  const picker = new SearchablePicker(items, 10, testTheme, {}, { enableSearch: true })
  picker.setFilter('dsh')
  const rows = picker.render(80).map(plainRow)
  const order = ['dsh-pi-tui', 'my dsh', 'd-s-h', 'd-x-s-x-h'].map(label => rows.findIndex(row => row.includes(label)))
  assert.ok(order.every(index => index >= 0), `all matching rows render:\n${rows.join('\n')}`)
  assert.ok(order[0]! < order[1]! && order[1]! < order[2]! && order[2]! < order[3]!,
    `exact hits keep input order ahead of fuzzy hits; fuzzy hits sort by score:\n${rows.join('\n')}`)
})

test('official search tiers rank fuzzy prefix over substring over word-start subsequence over substring-key hits', () => {
  const items = [
    { value: 'substring-key', label: 'Other', description: '/x/compact' },
    { value: 'subsequence', label: 'c-o-m-p-a-c-t' },
    { value: 'substring', label: 'my compact' },
    { value: 'prefix', label: 'compact' },
  ]
  const picker = new SearchablePicker(items, 10, testTheme, {}, { enableSearch: true })
  picker.setFilter('comp')
  const rows = picker.render(80).map(plainRow)
  const order = ['compact', 'my compact', 'c-o-m-p-a-c-t', '/x/compact'].map(needle =>
    rows.findIndex(row => row.includes(needle)))
  assert.ok(order.every(index => index >= 0), `all matching rows render:\n${rows.join('\n')}`)
  assert.ok(order[0]! < order[1]! && order[1]! < order[2]! && order[2]! < order[3]!,
    `official tiers must order prefix, substring, subsequence, substring-key:\n${rows.join('\n')}`)
  assert.equal(picker.getSelectedItem()?.value, 'prefix', 'the best-ranked row is the default selection')
})

test('official fuzzy keys reject non-word-start subsequences', () => {
  const picker = new SearchablePicker([
    { value: 'refactor', label: 'Refactor build' },
    { value: 'compact', label: 'compact' },
  ], 10, testTheme, {}, { enableSearch: true })
  picker.setFilter('fab')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('No matching'),
    'fab must not match a subsequence inside Refactor build')
  picker.setFilter('cpt')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('compact'),
    'cpt matches the word-start fuzzy subsequence compact')
})

test('grouped fuzzy filtering preserves original group order and never repeats a group header', () => {
  const items = [
    { value: 'a', label: 'a-l-p-h-a', group: 'Group A' },
    { value: 'b', label: 'alpha', group: 'Group B' },
    { value: 'c', label: 'unalike', group: 'Group C' },
  ]
  const picker = new SearchablePicker(items, 10, testTheme, {}, { enableSearch: true })
  picker.setFilter('alpha')
  const rows = picker.render(80).map(plainRow)
  const aHeader = rows.findIndex(row => row.includes('Group A · 1'))
  const bHeader = rows.findIndex(row => row.includes('Group B · 1'))
  const aRow = aHeader + 1
  const bRow = bHeader + 1
  assert.ok(rows[aRow]?.includes('a-l-p-h-a'), `Group A's row follows its header:\n${rows.join('\n')}`)
  assert.ok(rows[bRow]?.includes('alpha'), `Group B's row follows its header:\n${rows.join('\n')}`)
  assert.ok(aHeader >= 0 && bHeader >= 0 && aRow > aHeader && bRow > bHeader, `both groups paint one header:\n${rows.join('\n')}`)
  assert.ok(aHeader < bHeader && aRow < bRow, 'exact Group B hit is never sorted across Group A')
  assert.equal(rows.filter(row => row.includes('Group A')).length, 1, 'Group A header appears once')
  assert.equal(rows.filter(row => row.includes('Group B')).length, 1, 'Group B header appears once')
  assert.ok(!rows.some(row => row.includes('Group C')), 'a group with no matching row paints no header')
})

test('grouped lists keep group order while ranking matches within each group', () => {
  const picker = new SearchablePicker([
    { value: 'a-late', label: 'my alpha', group: 'Group A' },
    { value: 'a-first', label: 'alpha first', group: 'Group A' },
    { value: 'b', label: 'alpha beta', group: 'Group B' },
    { value: 'c', label: 'unmatched', group: 'Group C' },
  ], 10, testTheme, {}, { enableSearch: true })
  picker.setFilter('alpha')
  const rows = picker.render(80).map(plainRow)
  const aHeader = rows.findIndex(row => row.includes('Group A · 2'))
  const bHeader = rows.findIndex(row => row.includes('Group B · 1'))
  assert.ok(aHeader >= 0 && bHeader > aHeader, `both groups paint once in order:\n${rows.join('\n')}`)
  assert.ok(rows[aHeader + 1]?.includes('alpha first') && rows[aHeader + 2]?.includes('my alpha'),
    `Group A ranks its own prefix hit before its substring hit:\n${rows.join('\n')}`)
  assert.ok(rows[bHeader + 1]?.includes('alpha beta'), 'Group B follows the complete Group A bucket')
  assert.equal(rows.filter(row => row.includes('Group A')).length, 1)
  assert.ok(!rows.some(row => row.includes('Group C')))
})

test('description fields are substring-only and a badge row keeps its description column', () => {
  const picker = new SearchablePicker([
    { value: 'a', label: 'Alpha', description: '/host/alpha', badge: '[current]' },
    { value: 'b', label: 'Beta', description: '/host/beta' },
  ], 5, testTheme, {}, { enableSearch: true })
  const rows = picker.render(100).map(plainRow)
  const alpha = rows.find(row => row.includes('Alpha'))
  assert.ok(alpha?.includes('[current]') && alpha.includes('/host/alpha'),
    `the trailing badge never hides the description column:\n${rows.join('\n')}`)
  picker.setFilter('hbt')
  assert.ok(picker.render(100).map(plainRow).join('\n').includes('No matching'),
    'a scattered subsequence across a path description is not a fuzzy hit')
  picker.setFilter('host/bet')
  const filtered = picker.render(100).map(plainRow).join('\n')
  assert.ok(filtered.includes('Beta') && !filtered.includes('Alpha'),
    `the path substring matches its row:\n${filtered}`)
})

test('empty or whitespace queries restore all rows while preserveSelection keeps a surviving fuzzy selection', () => {
  const items = [
    { value: 'one', label: 'alpha' },
    { value: 'two', label: 'alphabet' },
    { value: 'three', label: 'zulu' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.setFilter('alpha')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('alphabet'))
  assert.ok(!picker.render(80).map(plainRow).join('\n').includes('zulu'))
  picker.handleInput('\x1b[B')
  assert.equal(picker.getSelectedItem()?.value, 'two')
  picker.setItems(items.map(item => ({ ...item, description: 'refreshed' })))
  assert.equal(picker.getSelectedItem()?.value, 'two', 'preserveSelection keeps the selected value after refresh')

  picker.setFilter('   ')
  const restored = picker.render(80).map(plainRow).join('\n')
  assert.ok(restored.includes('alpha') && restored.includes('alphabet') && restored.includes('zulu'),
    'empty/whitespace query restores the full item list')
  picker.setFilter('no-such-match')
  assert.equal(picker.getSelectedIndex(), 0, 'zero matches keep the selected index at 0')
  assert.ok(picker.render(80).map(plainRow).join('\n').includes('No matching'))
})

test('keeps the selected row (by value) when setItems refreshes the list', () => {
  const items = [
    { value: 'a', label: 'alpha' },
    { value: 'b', label: 'beta' },
    { value: 'c', label: 'gamma' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.handleInput('\x1b[B') // down to beta
  picker.handleInput('\x1b[B') // down to gamma
  // Background title enrichment arrives: fresh objects, same values.
  picker.setItems(items.map(item => ({ ...item, description: 'enriched' })))
  const selected = picker.getSelectedItem()
  assert.ok(selected !== null && selected.value === 'c', 'selection must survive setItems')
  // A query change still resets to the top.
  picker.handleInput('a')
  const afterFilter = picker.getSelectedItem()
  assert.ok(afterFilter !== null && afterFilter.value === 'a', 'new query resets selection')
})

test('falls back to the top when the selected value is removed by setItems', () => {
  const picker = new SearchablePicker(
    [
      { value: 'a', label: 'alpha' },
      { value: 'b', label: 'beta' },
      { value: 'c', label: 'gamma' },
    ],
    5,
    testTheme,
  )
  picker.handleInput('\x1b[B') // down to beta
  picker.handleInput('\x1b[B') // down to gamma
  // The selected row disappears from the refreshed list.
  picker.setItems([
    { value: 'a', label: 'alpha' },
    { value: 'b', label: 'beta' },
  ])
  assert.equal(picker.getSelectedItem()?.value, 'a', 'selection must fall back to the top')
})

test('up/down wrap within the filtered list', () => {
  const items = [
    { value: 'a', label: 'alpha' },
    { value: 'b', label: 'beta' },
    { value: 'c', label: 'gamma' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme)
  picker.handleInput('\x1b[A') // up wraps to the bottom
  assert.equal(picker.getSelectedItem()?.value, 'c')
  picker.handleInput('\x1b[B') // down wraps to the top
  assert.equal(picker.getSelectedItem()?.value, 'a')
})

test('pageDown/pageUp move the selection by one visible page', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ value: String(i), label: `item-${i}` }))
  const picker = new SearchablePicker(items, 5, testTheme)
  picker.handleInput('\x1b[6~') // pageDown
  assert.equal(picker.getSelectedItem()?.value, '5')
  picker.handleInput('\x1b[6~')
  assert.equal(picker.getSelectedItem()?.value, '10')
  picker.handleInput('\x1b[5~') // pageUp
  assert.equal(picker.getSelectedItem()?.value, '5')
})

test('navigation is a no-op with zero matches and recovers after a matching filter', () => {
  const items = [
    { value: 'session-a', label: 'alpha' },
    { value: 'session-b', label: 'beta' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme)
  const selected: string[] = []
  picker.onSelect = item => { selected.push(item.value) }
  picker.setFilter('zzz') // zero matches
  assert.equal(picker.getSelectedItem(), null)
  assert.equal(picker.getSelectedIndex(), 0, 'selection must start at 0 on an empty list')
  // Every navigation key must be a no-op: the selection index stays 0 (a
  // wrap on the empty list would otherwise push it to -1/1 and break the
  // invariant), and confirm stays inert. Each key is asserted immediately
  // after the keystroke so a mutant dropping any single guard branch is
  // caught (pageUp from index 0 is additionally clamped to 0 by
  // max(0, ...), so its guard is defense-in-depth).
  picker.handleInput('\x1b[A') // up
  assert.equal(picker.getSelectedIndex(), 0, 'up must be a no-op on an empty list')
  picker.handleInput('\x1b[B') // down
  assert.equal(picker.getSelectedIndex(), 0, 'down must be a no-op on an empty list')
  picker.handleInput('\x1b[5~') // pageUp
  assert.equal(picker.getSelectedIndex(), 0, 'pageUp must be a no-op on an empty list')
  picker.handleInput('\x1b[6~') // pageDown
  assert.equal(picker.getSelectedIndex(), 0, 'pageDown must be a no-op on an empty list')
  picker.handleInput('\r')
  assert.deepEqual(selected, [], 'confirm must stay inert on an empty list')
  // A later filter that matches again must restore navigation from the top.
  picker.setFilter('session-')
  assert.equal(picker.getSelectedItem()?.value, 'session-a')
  picker.handleInput('\x1b[B')
  assert.equal(picker.getSelectedItem()?.value, 'session-b')
  picker.handleInput('\r')
  assert.deepEqual(selected, ['session-b'])
})

test('navigates and selects within the filtered list only (search disabled)', () => {
  const items = [
    { value: 'session-a', label: 'alpha' },
    { value: 'session-b', label: 'beta' },
    { value: 'session-c', label: 'gamma' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme)
  let selected = ''
  picker.onSelect = (item) => {
    selected = item.value
  }

  // Filter to the last row only: Up/Down/Enter must never walk into the
  // invisible rows (regression: navigation used the raw items while render
  // drew the filtered list).
  picker.setFilter('gamma')
  assert.equal(picker.getFilter(), 'gamma')
  assert.equal(picker.getSelectedItem()?.value, 'session-c')
  picker.handleInput('\x1b[A') // up wraps within the filtered list
  assert.equal(picker.getSelectedItem()?.value, 'session-c')
  picker.handleInput('\x1b[B') // down wraps within the filtered list
  assert.equal(picker.getSelectedItem()?.value, 'session-c')
  picker.handleInput('\r') // confirm
  assert.equal(selected, 'session-c')
})

test('keeps selection within bounds after narrowing to a middle row', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ value: String(i), label: `item-${i}` }))
  const picker = new SearchablePicker(items, 5, testTheme)
  picker.setSelectedIndex(9)
  picker.setFilter('7')
  // Only item-7 survives; the selected index must clamp to it.
  assert.equal(picker.getSelectedItem()?.value, '7')
  picker.handleInput('\x1b[6~') // pageDown
  assert.equal(picker.getSelectedItem()?.value, '7')
  picker.handleInput('\x1b[A') // up
  assert.equal(picker.getSelectedItem()?.value, '7')
})

test('renders a header with the group count before each group', () => {
  const items = [
    { value: 'a', label: 'alpha', group: 'me/dsh-pi-tui' },
    { value: 'b', label: 'beta', group: 'me/dsh-pi-tui' },
    { value: 'c', label: 'gamma', group: 'work/atlasx' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme)
  const rendered = picker.render(80)
  const header1 = rendered.findIndex((line) => line.includes('me/dsh-pi-tui'))
  const header2 = rendered.findIndex((line) => line.includes('work/atlasx'))
  assert.notEqual(header1, -1, 'first group header missing')
  assert.notEqual(header2, -1, 'second group header missing')
  assert.ok(rendered[header1]!.includes('· 2'), `first group count missing: ${rendered[header1]}`)
  assert.ok(rendered[header2]!.includes('· 1'), `second group count missing: ${rendered[header2]}`)
  assert.ok(header1 < rendered.findIndex((line) => line.includes('alpha')), 'header after its items')
  assert.ok(rendered.findIndex((line) => line.includes('alpha')) < header2, 'header before next group')
})

test('uses the groupHeader theme when provided', () => {
  const styled: string[] = []
  const themeWithGroup: SearchablePickerTheme = {
    ...testTheme,
    groupHeader: (text: string) => { styled.push(text); return text },
  }
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha', group: 'g' }], 5, themeWithGroup)
  picker.render(80)
  assert.equal(styled.length, 1)
  assert.ok(styled[0]!.includes('g'))
})

test('the selected row cursor comes from the theme selectedPrefix slot (D3: `> `, not `→ `)', () => {
  // The picker owns the GLYPH (`> `); the theme slot owns the INK. This test
  // flips the previous hardcoded `'→ '` device — the theme slot was unused
  // before and the glyph was EAW-ambiguous.
  const prefixes: string[] = []
  const theme: SearchablePickerTheme = {
    ...testTheme,
    selectedPrefix: (text: string) => { prefixes.push(text); return `{${text}}` },
  }
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, theme, {}, {})
  const rendered = picker.render(40)
  assert.deepEqual(prefixes, ['> '], 'the picker must ask the theme slot for the `> ` cursor')
  assert.ok(rendered.some(line => line.includes('{> }alpha')),
    `the themed prefix must lead the selected row:\n${rendered.join('\n')}`)
})

test('mixed grouped/ungrouped rows never inherit a stale group header', () => {
  const items = [
    { value: 'a', label: 'alpha', group: 'g1' },
    { value: 'b', label: 'beta' },
    { value: 'c', label: 'gamma', group: 'g2' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme)
  const rendered = picker.render(80)
  const alphaIndex = rendered.findIndex((line) => line.includes('alpha'))
  const betaIndex = rendered.findIndex((line) => line.includes('beta'))
  const gammaIndex = rendered.findIndex((line) => line.includes('gamma'))
  // The ungrouped row sits between the two groups with no header of its
  // own, and the second group still gets its header.
  assert.ok(rendered[betaIndex]!.includes('beta'), 'ungrouped row missing')
  assert.ok(!rendered[betaIndex]!.includes('g1'), 'ungrouped row must not inherit the previous group')
  assert.ok(rendered[gammaIndex - 1]!.includes('g2'), 'second group header must render after the ungrouped row')
  assert.ok(alphaIndex < betaIndex && betaIndex < gammaIndex, 'row order must be preserved')
})

test('shows filtered/total counts in the header', () => {
  const picker = new SearchablePicker(
    [{ value: 'a', label: 'alpha' }, { value: 'b', label: 'zulu' }, { value: 'c', label: 'mike' }],
    5,
    testTheme,
    {},
    { enableSearch: true, header: 'sessions' },
  )
  picker.handleInput('z')
  const rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('1/3')), `counts missing: ${JSON.stringify(rendered)}`)
})

test('the header count yields WHOLE before the title is truncated (plan §8 step 6)', () => {
  const items = Array.from({ length: 3 }, (_, index) => ({ value: `v${index}`, label: `item ${index}` }))
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true, header: 'Models' })
  // `Models` (6) + gap (1) + `3/3` (3) = 10. At width 8 the count ALONE would
  // fit (3 + 2 <= 8), but not BESIDE the title: the title must survive whole
  // and the count drops whole — never the old `Mode 3/3`.
  const narrow = picker.render(8).map(plainRow)
  assert.ok(narrow.some((line) => line.includes('Models')), `the full title must survive:\n${narrow.join('\n')}`)
  assert.ok(!narrow.some((line) => line.includes('3/3')), `the count must drop whole:\n${narrow.join('\n')}`)
  // Exactly enough for both: the title stays whole and the count is painted.
  const fits = picker.render(10).map(plainRow)
  const titleRow = fits.find((line) => line.includes('Models'))!
  assert.ok(titleRow.includes('3/3'), `title and count must share width 10:\n${titleRow}`)
  assert.equal(visibleWidth(titleRow), 10, `the count must be right-aligned to the grant:\n${titleRow}`)
  for (const width of [8, 10]) {
    for (const line of picker.render(width)) {
      assert.ok(visibleWidth(line) <= width, `over-wide row at ${width}: ${JSON.stringify(line)}`)
    }
  }
})

test('the group header keeps its label and drops the ` · count` suffix whole', () => {
  const items = [
    { value: 'a', label: 'alpha', group: 'Models' },
    { value: 'b', label: 'beta', group: 'Models' },
    { value: 'c', label: 'gamma', group: 'Models' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {})
  // `  Models` (8) + ` · 3` (4) = 12. At width 10 the suffix alone would fit,
  // but not beside the label: the label survives and the suffix drops whole
  // (it used to truncate the label down to the suffix).
  const narrow = picker.render(10).map(plainRow)
  assert.ok(narrow.some((line) => line.includes('Models')), `the label must survive:\n${narrow.join('\n')}`)
  assert.ok(!narrow.some((line) => line.includes('· 3')), `the suffix must drop whole:\n${narrow.join('\n')}`)
  const fits = picker.render(12).map(plainRow)
  assert.ok(fits.some((line) => line.includes('Models · 3')), `both must fit at width 12:\n${fits.join('\n')}`)
})

test('renders a hint footer when search is enabled', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme, {}, { enableSearch: true })
  const rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('Type to filter')), 'hint missing')
})

test('an external hint owner suppresses the inner footer without changing search or selection', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme, {}, {
    enableSearch: true,
    externalHint: true,
    hint: 'Enter toggle · Esc back',
  })
  const rendered = picker.render(44)
  assert.ok(rendered.some(line => line.includes('alpha')))
  assert.ok(!rendered.some(line => /Enter toggle|Esc back|Type to filter/u.test(line)), 'the outer owner paints the sole footer')
  picker.handleInput('alpha')
  assert.equal(picker.getSelectedItem()?.value, 'a', 'the search keeps its ordinary selected item')
})

test('keeps the compact height without hints for inline usage', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme)
  const rendered = picker.render(80)
  assert.ok(!rendered.some((line) => line.includes('navigate')), 'hint must not render by default')
})

test('reflows to a live row budget without losing selection or hint', () => {
  const picker = new SearchablePicker(
    Array.from({ length: 12 }, (_, index) => ({ value: `v${index}`, label: `item ${index}` })),
    10,
    testTheme,
    {},
    { header: 'items', showHint: true },
  )
  for (let index = 0; index < 8; index++) picker.handleInput('\x1b[B')
  picker.setMaxRows(8)
  const rendered = picker.render(80)
  assert.ok(rendered.some((line) => line.includes('item 8')), 'selected item must remain visible')
  assert.ok(rendered.some((line) => line.includes('Esc close')), 'hint must remain visible')
  assert.ok(rendered.length <= 8, 'list must fit the live row budget')
})

test('keeps the hint when a grouped window exceeds a small row budget', () => {
  const items = Array.from({ length: 9 }, (_, index) => ({
    value: `v${index}`,
    label: `item ${index}`,
    group: index < 3 ? 'alpha' : index < 6 ? 'beta' : 'gamma',
  }))
  const picker = new SearchablePicker(items, 10, testTheme, {}, { header: 'items', showHint: true })
  // 6-row grant: header(2) + hint(2) + indicator(1) + group(1)
  // leaves a zero item budget; the render must still fit the grant
  // and keep the hint plus the selected row.
  picker.setMaxRows(6)
  picker.handleInput('\x1b[B') // select item 1 (still alpha)
  const rendered = picker.render(80)
  assert.ok(rendered.length <= 6, `grouped list must fit the grant (${rendered.length})`)
  assert.ok(rendered.some((line) => line.includes('Esc close')), 'hint must remain visible')
  assert.ok(rendered.some((line) => line.includes('item 1')), 'selected item must remain visible')
})

test('restores the full window after a selection move (no render-time ratchet)', () => {
  // Runs: a[0,1], b[2-6], c[7,8], d[9-11]. At selection 0 the
  // window straddles a/b and shrinks; moving into the b run must
  // restore the full 4-item window — the render-time shrink is a
  // LOCAL adjustment, never a persistent maxVisible ratchet.
  const groups = ['a', 'a', 'b', 'b', 'b', 'b', 'b', 'c', 'c', 'd', 'd', 'd']
  const items = groups.map((group, index) => ({ value: `v${index}`, label: `item ${index}`, group }))
  const picker = new SearchablePicker(items, 10, testTheme, {}, { header: 'items', showHint: true })
  picker.setMaxRows(10) // budget: header 2 + hint 2 + indicator 1 + group 1 -> 4
  const first = picker.render(80)
  assert.ok(first.some((line) => line.includes('item 1')), 'first window must show the selected region')
  for (let index = 0; index < 4; index++) picker.handleInput('\x1b[B') // -> item 4
  const second = picker.render(80)
  assert.ok(second.some((line) => line.includes('item 2')),
    `the full 4-item window must return inside the b run (${JSON.stringify(second)})`)
  assert.ok(second.some((line) => line.includes('item 5')), 'the window must reach item 5')
})

test('fits the no-match state to the row grant, keeping the message and hint', () => {
  const picker = new SearchablePicker(
    [{ value: 'a', label: 'alpha' }, { value: 'b', label: 'beta' }],
    10,
    testTheme,
    {},
    { header: 'items', enableSearch: true },
  )
  picker.setMaxRows(6) // header 2 + search 2 + message 1 + hint 2 = 7 > 6
  picker.handleInput('zzz') // no match
  const rendered = picker.render(80)
  assert.ok(rendered.length <= 6, `no-match must fit the grant (${rendered.length})`)
  assert.ok(rendered.some((line) => line.includes('No matching')), 'message must survive')
  assert.ok(rendered.some((line) => line.includes('Esc close')), 'hint must survive')
})

test('keeps the message over the header on an extreme no-match grant', () => {
  const picker = new SearchablePicker(
    [{ value: 'a', label: 'alpha' }],
    10,
    testTheme,
    {},
    { header: 'items', enableSearch: true },
  )
  picker.setMaxRows(2) // compact rows: header/search/message/hint = 4 > 2
  picker.handleInput('zzz') // no match
  const rendered = picker.render(80)
  assert.ok(rendered.length <= 2, `extreme no-match must fit the grant (${rendered.length})`)
  assert.ok(rendered.some((line) => line.includes('No matching')),
    'the no-match message must beat the header')
  assert.ok(!rendered.some((line) => line.includes('items')), 'the header must yield')
})

test('focused=true reaches the search Input (cursor marker)', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme, {}, { enableSearch: true })
  picker.focused = true
  const focused = picker.render(80)
  assert.ok(focused.some((line) => line.includes(CURSOR_MARKER)), 'focused picker must emit the cursor marker')
  picker.focused = false
  const unfocused = picker.render(80)
  assert.ok(!unfocused.some((line) => line.includes(CURSOR_MARKER)), 'unfocused picker must not emit the marker')
})

test('focused=true is inert without a search input', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme)
  picker.focused = true
  const rendered = picker.render(80)
  assert.ok(!rendered.some((line) => line.includes(CURSOR_MARKER)), 'no search input means no marker')
})

/** A minimal mouse event for direct component tests. */
function mouse(
  type: 'press' | 'click' | 'wheel',
  x: number,
  y: number,
  width = 80,
  height = 10,
  wheelDelta?: number,
): import('@xmoon76/pi-tui').TuiMouseEvent {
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
    ...(type === 'wheel' ? { wheelDelta: wheelDelta ?? 1 } : {}),
  }
}

const plainItems = [
  { value: 'a', label: 'alpha' },
  { value: 'b', label: 'bravo' },
  { value: 'c', label: 'charlie' },
]

test('mouse press selects a row and click activates the pressed value (mouse parity)', () => {
  const selected: string[] = []
  const activated: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelectionChange = (item) => { selected.push(item.value) }
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.render(80)
  // Rows: 0=search, 1=blank, 2=alpha, 3=bravo, 4=charlie.
  const press = picker.handleMouse(mouse('press', 5, 3, 80, 10))
  assert.ok(press?.handled, 'press on an item row must be handled')
  assert.equal(press?.focus, true, 'press must request focus')
  assert.equal(picker.getSelectedIndex(), 1, 'press must select the pressed row')
  assert.deepEqual(selected, ['b'], 'press must fire onSelectionChange on a real change')
  picker.handleMouse(mouse('click', 5, 3, 80, 10))
  assert.deepEqual(activated, ['b'], 'click must activate the pressed value')
})

test('async setItems between press and click cannot transfer activation (mouse parity)', () => {
  const activated: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.render(80)
  picker.handleMouse(mouse('press', 5, 2, 80, 10)) // press 'a'
  // Async refresh: a different item moves into the same physical row.
  picker.setItems([
    { value: 'x', label: 'xray' },
    { value: 'b', label: 'bravo' },
    { value: 'c', label: 'charlie' },
  ])
  picker.render(80)
  picker.handleMouse(mouse('click', 5, 2, 80, 10)) // click the same physical row
  assert.deepEqual(activated, [], 'activation must not transfer to the new item')
})

test('group headers, scroll indicator, and hint are inert (mouse parity)', () => {
  const items = [
    { value: 'a', label: 'alpha', group: 'g1' },
    { value: 'b', label: 'bravo', group: 'g1' },
    { value: 'c', label: 'charlie', group: 'g2' },
  ]
  const picker = new SearchablePicker(items, 2, testTheme, {}, { enableSearch: true })
  const rendered = picker.render(80)
  const headerRow = rendered.findIndex(line => line.includes('g1'))
  const hintRow = rendered.findIndex(line => line.includes('navigate'))
  const scrollRow = rendered.findIndex(line => line.includes('(') && line.includes('/'))
  assert.ok(headerRow >= 0 && hintRow >= 0 && scrollRow >= 0, `chrome rows missing:\n${rendered.join('\n')}`)
  assert.equal(picker.handleMouse(mouse('press', 5, headerRow, 80, 10)), undefined, 'group header must be inert')
  assert.equal(picker.handleMouse(mouse('press', 5, hintRow, 80, 10)), undefined, 'hint must be inert')
  assert.equal(picker.handleMouse(mouse('press', 5, scrollRow, 80, 10)), undefined, 'scroll indicator must be inert')
})

test('wheel moves filtered selection (mouse parity)', () => {
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.render(80)
  // Wheel up (negative delta) wraps to the last item like the keyboard.
  const up = picker.handleMouse(mouse('wheel', 5, 2, 80, 10, -1))
  assert.ok(up?.handled, 'wheel must be handled')
  assert.equal(picker.getSelectedIndex(), 2, 'wheel up must wrap to the last item')
  picker.handleMouse(mouse('wheel', 5, 2, 80, 10, 1))
  assert.equal(picker.getSelectedIndex(), 0, 'wheel down must wrap to the first item')
})

test('an effective wheel retires the pressed item so the old row cannot activate (mouse parity)', () => {
  const activated: string[] = []
  const selected: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.onSelectionChange = (item) => { selected.push(item.value) }
  picker.render(80)
  // Rows: 0=search, 1=blank, 2=alpha, 3=bravo, 4=charlie.
  picker.handleMouse(mouse('press', 5, 2, 80, 10)) // press alpha
  picker.handleMouse(mouse('wheel', 5, 2, 80, 10, 1)) // wheel down selects bravo
  assert.equal(picker.getSelectedIndex(), 1, 'the wheel moved the selection to bravo')
  assert.deepEqual(selected, ['b'], 'only the wheel navigation fires onSelectionChange')
  picker.handleMouse(mouse('click', 5, 2, 80, 10)) // release/click the old alpha row
  assert.deepEqual(activated, [], 'the retired press must not activate the old item')
  // A fresh press on the same row is a NEW gesture and activates once.
  picker.handleMouse(mouse('press', 5, 2, 80, 10))
  picker.handleMouse(mouse('click', 5, 2, 80, 10))
  assert.deepEqual(activated, ['a'], 'a fresh press/click activates the pressed value once')
})

test('a boundary wheel with no selection change still retires the press (mouse parity)', () => {
  const activated: string[] = []
  const picker = new SearchablePicker([{ value: 'only', label: 'only' }], 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.render(80)
  // Rows: 0=search, 1=blank, 2=only. A one-item wheel wraps onto itself: the
  // selection is unchanged, but the event is still an effective navigation.
  picker.handleMouse(mouse('press', 5, 2, 80, 10))
  picker.handleMouse(mouse('wheel', 5, 2, 80, 10, 1))
  assert.equal(picker.getSelectedIndex(), 0, 'a one-item list stays on its only row')
  picker.handleMouse(mouse('click', 5, 2, 80, 10))
  assert.deepEqual(activated, [], 'a boundary wheel still retires the unfinished press')
})

test('a wheel on inert picker chrome retires the pressed item (mouse parity)', () => {
  const activated: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  const rendered = picker.render(80)
  const hintRow = rendered.findIndex(line => line.includes('navigate'))
  assert.ok(hintRow >= 0, `the hint row must be painted:\n${rendered.join('\n')}`)
  picker.handleMouse(mouse('press', 5, 2, 80, 10))
  picker.handleMouse(mouse('wheel', 5, hintRow, 80, 10, 1))
  picker.handleMouse(mouse('click', 5, 2, 80, 10))
  assert.deepEqual(activated, [], 'the wheel gesture boundary applies before the hit lookup')
})

test('a zero-delta wheel changes nothing and keeps the pressed item (mouse parity)', () => {
  const activated: string[] = []
  const selected: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.onSelectionChange = (item) => { selected.push(item.value) }
  picker.render(80)
  picker.handleMouse(mouse('press', 5, 2, 80, 10))
  assert.equal(picker.handleMouse(mouse('wheel', 5, 2, 80, 10, 0)), undefined, 'a zero-delta wheel is not a navigation')
  assert.equal(picker.getSelectedIndex(), 0, 'the zero-delta wheel must not move the selection')
  assert.deepEqual(selected, [], 'the zero-delta wheel must not fire a selection change')
  picker.handleMouse(mouse('click', 5, 2, 80, 10))
  assert.deepEqual(activated, ['a'], 'the unchanged press completes normally')
})

test('the owning surface can retire the pressed item at a foreign gesture boundary (mouse parity)', () => {
  const activated: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.render(80)
  picker.handleMouse(mouse('press', 5, 2, 80, 10))
  picker.clearMousePress()
  picker.handleMouse(mouse('click', 5, 2, 80, 10))
  assert.deepEqual(activated, [], 'the retired press must not activate the old item')
  // A fresh press/click remains the ordinary activation contract.
  picker.handleMouse(mouse('press', 5, 2, 80, 10))
  picker.handleMouse(mouse('click', 5, 2, 80, 10))
  assert.deepEqual(activated, ['a'], 'a later fresh press/click still activates once')
})

test('search Input click repositions the search cursor (mouse parity)', () => {
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.render(80)
  picker.handleInput('ab')
  picker.render(80)
  // Click between a and b: the search row is y=0 and the Input prompt
  // "> " is 2 columns, so value column 1 is at x=3.
  const result = picker.handleMouse(mouse('press', 3, 0, 80, 10))
  assert.ok(result?.handled, 'press on the search row must be handled')
  picker.handleInput('X')
  // The U1 fake cursor is a zero-width APC around the cursor cell; stripping
  // only SGR would leave its marker inside the asserted text.
  const rendered = picker.render(80).map(line => stripTerminalSequences(line))
  assert.ok(rendered.some(line => line.includes('aXb')), 'typing after the click must insert at the clicked filter column')
})

test('tiny-budget sliced rows keep hit-map alignment (mouse parity)', () => {
  const items = Array.from({ length: 6 }, (_, index) => ({ value: `v${index}`, label: `item ${index}` }))
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.setMaxRows(4)
  const rendered = picker.render(80)
  assert.ok(rendered.length <= 4, `tiny budget must cap rows: ${rendered.length}`)
  // The first visible row is an item (the tail slice keeps item + chrome).
  const press = picker.handleMouse(mouse('press', 5, 0, 80, 4))
  assert.ok(press?.handled, 'the sliced item row must still be clickable')
  assert.equal(picker.getSelectedIndex(), 0, 'the sliced hit map must select the visible item')
  // The hint (last row) stays inert.
  const hintRow = rendered.findIndex(line => line.includes('navigate'))
  if (hintRow >= 0) {
    assert.equal(picker.handleMouse(mouse('press', 5, hintRow, 80, 4)), undefined, 'sliced hint must be inert')
  }
})

test('paintedSelectedItem is the read-only LAST-PAINT answer (Image View bar)', () => {
  const picker = new SearchablePicker(
    [{ value: 'v0', label: 'item 0' }, { value: 'v1', label: 'item 1' }],
    2,
    testTheme,
    {},
    { header: 'Images' },
  )
  picker.render(40)
  assert.equal(picker.paintedSelectedItem()?.value, 'v0', 'the selected painted row is answered')
  // The logical selection may move before the next paint; its OWN row is still
  // painted, so the answer follows the live selection (the workspace's bar
  // identity check separately rejects an old bar value).
  picker.setSelectedIndex(1)
  assert.equal(picker.paintedSelectedItem()?.value, 'v1')
  picker.render(40)
  // A selection that is in the CURRENT model but absent from the LAST paint
  // (setItems without a repaint) is never a visible target.
  picker.setItems([{ value: 'v9', label: 'item 9' }])
  assert.equal(picker.paintedSelectedItem(), null, 'an unpainted selection is never a target')
  picker.render(40)
  assert.equal(picker.paintedSelectedItem()?.value, 'v9', 'the repainted selection is answered')
  // No cursor (the owner cleared it): no row is the current action target even
  // though rows stay painted and selectable.
  picker.clearSelection()
  assert.equal(picker.paintedSelectedItem(), null)
  picker.setFilter('no-such-row')
  picker.render(40)
  assert.equal(picker.paintedSelectedItem(), null, 'a zero-match frame has no selected row')
})

test('TUI click synthesis cannot activate a stale pressed value after a delegated search press (mouse parity)', async () => {
  const terminal = new VirtualTerminal(20, 10)
  const tui = new TuiAltScreen(terminal)
  const items = Array.from({ length: 6 }, (_, index) => ({ value: `v${index}`, label: `item ${index}` }))
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  const activated: string[] = []
  picker.onSelect = (item) => { activated.push(item.value) }
  tui.start()
  tui.showOverlay(picker, { anchor: 'top-left', width: 20 })
  await terminal.waitForRender()
  // 1. Press v4 (row 6): the TUI saves the picker as the press target.
  terminal.sendInput('\x1b[<0;1;7M')
  await terminal.waitForRender()
  // 2. Move away and release on a DIFFERENT cell: no click is
  //    synthesized and the gesture (and its pressed value) is abandoned.
  terminal.sendInput('\x1b[<0;1;8m')
  await terminal.waitForRender()
  // 3. Press the search row (row 0): a FRESH gesture — handled, target
  //    rewritten to the picker — so the old pressed value must be
  //    replaced.
  terminal.sendInput('\x1b[<0;1;1M')
  await terminal.waitForRender()
  // 4. Shrink + repaint: the tail slice drops the search box and v4
  //    (the selected row) moves to row 0.
  picker.setMaxRows(4)
  tui.requestRender()
  await terminal.waitForRender()
  // 5. Release on the same physical cell: the synthesized click must
  //    not activate v4 — the stale latch was replaced by the search press.
  terminal.sendInput('\x1b[<0;1;1m')
  await terminal.waitForRender()
  assert.deepEqual(activated, [], 'the stale pressed value must not activate the moved item')
  tui.stop()
})

test('a framed extension component releases page keys as soon as its capture grant changes', async () => {
  const terminal = new VirtualTerminal(40, 8)
  const tui = new TuiAltScreen(terminal)
  tui.addChild(new Text(Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n'), 0, 0))
  const inputs: string[] = []
  // The extension supplies a Component; only its capture grant is controlled here.
  // The production frame and screen still own keyboard dispatch.
  const child: import('@xmoon76/pi-tui').Component = {
    capturesViewportInput: true,
    render: () => ['extension content'],
    invalidate: () => {},
    handleInput: data => { inputs.push(data) },
  }
  const frame = new ResponsiveOverlayFrame(child, () => ({ width: 40, maxHeight: 8, key: 'extension' }))
  tui.addChild(frame)
  tui.setFocus(frame)
  tui.start()
  try {
    await terminal.waitForRender()
    const top = tui.viewportTop
    terminal.sendInput('\x1b[5~')
    await terminal.waitForRender()
    assert.deepEqual(inputs, ['\x1b[5~'])
    assert.equal(tui.viewportTop, top)
    child.capturesViewportInput = false
    terminal.sendInput('\x1b[5~')
    await terminal.waitForRender()
    assert.ok(tui.viewportTop < top, 'the current grant, not the mount-time grant, decides')
    assert.equal(inputs.length, 1)
    const after = tui.viewportTop
    delete child.capturesViewportInput
    terminal.sendInput('\x1b[5~')
    await terminal.waitForRender()
    assert.ok(tui.viewportTop < after, 'absence also releases the page key')
    assert.equal(inputs.length, 1)
  } finally {
    tui.stop()
  }
})

test('stale-width events are rejected (mouse parity)', () => {
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.render(80)
  // A resize that has not been repainted must not dispatch against the
  // old hit map.
  assert.equal(picker.handleMouse(mouse('press', 5, 2, 60, 10)), undefined, 'stale-width press must be rejected')
})

test('async setItems WITHOUT a repaint between press and click cannot transfer activation (mouse parity)', () => {
  const activated: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelect = (item) => { activated.push(item.value) }
  picker.render(80)
  picker.handleMouse(mouse('press', 5, 2, 80, 10)) // press 'a'
  // Async refresh WITHOUT a repaint: the hit map is still last-painted
  // geometry, but the CURRENT filtered list has a different item at the
  // same index. The click must resolve by the pressed VALUE, not the
  // stale index.
  picker.setItems([
    { value: 'x', label: 'xray' },
    { value: 'b', label: 'bravo' },
    { value: 'c', label: 'charlie' },
  ])
  picker.handleMouse(mouse('click', 5, 2, 80, 10)) // click the same physical row
  assert.deepEqual(activated, [], 'activation must not transfer to the replacement at the stale index')
})

test('async setItems WITHOUT a repaint between paint and press cannot select the replacement (mouse parity)', () => {
  const selected: string[] = []
  const picker = new SearchablePicker(plainItems, 5, testTheme, {}, { enableSearch: true })
  picker.onSelectionChange = (item) => { selected.push(item.value) }
  picker.render(80)
  // Async refresh WITHOUT a repaint: the hit map is still last-painted
  // geometry, but the CURRENT filtered list has a different item at the
  // same index. The press must resolve by the pressed VALUE, not the
  // stale index.
  picker.setItems([
    { value: 'x', label: 'xray' },
    { value: 'b', label: 'bravo' },
    { value: 'c', label: 'charlie' },
  ])
  const press = picker.handleMouse(mouse('press', 5, 2, 80, 10)) // press the old 'a' row
  assert.equal(press, undefined, 'a press on a row whose value no longer exists must be rejected')
  assert.deepEqual(selected, [], 'the press must not select the replacement at the stale index')
})

// ── Generic seams added for the /model command-palette picker ────────────

test('selected-below expands only the selected row and moves with the selection', () => {
  const items = [
    { value: 'a', label: 'alpha', description: 'first detail', group: 'G' },
    { value: 'b', label: 'bravo', description: 'second detail', group: 'G' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {
    enableSearch: true,
    descriptionMode: 'selected-below',
  })
  let rendered = picker.render(80)
  assert.ok(rendered.some(line => line.includes('first detail')), 'selected detail missing')
  assert.ok(!rendered.some(line => line.includes('second detail')), 'unselected detail must not render')

  picker.handleInput('\x1b[B') // down to bravo
  rendered = picker.render(80)
  assert.ok(!rendered.some(line => line.includes('first detail')), 'old detail must disappear')
  assert.ok(rendered.some(line => line.includes('second detail')), 'new detail must render')
})

test('selected-below detail stays inside the row budget and keeps the hint', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    value: `v${i}`,
    label: `item-${i}`,
    description: `detail-${i}`,
  }))
  const picker = new SearchablePicker(items, 8, testTheme, {}, {
    enableSearch: true,
    descriptionMode: 'selected-below',
  })
  picker.setMaxRows(8)
  const rendered = picker.render(80)
  assert.ok(rendered.length <= 8, `render must respect the grant, got ${rendered.length}`)
  assert.ok(rendered.some(line => line.includes('Esc close')), 'the hint must survive')
})

test('a badge renders right-aligned and yields the label width to it', () => {
  const items = [
    { value: 'a', label: 'a-very-long-model-name', badge: 'current · high' },
    { value: 'b', label: 'short' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { descriptionMode: 'selected-below' })
  const rendered = picker.render(40)
  const badgeLine = rendered.find(line => line.includes('current · high'))
  assert.ok(badgeLine !== undefined, 'badge missing')
  assert.ok(visibleWidth(badgeLine!) <= 40, 'badge line must fit the width')
  assert.ok(badgeLine!.indexOf('current · high') > badgeLine!.indexOf('a-very-long'), 'badge must follow the label')
  // A row too narrow for label + badge keeps the status and still fits.
  const narrow = new SearchablePicker(items, 5, testTheme, {}, { descriptionMode: 'selected-below' }).render(12)
  assert.ok(narrow.every(line => visibleWidth(line) <= 12), `narrow rows must fit:\n${narrow.join('\n')}`)
  assert.ok(narrow.some(line => line.includes('current')), 'the status badge must survive a narrow row')
})

test('the search index covers group text and explicit searchText aliases', () => {
  const items = [
    { value: 'm1', label: 'Sol', group: 'OpenAI' },
    { value: 'm2', label: 'Opus', group: 'Anthropic', searchText: 'provider-id-42' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true, descriptionMode: 'selected-below' })
  picker.handleInput('openai')
  let rendered = picker.render(80)
  assert.ok(rendered.some(line => line.includes('Sol')), 'group name must match')
  assert.ok(!rendered.some(line => line.includes('Opus')), 'other group must not match')
  for (let i = 0; i < 6; i += 1) picker.handleInput('\b')
  picker.handleInput('provider-id-42')
  rendered = picker.render(80)
  assert.ok(rendered.some(line => line.includes('Opus')), 'searchText alias must match')
})

test('setSelectedValue selects by identity within the filtered list and no-ops when unmatched', () => {
  const items = [
    { value: 'p1\u0000m', label: 'one' },
    { value: 'p2\u0000m', label: 'two' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {})
  picker.setSelectedValue('p2\u0000m')
  assert.equal(picker.getSelectedItem()?.value, 'p2\u0000m', 'identity selection must land on the row')
  picker.setSelectedValue('p3\u0000m')
  assert.equal(picker.getSelectedItem()?.value, 'p2\u0000m', 'an unmatched identity must not move the selection')
})

test('an explicit hint overrides the default footer wording', () => {
  const picker = new SearchablePicker([{ value: 'a', label: 'alpha' }], 5, testTheme, {}, {
    enableSearch: true,
    hint: 'custom hint text',
  })
  const rendered = picker.render(80)
  assert.ok(rendered.some(line => line.includes('custom hint text')), 'custom hint missing')
  assert.ok(!rendered.some(line => line.includes('Type to filter')), 'default hint must be replaced')
})

test('a cursor-only key does not reset the selection to the top', () => {
  const items = [
    { value: 'a', label: 'alpha' },
    { value: 'b', label: 'bravo' },
    { value: 'c', label: 'charlie' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.handleInput('\x1b[B') // down to bravo
  picker.handleInput('\x1b[B') // down to charlie
  assert.equal(picker.getSelectedItem()?.value, 'c')
  picker.handleInput('\x1b[C') // right arrow: cursor move, no query change
  assert.equal(picker.getSelectedItem()?.value, 'c', 'a cursor move must not reset the selection')
  picker.handleInput('\x1b[D') // left arrow
  assert.equal(picker.getSelectedItem()?.value, 'c', 'a left cursor move must not reset the selection')
})

test('a tiny grant keeps the search row and the selected primary row (plan §17)', () => {
  const items = [
    { value: 'a', label: 'Alpha', description: 'detail-a', group: 'P1', badge: 'current' },
    { value: 'b', label: 'Bravo', description: 'detail-b', group: 'P1' },
    { value: 'c', label: 'Charlie', description: 'detail-c', group: 'P1' },
  ]
  const picker = new SearchablePicker(items, 8, testTheme, {}, {
    enableSearch: true,
    showHint: true,
    header: 'Models',
    descriptionMode: 'selected-below',
  })
  for (const grant of [4, 5, 6, 7]) {
    picker.setMaxRows(grant)
    const rendered = picker.render(60)
    assert.ok(rendered.length <= grant, `grant ${grant} must cap rows, got ${rendered.length}`)
    assert.ok(rendered.some(line => line.includes('> Alpha')), `grant ${grant} must keep the selected primary row:\n${rendered.join('\n')}`)
    assert.ok(rendered.some(line => line.includes('Type to filter')), `grant ${grant} keeps the search row:\n${rendered.join('\n')}`)
  }
})

test('a tiny grant preserves the selected item over spacers and the hint', () => {
  const items = Array.from({ length: 6 }, (_, index) => ({ value: `v${index}`, label: `item ${index}` }))
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  picker.setMaxRows(2)
  picker.setSelectedIndex(3)
  const rendered = picker.render(80)
  assert.ok(rendered.length <= 2, `grant must cap rows, got ${rendered.length}`)
  assert.ok(rendered.some(line => line.includes('item 3')), `the selected item must survive:\n${rendered.join('\n')}`)
})

test('groupKey separates sections that share a display label', () => {
  const items = [
    { value: 'a', label: 'A', group: 'Same', groupKey: 'g1' },
    { value: 'b', label: 'B', group: 'Same', groupKey: 'g2' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {})
  const rendered = picker.render(40).map(plainRow)
  assert.equal(rendered.filter(line => line.includes('Same · 1')).length, 2,
    `expected two separate "Same" sections:\n${rendered.join('\n')}`)
})

test('groupKey falls back to group so existing consumers keep identical grouping', () => {
  const items = [
    { value: 'a', label: 'A', group: 'G' },
    { value: 'b', label: 'B', group: 'G' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {})
  const rendered = picker.render(40).map(plainRow)
  assert.equal(rendered.filter(line => line.includes('G · 2')).length, 1, rendered.join('\n'))
})

test('a long no-match message is clipped to the render width', () => {
  const picker = new SearchablePicker([], 5, testTheme, {}, {
    noMatchText: '  Model catalog unavailable: a very long transport message that would otherwise overflow',
  })
  for (const width of [20, 40]) {
    for (const line of picker.render(width)) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)} (${visibleWidth(line)})`)
    }
  }
})

test('badgeLayout defaults to inline (a long badge still squeezes the label)', () => {
  const items = [{ value: 'a', label: 'Long Model Name', badge: 'current · effort ‹Extraordinarily Long›' }]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {})
  const lines = picker.render(20)
  assert.ok(lines.some(line => line.includes('current')), lines.join('\n'))
  assert.ok(!lines.some(line => line.includes('Long Model Name')), `inline lets the badge win:\n${lines.join('\n')}`)
})

test('badgeLayout wrap-when-needed moves an un-fitting badge onto a second inert row', () => {
  const items = [
    { value: 'a', label: 'GPT-5.6 Sol', badge: 'current · effort ‹High›', badgeLayoutText: 'current · effort ‹Extraordinarily Long›' },
    { value: 'b', label: 'Plain' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { badgeLayout: 'wrap-when-needed' })
  const narrow = picker.render(30)
  assert.ok(narrow.some(line => line.includes('GPT-5.6 Sol')), `identity must survive:\n${narrow.join('\n')}`)
  assert.ok(narrow.some(line => line.includes('current · effort ‹High›')), narrow.join('\n'))
  assert.ok(!narrow.some(line => line.includes('GPT-5.6 Sol') && line.includes('current')),
    `the badge must wrap:\n${narrow.join('\n')}`)
  const wide = picker.render(80)
  assert.ok(wide.some(line => line.includes('GPT-5.6 Sol') && line.includes('current · effort ‹High›')),
    `wide must be single-line:\n${wide.join('\n')}`)
})

test('the default badge layout keeps the badge TRAILING the label (no right-align)', () => {
  const items = [{ value: 'a', label: 'Alpha', badge: 'allowed' }]
  const picker = new SearchablePicker(items, 5, testTheme, {}, {})
  const line = picker.render(60).find(candidate => candidate.includes('Alpha'))!
  assert.ok(line.includes('Alpha  allowed'), `the badge must trail the label:\n${JSON.stringify(line)}`)
  assert.ok(visibleWidth(line) < 60, `the default layout must not pad to the row edge:\n${JSON.stringify(line)}`)
})

test('multiline label/description project to ONE physical row while raw search still matches', () => {
  const items = [
    { value: 'multi', label: 'first\nsecond', description: 'desc\r\nmore' },
    { value: 'plain', label: 'ordinary' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { enableSearch: true })
  const rows = picker.render(80)
  for (const row of rows) {
    assert.equal(/[\r\n]/.test(row), false, `an embedded row break leaked into a row: ${JSON.stringify(row)}`)
    assert.ok(visibleWidth(row) <= 80, `a row exceeds the grant: ${JSON.stringify(row)}`)
  }
  // The primary display value is collapsed onto its one row.
  assert.ok(rows.some(row => row.includes('first second')), `the collapsed label must render:\n${rows.join('\n')}`)
  assert.ok(rows.some(row => row.includes('desc more')), `the collapsed description must render:\n${rows.join('\n')}`)
  // Raw search semantics: the SECOND line of the raw label still matches
  // the item (the filter corpus reads the raw item, not the projection).
  picker.setFilter('second')
  const filtered = picker.render(80)
  assert.ok(filtered.some(row => row.includes('first second')), 'the multiline item must still match by its raw text')
  assert.ok(!filtered.some(row => row.includes('ordinary')), 'the non-matching row must be filtered out')
})

test('caller-provided chrome (header/noMatch/group) projects to ONE physical row', () => {
  // Group label and custom header: dynamic caller text rendered as one row.
  const items = [
    { value: 'a', label: 'alpha', group: 'group\nsecond' },
    { value: 'b', label: 'beta', group: 'group\nsecond' },
  ]
  const picker = new SearchablePicker(items, 5, testTheme, {}, { header: 'head\r\nline' })
  const rows = picker.render(80)
  for (const row of rows) {
    assert.equal(/[\r\n]/.test(row), false, `an embedded row break leaked into chrome: ${JSON.stringify(row)}`)
    assert.ok(visibleWidth(row) <= 80, `a chrome row exceeds the grant: ${JSON.stringify(row)}`)
  }
  assert.ok(rows.some(row => row.includes('head line')), `the collapsed header must render:\n${rows.join('\n')}`)
  assert.ok(rows.map(plainRow).some(row => row.includes('group second · 2')), `the collapsed group header must render:\n${rows.join('\n')}`)
  // The raw group identity/search corpus is untouched (the raw group text
  // still matches a filter).
  picker.setFilter('second')
  assert.ok(picker.render(80).some(row => row.includes('alpha')), 'the raw group text must still be searchable')
  // No-match text: untrusted transport message text on one row.
  const empty = new SearchablePicker([], 5, testTheme, {}, { noMatchText: 'oops\nnope' })
  const emptyRows = empty.render(80)
  for (const row of emptyRows) {
    assert.equal(/[\r\n]/.test(row), false, `an embedded row break leaked into no-match: ${JSON.stringify(row)}`)
    assert.ok(visibleWidth(row) <= 80, `a no-match row exceeds the grant: ${JSON.stringify(row)}`)
  }
  assert.ok(emptyRows.some(row => row.includes('oops nope')), `the collapsed no-match text must render:\n${emptyRows.join('\n')}`)
})

test('a custom multiline hint projects to ONE physical row', () => {
  const picker = new SearchablePicker(
    [{ value: 'a', label: 'alpha' }],
    5,
    testTheme,
    {},
    { showHint: true, hint: 'foo\nbar' },
  )
  const rows = picker.render(80)
  for (const row of rows) {
    assert.equal(/[\r\n]/.test(row), false, `an embedded row break leaked into the hint: ${JSON.stringify(row)}`)
    assert.ok(visibleWidth(row) <= 80, `a hint row exceeds the grant: ${JSON.stringify(row)}`)
  }
  assert.ok(rows.some(row => row.includes('foo bar')), `the collapsed hint must render:\n${rows.join('\n')}`)
})

/**
 * Reachability: the picker mounted as the FOCUSED COMPONENT (not an overlay)
 * must keep PageDown/PageUp, exactly like the fork's SelectList. The capture
 * comes from the focused picker, not from mounting it: the same key with no
 * focused capturer still scrolls the transcript.
 */
test('a focused framed picker keeps page keys and the transcript stays fixed', async () => {
  const terminal = new VirtualTerminal(40, 8)
  const tui = new TuiAltScreen(terminal)
  tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n'), 0, 0))
  const items = Array.from({ length: 10 }, (_, index) => ({ value: `v${index}`, label: `item ${index}` }))
  const picker = new SearchablePicker(items, 3, testTheme, {}, { enableSearch: false })
  const frame = new ResponsiveOverlayFrame(picker, () => ({ width: 40, maxHeight: 8, key: 'picker' }))
  tui.addChild(frame)
  tui.setFocus(frame)
  tui.start()
  await terminal.waitForRender()
  const top = tui.viewportTop
  const before = picker.getSelectedIndex()

  terminal.sendInput('\x1b[6~')
  await terminal.waitForRender()
  assert.equal(picker.getSelectedIndex(), before + 3, 'PageDown advances the focused picker')
  assert.equal(tui.viewportTop, top, 'the background transcript must not scroll')

  tui.setFocus(null)
  terminal.sendInput('\x1b[5~')
  await terminal.waitForRender()
  assert.ok(tui.viewportTop < top, 'without a focused capturer the same key still scrolls the transcript')
  tui.stop()
})
