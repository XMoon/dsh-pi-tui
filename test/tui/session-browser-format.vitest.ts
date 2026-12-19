/** Shared active Browser display, identity and query boundaries. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  findSessionMatch,
  formatSessionAge,
  sanitizeSessionSearchInput,
  shortSessionId,
  workspaceKey,
} from '../../src/tui/pickers/sessions.ts'
import { filterSessionRows, sessionRowMatchesQuery, sessionSearchKeys } from '../../src/domain/session/browser.ts'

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

test('the shared matcher rejects empty identities and prefixes longer than the full id', () => {
  const rows = [{ id: 'session_abcdef1234567890abcdef1234567890' }]
  for (const query of ['', 'session-', 'session_', 'session_ffff', 'session_abcdef1234567890abcdef1234567890abcdef']) {
    assert.equal(findSessionMatch(rows, query), undefined, query)
  }
  assert.equal(findSessionMatch(rows, 'abcdef123')?.id, rows[0]!.id)
  assert.equal(findSessionMatch(rows, 'session_abcdef1234567890abcdef123')?.id, rows[0]!.id)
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

test('session search keys align with the official fuzzy and substring fields', () => {
  assert.deepEqual(sessionSearchKeys({
    id: 'session-a',
    title: 'Compact app',
    cwd: '/workspace/project',
    preset: 'reviewer',
    workspace: { title: 'Alpha', path: '/host/alpha' },
  }), {
    fuzzy: ['Compact app', 'Alpha'],
    substring: ['session-a', '/workspace/project', '/host/alpha', 'reviewer'],
  })
  const row = {
    id: 'session-compact',
    title: 'compact app',
    cwd: '/workspace/project',
    preset: 'reviewer',
    workspace: { title: 'Alpha', path: '/host/alpha' },
  }
  assert.equal(sessionRowMatchesQuery(row, 'cpt'), true)
  assert.equal(sessionRowMatchesQuery({ ...row, title: 'Refactor build' }, 'fab'), false,
    'a subsequence inside a prose word never matches')
  assert.equal(sessionRowMatchesQuery(row, 'rvwr'), false, 'preset text is substring-only')
  assert.equal(sessionRowMatchesQuery(row, 'reviewer'), true)
})

test('session search ranks prefix, substring, word-start subsequence, then substring-key matches', () => {
  const rows = [
    { id: 'session-path', title: 'Other', cwd: '/x/compact', workspace: { title: 'Misc', path: '/misc' } },
    { id: 'session-subsequence', title: 'c-o-m-p-a-c-t' },
    { id: 'session-substring', title: 'my compact' },
    { id: 'session-prefix', title: 'compact' },
  ]
  assert.deepEqual(filterSessionRows(rows, 'comp').map(row => row.id), [
    'session-prefix',
    'session-substring',
    'session-subsequence',
    'session-path',
  ])
})

test('session search requires every term and folds width, diacritics and Chinese word starts', () => {
  const rows = [
    { id: 'session-a', title: 'Compact app', workspace: { title: 'Alpha', path: '/host/alpha' } },
    { id: 'session-b', title: 'Compact beta', workspace: { title: 'Beta', path: '/host/beta' } },
    { id: 'session-c', title: 'Other', workspace: { title: 'Alpha', path: '/host/alpha' } },
  ]
  assert.deepEqual(filterSessionRows(rows, 'compact alpha').map(row => row.id), ['session-a'])
  assert.deepEqual(filterSessionRows(rows, 'compact host').map(row => row.id), ['session-a', 'session-b'])
  assert.deepEqual(filterSessionRows([{ id: 'session-wide', title: 'ＣＯＭＰＡＣＴ café' }], 'compact cafe').map(row => row.id),
    ['session-wide'])
  assert.deepEqual(filterSessionRows([{ id: 'session-han', title: '项目工作区' }], '工作').map(row => row.id),
    ['session-han'])
  assert.deepEqual(filterSessionRows([{ id: 'session-966', title: 'Łódź' }], 'lodz').map(row => row.id),
    ['session-966'])
})
