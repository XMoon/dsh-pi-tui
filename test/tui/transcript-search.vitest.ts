import assert from 'node:assert/strict'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { test } from 'vitest'
import { TranscriptSearchComponent, formatCompactSourceNotice } from '../../src/tui/interaction/transcript-search.ts'
import type { FullSearchSourceNotice, TranscriptSearchScope } from '../../src/tui/interaction/transcript-search.ts'
import type { TuiMouseEvent } from '@xmoon76/pi-tui'

function mouse(
  type: TuiMouseEvent['type'],
  x: number,
  y: number,
  options: { readonly button?: TuiMouseEvent['button']; readonly width?: number; readonly height?: number } = {},
): TuiMouseEvent {
  return {
    type,
    button: options.button ?? 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width: options.width ?? 60,
    height: options.height ?? 3,
    shift: false,
    alt: false,
    ctrl: false,
    ...(type === 'click' ? { clickCount: 1 } : {}),
  }
}

function component(options: {
  onScopeRequest?: (scope: TranscriptSearchScope) => void
  readViewResult?: () => { currentIndex: number; count: number } | undefined
  readTemporaryReader?: () => boolean
  readCoverage?: () => 'entire-session' | 'loaded-history' | 'loaded-history-with-more'
  readSourceNotice?: () => FullSearchSourceNotice | undefined
  readTerminalRows?: () => number
  initialScope?: TranscriptSearchScope
} = {}): TranscriptSearchComponent {
  return new TranscriptSearchComponent({
    onQueryChange: () => {},
    onScopeRequest: options.onScopeRequest ?? (() => {}),
    readViewResult: options.readViewResult ?? (() => undefined),
    readTemporaryReader: options.readTemporaryReader ?? (() => false),
    readCoverage: options.readCoverage ?? (() => 'entire-session'),
    readSourceNotice: options.readSourceNotice ?? (() => undefined),
    readTerminalRows: options.readTerminalRows ?? (() => 24),
    initialScope: options.initialScope ?? 'view',
  })
}

test('transcript search: clicking the query row moves the insertion point', () => {
  const queries: string[] = []
  const search = new TranscriptSearchComponent({
    onQueryChange: query => queries.push(query),
    onScopeRequest: () => {},
    readViewResult: () => ({ currentIndex: -1, count: 0 }),
    readTemporaryReader: () => false,
    readCoverage: () => 'entire-session',
    readSourceNotice: () => undefined,
    readTerminalRows: () => 24,
    initialScope: 'view',
  })
  search.handleInput('a')
  search.handleInput('b')
  search.handleInput('c')
  const rendered = search.render(60)
  assert.ok(rendered[1]!.includes('>'), `input row missing:\n${rendered.join('\n')}`)
  const press = search.handleMouse(mouse('press', 3, 1))
  assert.ok(press?.handled)
  search.handleInput('X')
  assert.equal(queries.at(-1), 'aXbc')
})

test('transcript search: only the active scope is marked and each result authority owns its count', () => {
  const search = component({ readViewResult: () => ({ currentIndex: 0, count: 2 }) })
  search.handleInput('needle')
  let title = stripTerminalSequences(search.render(60)[0]!)
  assert.match(title, /\[View\]/u)
  assert.match(title, /\bFull\b/u)
  assert.ok(!title.includes('[Full]'))
  assert.match(title, /1\/2/u)

  search.setScope('full')
  search.setResult(1, 7)
  title = stripTerminalSequences(search.render(60)[0]!)
  assert.match(title, /\[Full\]/u)
  assert.match(title, /\bView\b/u)
  assert.ok(!title.includes('[View]'))
  assert.match(title, /1\/7/u)

  search.setResult(0, 0)
  assert.match(stripTerminalSequences(search.render(60)[0]!), /No matches/u)
})

test('transcript search: narrow titles preserve scope identities and result status', () => {
  const search = component({ readViewResult: () => ({ currentIndex: 11, count: 12 }) })
  search.handleInput('needle')
  const title = stripTerminalSequences(search.render(18)[0]!)
  assert.match(title, /\[V\]\|F/u)
  assert.match(title, /12\/12/u)
  assert.ok(visibleWidth(title) <= 18)
})

test('transcript search: coverage and temporary-reader labels remain explicit', () => {
  const search = component({
    readTemporaryReader: () => true,
    readCoverage: () => 'loaded-history-with-more',
  })
  search.setScope('full')
  const lines = search.render(240).map(stripTerminalSequences)
  assert.ok(lines[2]!.includes('Loaded history; earlier history not searched'))
  assert.ok(lines[2]!.includes('esc/ctrl+c returns inline'))

  const narrow = component({
    readCoverage: () => 'loaded-history-with-more',
  })
  narrow.setScope('full')
  assert.ok(narrow.render(60).map(stripTerminalSequences)[2]!.includes('Older not searched'),
    'the short hint retains an honest bound when the full wording does not fit')

  const complete = component({ readCoverage: () => 'entire-session' })
  complete.setScope('full')
  assert.ok(complete.render(240).map(stripTerminalSequences)[2]!.includes('Entire session'))
})

function scopeColumn(search: TranscriptSearchComponent, width: number, scope: TranscriptSearchScope): number {
  const title = stripTerminalSequences(search.render(width)[0]!)
  const label = scope === 'view' ? 'View' : 'Full'
  const index = title.indexOf(label)
  assert.ok(index >= 0, `the ${label} target is painted`)
  return visibleWidth(title.slice(0, index))
}

test('a scope gesture survives an unchanged repaint and requires a matching release', () => {
  const scopes: TranscriptSearchScope[] = []
  const search = component({ onScopeRequest: scope => scopes.push(scope) })
  const fullColumn = scopeColumn(search, 60, 'full')
  assert.ok(search.handleMouse(mouse('press', fullColumn, 0))?.handled)
  search.render(60)
  search.handleMouse(mouse('release', fullColumn, 0))
  search.handleMouse(mouse('click', fullColumn, 0))
  assert.deepEqual(scopes, ['full'])

  const viewColumn = scopeColumn(search, 60, 'view')
  assert.ok(search.handleMouse(mouse('press', fullColumn, 0))?.handled)
  search.handleMouse(mouse('release', viewColumn, 0))
  search.handleMouse(mouse('click', viewColumn, 0))
  assert.deepEqual(scopes, ['full'], 'release on a different target cannot select it')
})

test('a changed scope or geometry cancels an admitted title press before the click', () => {
  for (const change of ['scope', 'resize'] as const) {
    const scopes: TranscriptSearchScope[] = []
    const search = component({ onScopeRequest: scope => scopes.push(scope) })
    const oldColumn = scopeColumn(search, 60, 'view')
    assert.ok(search.handleMouse(mouse('press', oldColumn, 0))?.handled)
    if (change === 'scope') search.setScope('full')
    const width = change === 'resize' ? 24 : 60
    const column = change === 'scope' ? oldColumn : scopeColumn(search, width, 'view')
    search.handleMouse(mouse('release', column, 0, { width }))
    search.handleMouse(mouse('click', column, 0, { width }))
    assert.deepEqual(scopes, [], change)
    // The same painted target is legal with a fresh press: a stale-gesture
    // negative cannot pass by having no actual target.
    const fresh = scopeColumn(search, width, 'view')
    assert.ok(search.handleMouse(mouse('press', fresh, 0, { width }))?.handled)
    search.handleMouse(mouse('release', fresh, 0, { width }))
    search.handleMouse(mouse('click', fresh, 0, { width }))
    assert.deepEqual(scopes, ['view'])
  }
})

test('non-left, stale-width and non-control title gestures do not request a scope', () => {
  const scopes: TranscriptSearchScope[] = []
  const search = component({ onScopeRequest: scope => scopes.push(scope) })
  const full = scopeColumn(search, 60, 'full')
  search.handleMouse(mouse('press', full, 0, { button: 'right' }))
  search.handleMouse(mouse('click', full, 0, { button: 'right' }))
  assert.ok(search.handleMouse(mouse('press', full, 0))?.handled)
  search.render(61)
  search.handleMouse(mouse('click', full, 0))
  assert.equal(search.handleMouse(mouse('press', 2, 0, { width: 61 })), undefined)
  assert.equal(search.handleMouse(mouse('press', 2, 2, { width: 61 })), undefined)
  assert.deepEqual(scopes, [])
})

test('compact Source-only feedback keeps honest coverage and the whole effective close binding', () => {
  const make = (kind: 'not-painted' | 'unproven', coverage: 'loaded-history' | 'loaded-history-with-more' | 'entire-session', closeKey: string, width: number) =>
    formatCompactSourceNotice({ kind, coverage, closeKey, width })
  const wide = make('not-painted', 'loaded-history', 'Esc', 40)
  assert.match(wide, /Source-only.*No cell.*Loaded.*Esc/u)
  assert.match(make('unproven', 'loaded-history', 'Esc', 40), /Unverified/u)
  for (const coverage of ['loaded-history', 'loaded-history-with-more'] as const) {
    const narrow = make('unproven', coverage, 'Esc', 24)
    assert.match(narrow, /Source-only.*Loaded.*Esc/u)
    assert.ok(visibleWidth(narrow) <= 24)
  }
  const longKey = 'Ctrl+Shift+E'
  const narrow = make('unproven', 'loaded-history', longKey, 24)
  assert.equal(narrow, `Source-only ${longKey}`)
  assert.ok(visibleWidth(narrow) <= 24)
  assert.match(make('unproven', 'loaded-history', longKey, 32), /Source-only.*Loaded.*Ctrl\+Shift\+E/u)
  assert.match(make('unproven', 'entire-session', 'Esc', 22), /Source-only.*Entire.*Esc/u)
  assert.equal(make('unproven', 'entire-session', 'Esc', 18), 'Source-only Esc')
  // Physical impossibility: do not claim the text fits, but do not cut the
  // only escape action or the Source-only fact.
  const impossible = make('unproven', 'loaded-history', 'Ctrl+Shift+Alt+Escape', 24)
  assert.equal(impossible, 'Source-only Ctrl+Shift+Alt+Escape')
})
