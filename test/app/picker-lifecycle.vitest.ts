/** Shared TuiApp Picker category, query, input and marquee lifecycle. */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { MARQUEE_STEP_MS } from '../../src/tui/components/marquee.ts'
import type { PickerCategory } from '../../src/tui-app.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})


function startApp(): { vt: VirtualTerminal; app: TuiApp; picked: string[] } {
  const vt = new VirtualTerminal(100, 30)
  const picked: string[] = []
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app, picked }
}

test('a categorized picker defaults to the first category and Tab cycles it', async () => {
  const { vt, app, picked } = startApp()
  const categories: PickerCategory[] = [
    {
      id: 'main',
      label: 'Main',
      header: 'sessions · Main',
      items: () => [{ value: 'session-root', label: 'alpha', description: 'main row', group: 'w' }],
    },
    {
      id: 'sub',
      label: 'Subagents',
      header: 'sessions · Subagents',
      items: () => [{ value: 'session-child', label: '  └─ subby', description: 'sub row', group: 'w' }],
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), (value) => picked.push(value), () => {}, {
    enableSearch: true,
    header: categories[0]!.header,
    categories,
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('alpha'), `default category row missing:\n${view}`)
  assert.ok(!view.includes('subby'), `default category must hide subagent rows:\n${view}`)
  assert.ok(view.includes('sessions · Main'), `default header missing:\n${view}`)

  vt.sendInput('\t')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('subby'), `Tab must switch to the subagent category:\n${view}`)
  assert.ok(!view.includes('alpha'), `the previous category rows must be gone:\n${view}`)
  assert.ok(view.includes('sessions · Subagents'), `the header must track the category:\n${view}`)

  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(picked, ['session-child'], 'selecting in the switched category must pick its row')
  handle.close()
})

/** Two categories for the canonical-query lifecycle regressions (X041):
 * the first filters by 'z' (alpha/zulu), the second by 'z' (zed/alex), so
 * every assertion distinguishes the live query from the raw rows. */
function queryLifecycleCategories(): PickerCategory[] {
  return [
    {
      id: 'main',
      label: 'Main',
      header: 'sessions · Main',
      items: () => [
        { value: 'session-root', label: 'alpha', description: '', group: 'w' },
        { value: 'session-z', label: 'zulu', description: '', group: 'w' },
      ],
    },
    {
      id: 'sub',
      label: 'Subagents',
      header: 'sessions · Subagents',
      items: () => [
        { value: 'session-child', label: '  └─ zed', description: '', group: 'w' },
        { value: 'session-other', label: '  └─ alex', description: '', group: 'w' },
      ],
    },
  ]
}

test('initialQuery is consumed once: a cleared query never resurrects on Tab', async () => {
  const { vt, app } = startApp()
  const categories = queryLifecycleCategories()
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
    initialQuery: 'z',
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.equal(handle.getFilter?.(), 'z', 'initialQuery must prefill the live canonical query')
  assert.ok(view.includes('zulu'), `the initial filter must match:\n${view}`)
  assert.ok(!view.includes('alpha'), `a non-matching row must stay hidden:\n${view}`)

  // The user clears the box through the real input path.
  vt.sendInput('\x7f')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal(handle.getFilter?.(), '', 'a cleared query is a valid live state')
  assert.ok(view.includes('alpha') && view.includes('zulu'), `both rows must be visible after clearing:\n${view}`)

  // Tab must NOT resurrect the initial query in the rebuilt category.
  vt.sendInput('\t')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal(handle.getFilter?.(), '', 'the cleared query must survive the category switch')
  assert.ok(view.includes('zed') && view.includes('alex'), `the second category must stay unfiltered:\n${view}`)
  handle.close()
})

test('typed, programmatic and cleared queries share one live canonical query', async () => {
  const { vt, app, picked } = startApp()
  const categories = queryLifecycleCategories()
  const handle = app.openPicker(categories[0]!.items(), value => picked.push(value), () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
  })
  await vt.waitForRender()
  // Typed query carries into the next category.
  vt.sendInput('z')
  await vt.waitForRender()
  assert.equal(handle.getFilter?.(), 'z', 'the typed query must be canonical')
  vt.sendInput('\t')
  await vt.waitForRender()
  assert.equal(handle.getFilter?.(), 'z', 'the typed query must survive the switch')
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('zed'), `the carried query must filter the new category:\n${view}`)
  assert.ok(!view.includes('alex'), `a non-matching row must stay hidden:\n${view}`)

  // Clearing is a valid live state and survives the switch back.
  vt.sendInput('\x7f')
  await vt.waitForRender()
  assert.equal(handle.getFilter?.(), '', 'a cleared query is a valid canonical state')
  vt.sendInput('\t')
  await vt.waitForRender()
  assert.equal(handle.getFilter?.(), '', 'the cleared query must survive the switch back')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('alpha') && view.includes('zulu'), `the first category must be unfiltered again:\n${view}`)
  handle.setFilter?.('z')
  await vt.waitForRender()
  assert.equal(handle.getFilter?.(), 'z')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('zulu') && !view.includes('alpha'))
  vt.sendInput('\t')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal(handle.getFilter?.(), 'z')
  assert.ok(view.includes('zed') && !view.includes('alex'))
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(picked, ['session-child'])
  handle.close()
})

test('an ALREADY-aborted signal never mounts the categorized picker', async () => {
  const { vt, app } = startApp()
  let cancelled = 0
  const controller = new AbortController()
  controller.abort()
  const categories: PickerCategory[] = [
    {
      id: 'main',
      label: 'Main',
      header: 'sessions · Main',
      items: () => [{ value: 'session-root', label: 'alpha', description: '', group: 'w' }],
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => { cancelled += 1 }, {
    enableSearch: true,
    header: categories[0]!.header,
    categories,
    signal: controller.signal,
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.equal(cancelled, 1, 'the pre-aborted signal must cancel immediately')
  assert.ok(!view.includes('alpha'), `a cancelled picker must never mount:\n${view}`)
  assert.ok(!view.includes('sessions · Main'), `the cancelled picker frame must not render:\n${view}`)
  // The handle is inert but safe to close.
  handle.close()
  app.stop()
})

// The caller supplies the fixed display prefix; no Session-specific
// label helper is required to exercise the generic marquee owner.
const labelPartsOf = (label: string) => {
  const prefix = label.startsWith('  └─ ● ') ? '  └─ ● ' : label.startsWith('● ') ? '● ' : ''
  return { prefix, title: label.slice(prefix.length) }
}

test('a mounted picker marquees a long SELECTED title while the marker and lineage stay fixed', async () => {
  const { vt, app } = startApp()
  const longTitle = 'a-very-long-session-title-that-keeps-growing-and-never-fits'
  const rows = [
    { value: 'session-root', label: '● short-title', description: 'meta', group: 'w' },
    { value: 'session-long', label: `  └─ ● ${longTitle}`, description: 'meta', group: 'w' },
  ]
  const now = { value: 0 }
  const handle = app.openPicker(rows, () => {}, () => {}, {
    enableSearch: false,
    width: 76,
    maxHeight: 26,
    marquee: { labelPartsOf, now: () => now.value },
  })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  let view = vt.getViewport().map(strip).join('\n')
  // The FIRST row is selected initially (the long row is second).
  assert.ok(view.includes('> ● short-title'), `first row selected:\n${view}`)
  // Move down: the long title becomes the selected row.
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('└─ ●'), `the fixed tree+marker prefix must render:\n${view}`)
  assert.ok(view.includes('a-very-long-session-tit'), `the marquee window must show the title (initial pause):\n${view}`)
  // Advance the fake clock, then force a repaint (setItems re-renders):
  // the title window scrolls while the fixed prefix never moves.
  now.value += 800 + 250
  handle.setItems(rows)
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('└─ ●'), `the fixed prefix must never scroll:\n${view}`)
  // At least one cell of motion: the window differs from the start.
  const row = view.split('\n').find(line => line.includes('└─ ●')) ?? ''
  assert.ok(!row.includes('a-very-long-session-title-that-keeps-'), 'the window must have moved')
  app.stop()
})

test('a category switch restarts the marquee even when the SAME row survives', async () => {
  const { vt, app } = startApp()
  const now = { value: 0 }
  const longTitle = 'a-very-long-session-title-that-keeps-growing-and-never-fits'
  const categories: PickerCategory[] = [
    { id: 'main', label: 'Main', header: 'sessions · Main', items: () => [
      { value: 'session-long', label: `  └─ ● ${longTitle}`, description: 'meta', group: 'w' },
    ] },
    { id: 'all', label: 'All', header: 'sessions · All', items: () => [
      { value: 'session-long', label: `  └─ ● ${longTitle}`, description: 'meta', group: 'w' },
    ] },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: false,
    width: 76,
    maxHeight: 26,
    categories,
    marquee: { labelPartsOf, now: () => now.value },
  })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  // Advance the fake clock well into the scroll cycle: the window has
  // moved past the label start.
  now.value = 800 + 6 * MARQUEE_STEP_MS
  handle.refresh?.()
  await vt.waitForRender()
  const mid = vt.getViewport().map(strip).join('\n')
  assert.ok(!mid.includes('a-very-long-session-title-that-keeps-'),
    `precondition — the label must have scrolled past its start:\n${mid}`)
  // Switch category: the SAME row (identical value/label) survives, but
  // the marquee must restart from the fresh anchor.
  handle.setCategory?.('all')
  await vt.waitForRender()
  const after = vt.getViewport().map(strip).join('\n')
  assert.ok(after.includes('a-very-long-session-tit'),
    `a category switch must restart the marquee from the fresh anchor:\n${after}`)
  handle.close()
  app.stop()
})

test('typing a search query restarts the marquee even when the SAME row survives', async () => {
  // The vendored SelectList fires onSelectionChange only for arrow/page
  // moves — typing into the search box re-filters without one. The thin
  // filter adapter must restart the marquee on a query edit, or the long
  // selected label would keep scrolling mid-cycle inside the new filter.
  const { vt, app } = startApp()
  const now = { value: 0 }
  const longTitle = 'a-very-long-session-title-that-keeps-growing-and-never-fits'
  const handle = app.openPicker(
    [{ value: 'session-long', label: `  └─ ● ${longTitle}`, description: 'meta', group: 'w' }],
    () => {},
    () => {},
    {
      enableSearch: true,
      width: 76,
      maxHeight: 26,
      marquee: { labelPartsOf, now: () => now.value },
    },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  // Advance the fake clock well into the scroll cycle.
  now.value = 800 + 6 * MARQUEE_STEP_MS
  handle.setItems([{ value: 'session-long', label: `  └─ ● ${longTitle}`, description: 'meta', group: 'w' }])
  await vt.waitForRender()
  const mid = vt.getViewport().map(strip).join('\n')
  assert.ok(!mid.includes('a-very-long-session-tit'),
    `precondition — the label must have scrolled past its start:\n${mid}`)
  // Type a query character that still matches the SAME row: the marquee
  // must restart from the fresh anchor (the row identity is unchanged, so
  // only the filter adapter can reset it).
  vt.sendInput('a')
  await vt.waitForRender()
  const after = vt.getViewport().map(strip).join('\n')
  assert.ok(after.includes('a-very-long-session-tit'),
    `a search edit must restart the marquee from the fresh anchor:\n${after}`)
  handle.close()
  app.stop()
})

test('an externally-filtered first category syncs a non-empty initialQuery with the caller', async () => {
  const { vt, app } = startApp()
  const filterChanges: string[] = []
  let callerQuery = ''
  const categories: PickerCategory[] = [
    {
      id: 'search',
      label: 'Search',
      header: 'sessions · Search',
      // The externally-filtered mode: the caller is the membership
      // authority — its items factory reads ITS OWN live query state (the
      // same shape as sessionSearchCategory's queryOf), never the picker's
      // internal filter.
      externalFilter: true,
      cyclable: false,
      items: () => callerQuery === ''
        ? [{ value: 'session-a', label: 'alpha', description: '', group: 'w' }]
        : [
            { value: 'session-a', label: 'alpha', description: '', group: 'w' },
            { value: 'session-z', label: 'zulu', description: '', group: 'w' },
          ].filter(row => row.label.includes(callerQuery)),
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
    initialQuery: 'z',
    onFilterChange: (query) => {
      filterChanges.push(query)
      callerQuery = query
      // The caller is the membership authority: re-run the active
      // category's items factory with the synced query.
      handle.refresh?.()
    },
  })
  await vt.waitForRender()
  // The seeded initial query reaches the caller exactly once, so the
  // external Input and the caller's membership never drift apart (X041).
  assert.deepEqual(filterChanges, ['z'], 'the initial query must be reported once')
  assert.equal(handle.getFilter?.(), 'z', 'the external Input must show the seeded query')
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('zulu'), `membership must reflect the initial query:\n${view}`)
  assert.ok(!view.includes('alpha'), `a non-matching row must stay hidden:\n${view}`)
  handle.close()
})

test('an immediate synchronous setFilter wins over the seeded initialQuery', async () => {
  const { vt, app } = startApp()
  const filterChanges: string[] = []
  let callerQuery = ''
  const categories: PickerCategory[] = [
    {
      id: 'search',
      label: 'Search',
      header: 'sessions · Search',
      externalFilter: true,
      cyclable: false,
      items: () => callerQuery === ''
        ? [{ value: 'session-a', label: 'alpha', description: '', group: 'w' }]
        : [
            { value: 'session-a', label: 'alpha', description: '', group: 'w' },
            { value: 'session-y', label: 'yankee', description: '', group: 'w' },
            { value: 'session-z', label: 'zulu', description: '', group: 'w' },
          ].filter(row => row.label.includes(callerQuery)),
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
    initialQuery: 'z',
    onFilterChange: (query) => {
      filterChanges.push(query)
      callerQuery = query
      handle.refresh?.()
    },
  })
  // The caller overrides the seed IMMEDIATELY — in the same turn, before
  // the deferred seed notification can drain (X041 external sync race:
  // the stale seed must never override the newer value the caller just
  // reported through setFilter).
  handle.setFilter?.('y')
  await vt.waitForRender()
  assert.deepEqual(filterChanges, ['y'], 'the newer value must win; the stale seed must never be reported')
  assert.equal(handle.getFilter?.(), 'y', 'the external Input must show the overriding value')
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('yankee'), `membership must reflect the overriding query:\n${view}`)
  assert.ok(!view.includes('zulu'), `the stale seed must not revert membership:\n${view}`)
  handle.close()
})

test('a programmatic setFilter with an unchanged value is not reported', async () => {
  const { vt, app } = startApp()
  const filterChanges: string[] = []
  let callerQuery = ''
  const categories: PickerCategory[] = [
    {
      id: 'search',
      label: 'Search',
      header: 'sessions · Search',
      externalFilter: true,
      cyclable: false,
      items: () => callerQuery === ''
        ? [{ value: 'session-a', label: 'alpha', description: '', group: 'w' }]
        : [
            { value: 'session-a', label: 'alpha', description: '', group: 'w' },
            { value: 'session-z', label: 'zulu', description: '', group: 'w' },
          ].filter(row => row.label.includes(callerQuery)),
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
    onFilterChange: (query) => {
      filterChanges.push(query)
      callerQuery = query
      handle.refresh?.()
    },
  })
  await vt.waitForRender()
  // No initialQuery: the external Input opens empty. Setting the SAME
  // (empty) value must not fire onFilterChange (PickerHandle contract:
  // programmatic filters report exactly like typed ones).
  handle.setFilter?.('')
  await vt.waitForRender()
  assert.deepEqual(filterChanges, [], 'an unchanged empty programmatic filter must not be reported')
  assert.equal(handle.getFilter?.(), '', 'the external Input must stay empty')
  handle.close()
})

test('a synchronous category switch drops the stale seed of the inactive external category', async () => {
  const { vt, app } = startApp()
  const filterChanges: string[] = []
  let callerQuery = ''
  const categories: PickerCategory[] = [
    {
      id: 'search',
      label: 'Search',
      header: 'sessions · Search',
      externalFilter: true,
      cyclable: false,
      items: () => [{ value: 'session-a', label: 'alpha', description: '', group: 'w' }],
    },
    {
      id: 'browse',
      label: 'Main',
      header: 'sessions · Main',
      items: () => [
        { value: 'session-a', label: 'alpha', description: '', group: 'w' },
        { value: 'session-z', label: 'zulu', description: '', group: 'w' },
      ],
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
    initialQuery: 'z',
    onFilterChange: (query) => {
      filterChanges.push(query)
      callerQuery = query
      handle.refresh?.()
    },
  })
  // Switch to the INTERNAL browse category in the same turn — before the
  // external seed microtask drains. The seed belongs to the now-inactive
  // external category: it must be dropped (the internal category filters
  // itself), never reported from a dead view.
  handle.setCategory?.('browse')
  await vt.waitForRender()
  assert.deepEqual(filterChanges, [], 'the inactive category seed must never be reported')
  const view = vt.getViewport().join('\n')
  // The internal category applies the query itself (initialQuery 'z').
  assert.ok(view.includes('zulu'), `the internal filter must apply on the switched category:\n${view}`)
  assert.ok(!view.includes('alpha'), `a non-matching row must stay hidden:\n${view}`)
  handle.close()
})

test('a synchronous switch to a later external category reports the seed from the live category', async () => {
  const { vt, app } = startApp()
  const filterChanges: string[] = []
  let callerQuery = ''
  const categories: PickerCategory[] = [
    {
      id: 'search-a',
      label: 'Search A',
      header: 'sessions · Search A',
      externalFilter: true,
      cyclable: false,
      items: () => [{ value: 'session-a', label: 'alpha', description: '', group: 'w' }],
    },
    {
      id: 'search-b',
      label: 'Search B',
      header: 'sessions · Search B',
      externalFilter: true,
      cyclable: false,
      items: () => callerQuery === ''
        ? [{ value: 'session-a', label: 'alpha', description: '', group: 'w' }]
        : [
            { value: 'session-a', label: 'alpha', description: '', group: 'w' },
            { value: 'session-z', label: 'zulu', description: '', group: 'w' },
          ].filter(row => row.label.includes(callerQuery)),
    },
  ]
  const handle = app.openPicker(categories[0]!.items(), () => {}, () => {}, {
    enableSearch: true,
    header: 'sessions',
    categories,
    initialQuery: 'z',
    onFilterChange: (query) => {
      filterChanges.push(query)
      callerQuery = query
      handle.refresh?.()
    },
  })
  // Switch to the SECOND external category in the same turn: the first
  // category's seed microtask must die on the active-input identity
  // fence, and the second category's own seed must report the query once
  // through the live path.
  handle.setCategory?.('search-b')
  await vt.waitForRender()
  assert.deepEqual(filterChanges, ['z'], 'the seed must be reported exactly once, from the live category')
  assert.equal(handle.getFilter?.(), 'z', 'the live external Input must show the seed')
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('zulu'), `membership must reflect the reported query:\n${view}`)
  assert.ok(!view.includes('alpha'), `a non-matching row must stay hidden:\n${view}`)
  handle.close()
})

test('picker searches incrementally and selects on Enter', async () => {
  const { vt, app, picked } = startApp()
  const handle = app.openPicker(
    [
      { value: 'session-a', label: 'alpha', description: '01234567 · 2m · me/dsh-pi-tui', group: 'me/dsh-pi-tui' },
      { value: 'session-b', label: 'zulu', description: '89abcdef · 3h · work/atlasx', group: 'work/atlasx' },
      { value: 'session-c', label: 'mike', description: 'fedcba98 · 1d · me/dsh-pi-tui', group: 'me/dsh-pi-tui' },
    ],
    (value) => picked.push(value),
    () => {},
    { enableSearch: true, header: 'sessions', showHint: true },
  )
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('sessions'), `header missing:\n${view}`)
  assert.ok(view.includes('me/dsh-pi-tui'), `group header missing:\n${view}`)
  assert.ok(view.includes('work/atlasx'), `second group missing:\n${view}`)

  vt.sendInput('z')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('zulu'), `filtered row missing:\n${view}`)
  assert.ok(!view.includes('alpha'), `non-matching row visible:\n${view}`)

  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(picked, ['session-b'])
  handle.close()
})

test('picker setItems enriches rows and re-applies the active query', async () => {
  const { vt, app } = startApp()
  const handle = app.openPicker(
    [{ value: 'session-a', label: '01234567', description: '2m · me/dsh-pi-tui', group: 'me/dsh-pi-tui' }],
    () => {},
    () => {},
    { enableSearch: true, header: 'sessions', noMatchText: '  no matching sessions' },
  )
  await vt.waitForRender()
  vt.sendInput('footer')
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('no matching sessions'), `expected no-match:\n${view}`)

  handle.setItems([
    { value: 'session-a', label: 'fix footer rendering', description: '01234567 · 2m · me/dsh-pi-tui', group: 'me/dsh-pi-tui' },
  ])
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('fix footer rendering'), `enriched row missing:\n${view}`)
  handle.close()
})

test('picker Esc cancels', async () => {
  const { vt, app } = startApp()
  let cancelled = 0
  const handle = app.openPicker(
    [{ value: 'session-a', label: 'alpha' }],
    () => {},
    () => { cancelled += 1 },
    { enableSearch: true },
  )
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(cancelled, 1)
  handle.close()
})

test('generic picker preserves its selected row and hint after a short resize', async () => {
  const { vt, app } = startApp()
  vt.resize(80, 30)
  await vt.waitForRender()
  const picked: string[] = []
  app.openPicker(
    Array.from({ length: 24 }, (_, index) => ({ value: `choice-${index}`, label: `choice ${index}` })),
    value => picked.push(value),
    () => {},
    { header: 'Choices', showHint: true },
  )
  await vt.waitForRender()
  for (let index = 0; index < 17; index += 1) vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.resize(80, 10)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('choice 17'), `selected picker row must remain visible:\n${view}`)
  assert.ok(view.includes('Esc close'), `picker hint must remain visible:\n${view}`)
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(picked, ['choice-17'])
})

test('picker onFilterChange reports typed and programmatic edits once while live, never after close', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    { enableSearch: true, onFilterChange: (query) => changes.push(query) },
  )
  await vt.waitForRender()
  vt.sendInput('fo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['fo'])
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['fo', 'foo'])
  // The same value again must NOT repeat the callback.
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['fo', 'foo'], 'an unchanged filter must not re-report')
  // Clearing reports the empty query.
  handle.setFilter?.('')
  await vt.waitForRender()
  assert.deepEqual(changes, ['fo', 'foo', ''], 'clearing the filter must report the empty query')
  handle.close()
  handle.setFilter?.('bar')
  await vt.waitForRender()
  assert.deepEqual(changes, ['fo', 'foo', ''], 'closed picker cannot report')
})

test('categorized picker onFilterChange reports typed and programmatic edits', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    {
      enableSearch: true,
      onFilterChange: (query) => changes.push(query),
      categories: [
        { id: 'one', label: 'One', header: 'one', items: () => [{ value: 'a', label: 'alpha', description: '', group: '' }] },
        { id: 'two', label: 'Two', header: 'two', items: () => [{ value: 'b', label: 'beta', description: '', group: '' }] },
      ],
    },
  )
  await vt.waitForRender()
  vt.sendInput('be')
  await vt.waitForRender()
  assert.deepEqual(changes, ['be'], 'a typed edit must report on a categorized picker')
  handle.setFilter?.('al')
  await vt.waitForRender()
  assert.deepEqual(changes, ['be', 'al'], 'a programmatic edit must report on a categorized picker')
  handle.close()
})

test('picker onFilterChange never fires after a pre-aborted signal', async () => {
  const { vt, app } = startApp()
  const controller = new AbortController()
  controller.abort()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    { enableSearch: true, signal: controller.signal, onFilterChange: (query) => changes.push(query) },
  )
  await vt.waitForRender()
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, [], 'a pre-aborted picker must never report filter changes')
})

test('categorized picker onFilterChange never fires after the app is disposed', async () => {
  const { vt, app } = startApp()
  const changes: string[] = []
  const handle = app.openPicker(
    [{ value: 'a', label: 'alpha', description: '', group: '' }],
    () => {},
    () => {},
    {
      enableSearch: true,
      onFilterChange: (query) => changes.push(query),
      categories: [
        { id: 'one', label: 'One', header: 'one', items: () => [{ value: 'a', label: 'alpha', description: '', group: '' }] },
      ],
    },
  )
  await vt.waitForRender()
  handle.setFilter?.('foo')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'])
  // The app's final dispose hides overlays WITHOUT the handle's close
  // path — the disposal fence must still silence the callback.
  app.dispose()
  handle.setFilter?.('bar')
  await vt.waitForRender()
  assert.deepEqual(changes, ['foo'], 'a disposed app must not report filter changes')
})

test('fullscreen openPicker responds to mouse clicks (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  const picked: string[] = []
  app.openPicker(
    [
      { value: 'first', label: 'first choice' },
      { value: 'second', label: 'second choice' },
      { value: 'third', label: 'third choice' },
    ],
    (value) => { picked.push(value) },
    () => {},
    { header: 'Choices', showHint: true },
  )
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const secondRow = viewport.findIndex(line => line.includes('second choice'))
  assert.ok(secondRow >= 0, `second choice row missing:\n${viewport.join('\n')}`)
  const leftBorder = viewport[secondRow]?.indexOf('│') ?? -1
  assert.ok(leftBorder >= 0, 'picker frame left border missing')
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${secondRow + 1}M`)
  vt.sendInput(`\x1b[<0;${leftBorder + 3};${secondRow + 1}m`)
  await vt.waitForRender()
  assert.deepEqual(picked, ['second'], 'clicking the second item must activate it')
  app.dispose()
})
