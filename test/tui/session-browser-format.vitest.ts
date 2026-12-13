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
