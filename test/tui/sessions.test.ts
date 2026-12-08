/**
 * Headless tests for the `/sessions` picker support: pure row assembly and
 * the searchable picker overlay driven through the virtual terminal.
 * Session derived state (titles, presets) is Host-owned and arrives through
 * the projection port — see session-reader-port.vitest.ts and
 * session-browser-read-owner.vitest.ts for those contracts.
 * @module @xmoon76/dsh-pi-tui/sessions.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import {

  buildSessionTree,
  findSessionMatch,
  formatSessionAge,
  sameWorkspace,
  sanitizeSessionSearchInput,
  sanitizeTerminalText,
  sessionPickerItem,
  shortSessionId,
  workspaceKey,
  type SessionPickerRow,
} from '../../src/tui/pickers/sessions.ts'
/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

test('shortSessionId strips the prefix and keeps 8 characters', () => {
  assert.equal(shortSessionId('session-0123456789abcdef'), '01234567')
  assert.equal(shortSessionId('session_0123456789'), '01234567')
  assert.equal(shortSessionId('abc'), 'abc')
})

test('workspaceKey takes the last two path segments', () => {
  assert.equal(workspaceKey('/home/user/project/me/dsh-pi-tui'), 'me/dsh-pi-tui')
  assert.equal(workspaceKey('/tmp'), '/tmp')
  assert.equal(workspaceKey(undefined), '(no workspace)')
  assert.equal(workspaceKey(''), '(no workspace)')
})

test('sameWorkspace ignores trailing separators and rejects unrooted cwds', () => {
  assert.equal(sameWorkspace('/a/b', '/a/b'), true)
  assert.equal(sameWorkspace('/a/b', '/a/b/'), true, 'a trailing slash is the same workspace')
  assert.equal(sameWorkspace('/a/b', '/a/b//'), true)
  assert.equal(sameWorkspace('/a/b', '/a/c'), false)
  assert.equal(sameWorkspace('/a', '/'), false)
  assert.equal(sameWorkspace(undefined, '/a'), false, 'an unrooted session never scopes in')
  assert.equal(sameWorkspace('/a', undefined), false)
  assert.equal(sameWorkspace('', '/a'), false)
  assert.equal(sameWorkspace(undefined, undefined), false)
})

test('sameWorkspace normalizes dot segments (round-2 review finding)', () => {
  assert.equal(sameWorkspace('/ws/project/./', '/ws/project'), true, 'a ./ segment is the same workspace')
  assert.equal(sameWorkspace('/ws/project-a/../project-a', '/ws/project-a'), true, 'a .. round-trip is the same workspace')
  assert.equal(sameWorkspace('/ws/project-a/../project-b', '/ws/project-b'), true)
  assert.equal(sameWorkspace('/ws/project/../other', '/ws/project'), false)
  assert.equal(sameWorkspace('/a/b/..', '/a'), true)
})

test('formatSessionAge is compact and bounded', () => {
  const now = 1_000_000_000_000
  assert.equal(formatSessionAge(now - 5_000, now), 'now')
  assert.equal(formatSessionAge(now - 60_000, now), '1m')
  assert.equal(formatSessionAge(now - 3_600_000, now), '1h')
  assert.equal(formatSessionAge(now - 2 * 86_400_000, now), '2d')
  assert.equal(formatSessionAge(now - 45 * 86_400_000, now), '1mo')
  assert.equal(formatSessionAge(now - 400 * 86_400_000, now), '1y')
  assert.equal(formatSessionAge(now + 60_000, now), 'now')
})

test('sessionPickerItem assembles a titled row with meta and group', () => {
  const row: SessionPickerRow = {
    id: 'session-0123456789abcdef',
    updatedAt: 1_000,
    createdAt: 1_000,
    title: 'fix footer rendering',
    cwd: '/home/user/project/me/dsh-pi-tui',
    preset: 'minimal',
    live: false,
  }
  const item = sessionPickerItem(row, 'session-other')
  assert.equal(item.value, 'session-0123456789abcdef')
  assert.equal(item.label, 'fix footer rendering')
  assert.equal(item.group, 'me/dsh-pi-tui')
  assert.ok(item.description.includes('01234567'), `short id missing: ${item.description}`)
  assert.ok(item.description.includes('preset:minimal'), `preset missing: ${item.description}`)
  assert.ok(!item.description.includes('sub'), `unexpected sub marker: ${item.description}`)
  assert.ok(!item.description.includes('fork'), `unexpected fork marker: ${item.description}`)
  assert.ok(!item.description.includes('live'), `unexpected live marker: ${item.description}`)
})

test('sessionPickerItem uses updatedAt when a Remote row has no createdAt', () => {
  const row: SessionPickerRow = {
    id: 'session-remote-age',
    updatedAt: Date.now() - 2 * 86_400_000,
    live: false,
  }
  assert.ok(sessionPickerItem(row, '').description.includes('2d'))
})

test('sessionPickerItem marks the current session, subagents, live (never fork)', () => {
  const row: SessionPickerRow = {
    id: 'session-0123456789abcdef',
    updatedAt: 1_000,
    createdAt: 1_000,
    cwd: '/home/user/project',
    origin: 'subagent',
    parentSession: 'session-fff',
    live: true,
  }
  const item = sessionPickerItem(row, 'session-0123456789abcdef')
  assert.ok(item.label.startsWith('● '), `current marker missing: ${item.label}`)
  assert.ok(item.description.split(' · ').includes('sub'), `sub marker missing: ${item.description}`)
  assert.ok(!item.description.split(' · ').includes('fork'),
    `a subagent must not carry the fork marker: ${item.description}`)
  assert.ok(item.description.includes('live'), `live marker missing: ${item.description}`)
  // Untitled sessions fall back to the short id as the label.
  assert.equal(item.label, '● 01234567')
})

test('sessionPickerItem badges only historical ordinary-fork metadata', () => {
  // Pre-rc.1 ordinary forks persisted a parentSession; that leftover metadata
  // keeps its explanatory badge.
  const legacy: SessionPickerRow = {
    id: 'session-legacy0000', updatedAt: 1_000, createdAt: 1_000, parentSession: 'session-parent', live: false,
  }
  assert.ok(sessionPickerItem(legacy, '').description.split(' · ').includes('fork'))
  // An rc.1 ordinary fork is an independent Session with no parent at all.
  const fresh: SessionPickerRow = { id: 'session-fresh0000', updatedAt: 1_000, createdAt: 1_000, live: false }
  assert.ok(!sessionPickerItem(fresh, '').description.split(' · ').includes('fork'))
})

function treeRow(id: string, parentSession?: string, origin?: 'subagent'): SessionPickerRow {
  return {
    id,
    updatedAt: 0,
    createdAt: 0,
    live: false,
    ...(parentSession === undefined ? {} : { parentSession }),
    ...(origin === undefined ? {} : { origin }),
  }
}

test('buildSessionTree follows real subagent lineage depth', () => {
  const rows = buildSessionTree([
    treeRow('root'),
    treeRow('child', 'root', 'subagent'),
    treeRow('grandchild', 'child', 'subagent'),
  ])
  assert.deepEqual(rows.map(entry => [entry.row.id, entry.depth]), [
    ['root', 0], ['child', 1], ['grandchild', 2],
  ])
})

test('buildSessionTree keeps ordinary fork metadata at root depth', () => {
  const rows = buildSessionTree([
    treeRow('root'),
    treeRow('child', 'root'),
    treeRow('grandchild', 'child'),
    treeRow('new-fork'),
  ])
  assert.deepEqual(rows.map(entry => [entry.row.id, entry.depth]), [
    ['root', 0], ['child', 0], ['grandchild', 0], ['new-fork', 0],
  ])
})

test('buildSessionTree degrades an orphan subagent to root depth', () => {
  const rows = buildSessionTree([treeRow('orphan', 'missing-parent', 'subagent'), treeRow('root')])
  assert.deepEqual(rows.map(entry => [entry.row.id, entry.depth]), [
    ['orphan', 0], ['root', 0],
  ])
})

test('buildSessionTree places guarded cycle members once, without infinite traversal', () => {
  const twoNode = buildSessionTree([treeRow('a', 'b', 'subagent'), treeRow('b', 'a', 'subagent')])
  assert.deepEqual(twoNode.map(entry => [entry.row.id, entry.depth]), [['a', 0], ['b', 1]])
  const self = buildSessionTree([treeRow('self', 'self', 'subagent')])
  assert.deepEqual(self.map(entry => [entry.row.id, entry.depth]), [['self', 0]])
})

// ── headless picker behavior through the virtual terminal ────────────────

function startApp(): { vt: VirtualTerminal; app: TuiApp; picked: string[] } {
  const vt = new VirtualTerminal(100, 30)
  const picked: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
  })
  app.start()
  startedApps.add(app)
  return { vt, app, picked }
}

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

test('picker prefills the search from the initial query', async () => {
  const { vt, app } = startApp()
  const handle = app.openPicker(
    [
      { value: 'session-a', label: 'alpha' },
      { value: 'session-b', label: 'zulu' },
    ],
    () => {},
    () => {},
    { enableSearch: true, initialQuery: 'z' },
  )
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('zulu'), `prefiltered row missing:\n${view}`)
  assert.ok(!view.includes('alpha'), `non-matching row visible:\n${view}`)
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

test('findSessionMatch resolves a full exact id ahead of an earlier prefix match', () => {
  const rows: SessionPickerRow[] = [
    { id: 'session-alpha-first-main', updatedAt: 3, createdAt: 3, live: false },
    { id: 'session-alpha', updatedAt: 2, createdAt: 2, live: false },
    { id: 'session-alpha-second-main', updatedAt: 1, createdAt: 1, live: false },
  ]
  assert.equal(findSessionMatch(rows, 'session-alpha')?.id, 'session-alpha',
    'the exact id wins even though an earlier row carries the same prefix')
  assert.equal(findSessionMatch(rows, 'session-alpha-second-main')?.id, 'session-alpha-second-main')
})

test('findSessionMatch resolves only a unique non-empty prefix, never row order', () => {
  const rows: SessionPickerRow[] = [
    { id: 'session-11111111-2222-3333-4444-555555555555', updatedAt: 2, createdAt: 2, live: false },
    { id: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', updatedAt: 3, createdAt: 3, live: false },
    { id: 'session-99999999-8888-7777-6666-555555555555', updatedAt: 1, createdAt: 1, live: false },
  ]
  assert.equal(findSessionMatch(rows, 'session-aaaaaaaa-bbbb')?.id, 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  assert.equal(findSessionMatch(rows, 'aaaaaaa')?.id, 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  assert.equal(findSessionMatch(rows, 'session-9999')?.id, 'session-99999999-8888-7777-6666-555555555555')
  assert.equal(findSessionMatch(rows, 'nope'), undefined)
  assert.equal(findSessionMatch(rows, ''), undefined)

  const duplicates: SessionPickerRow[] = [
    { id: 'session-dupe-newest', updatedAt: 9, createdAt: 9, live: false },
    { id: 'session-dupe-older', updatedAt: 1, createdAt: 1, live: false },
  ]
  assert.equal(findSessionMatch(duplicates, 'session-dupe'), undefined,
    'a duplicate prefix is ambiguous even when the first row is the newest')
  assert.equal(findSessionMatch(duplicates, 'dupe'), undefined,
    'the short-id form is ambiguous exactly like the session- prefix form')
  assert.equal(findSessionMatch(duplicates, 'session-'), undefined,
    'an empty session- prefix never matches every listed row')
  assert.equal(findSessionMatch(duplicates, 'session_'), undefined,
    'an empty session_ prefix never matches every listed row')
  assert.equal(findSessionMatch(duplicates, 'session-'), undefined)
  assert.equal(findSessionMatch([{ id: 'session-only', updatedAt: 1, createdAt: 1, live: false }], 'session-'), undefined,
    'an empty prefix is not resolved by a single-row roster either')
})


test('findSessionMatch resolves a long session_ prefix, not only the eight-character short id', () => {
  // F3: the CLI accepts any legal hex prefix length. The old matcher only
  // compared `session-`-prefixed ids verbatim and otherwise used the EIGHT
  // character `shortSessionId`, so a longer `session_` prefix never matched.
  const rows: SessionPickerRow[] = [
    { id: 'session_abcdef1234567890abcdef1234567890', updatedAt: 2, createdAt: 2, live: false },
    { id: 'session_fedcba9876543210fedcba9876543210', updatedAt: 1, createdAt: 1, live: false },
  ]
  assert.equal(findSessionMatch(rows, 'session_abcdef123')?.id, 'session_abcdef1234567890abcdef1234567890')
  assert.equal(findSessionMatch(rows, 'abcdef123')?.id, 'session_abcdef1234567890abcdef1234567890')
  assert.equal(findSessionMatch(rows, 'session_abcdef1234567890abcdef123')?.id,
    'session_abcdef1234567890abcdef1234567890')
  assert.equal(findSessionMatch(rows, 'session_ffff'), undefined, 'an unmatched long prefix stays unresolved')
  assert.equal(findSessionMatch(rows, 'session_abcdef1234567890abcdef1234567890abcdef'), undefined,
    'a longer-than-id prefix never matches')
})

test('sanitizeTerminalText strips C0, DEL, C1 and complete ESC sequences', () => {
  // C0: ESC + OSC payload + BEL → the whole sequence is removed by the
  // shared projection; a lone ESC and other C0 controls are dropped.
  assert.equal(sanitizeTerminalText('\x1b]0;PWNED\x07needle'), 'needle')
  // A bare ESC plus a final byte is a COMPLETE escape form: the whole pair
  // is protocol, so it never leaks its payload byte as visible text.
  assert.equal(sanitizeTerminalText('a\x1bb'), 'a')
  assert.equal(sanitizeTerminalText('a\x00b\x7fc'), 'abc')
  // C1: U+009B (CSI) and U+009D (OSC) in 8-bit form are controls to a
  // UTF-8 terminal — the WHOLE sequence must be consumed, never leaving its
  // parameter/terminator bytes as visible picker text.
  assert.equal(sanitizeTerminalText('a\u009b2Jb'), 'ab')
  assert.equal(sanitizeTerminalText('a\u009d0;PWNED\u0007b'), 'ab')
  // Visible text survives untouched.
  assert.equal(sanitizeTerminalText('plain needle text'), 'plain needle text')
})

test('workspaceKey sanitizes terminal control sequences in the group header', () => {
  // The group header is rendered straight to the terminal; a malicious
  // cwd (Host boundary value) must never inject ESC/OSC/C1.
  assert.equal(workspaceKey('/ws\x1b]0;PWNED\x07'), '/ws')
  assert.equal(workspaceKey('/a\u009b2Jb'), '/ab')
  assert.equal(workspaceKey('/home/user/project'), 'user/project')
})

test('sanitizeSessionSearchInput canonicalizes remove-NUL → trim → cap-500', () => {
  // The ONE canonical client query: NUL removal BEFORE trim, so NUL
  // adjacent to padding whitespace can never leave a padded canonical
  // behind (the Host trims again as a no-op — local and Host never drift).
  assert.equal(sanitizeSessionSearchInput('\0 needle \0'), 'needle')
  assert.equal(sanitizeSessionSearchInput('  needle  '), 'needle')
  assert.equal(sanitizeSessionSearchInput('needle'), 'needle')
  // Cap at 500 UTF-16 units AFTER trim, without splitting a surrogate pair.
  assert.equal(sanitizeSessionSearchInput(' ' + 'x'.repeat(500)).length, 500)
  assert.equal(sanitizeSessionSearchInput('x'.repeat(500) + '\u{1F600}').length, 500)
  assert.equal(sanitizeSessionSearchInput('x'.repeat(500) + '\u{1F600}').endsWith('x'), true)
  assert.equal(sanitizeSessionSearchInput('x'.repeat(499) + '\u{1F600}'), 'x'.repeat(499))
})
