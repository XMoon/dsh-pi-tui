/**
 * M6-2A Loader branch: the `cordis.patch.yml` contract that separates the
 * Direct / Host-only graphs from the daemon supervisor.
 *
 * Evidence level: STATIC config contract (L2). It proves the shipped patch
 * declares the daemon Coordinator row and the exact `!!js` disable conditions
 * that keep the short-lived supervisor PID from owning Host business or
 * tripping a required-entry startup failure. It is NOT the packed Loader mount
 * audit (L5) — that runs against a real installed candidate.
 * @module @xmoon76/dsh-pi-tui/m6-2a-loader-branch.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const patch = readFileSync(fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url)), 'utf8')

/** The exact daemon-supervisor disable expression (PoC-proven mechanism). */
const DAEMON_DISABLED = `disabled: !!js "ctx.get('tuiDaemonStartup') !== undefined"`

/** Extract the block of one `- id: <id>` row (until the next top-level row). */
function rowBlock(id: string): string {
  const lines = patch.split('\n')
  const start = lines.findIndex(line => line.trim() === `- id: ${id}`)
  assert.notEqual(start, -1, `row ${id} must exist`)
  let end = start + 1
  while (end < lines.length) {
    const trimmed = lines[end].trim()
    if (trimmed.startsWith('- id:') || trimmed === '- insert:') break
    end += 1
  }
  return lines.slice(start, end).join('\n')
}

test('the daemon Coordinator row injects tuiDaemonStartup and nothing else', () => {
  const block = rowBlock('pi-tui-daemon-launcher')
  assert.match(block, /name: '@xmoon76\/dsh-pi-tui\/daemon-launcher'/u)
  assert.match(block, /inject: \[tuiDaemonStartup\]/u)
  assert.ok(!block.includes('disabled:'), 'the daemon control-plane row must never be disabled')
})

test('webserver is conditionally disabled under the daemon supervisor', () => {
  const block = rowBlock('webserver')
  // It stays gated on tuiStartup for Direct/Host-only, and is disabled only
  // when the daemon service is published (a required entry left pending would
  // otherwise fail startup).
  assert.match(block, /inject: \[tuiStartup\]/u)
  assert.ok(block.includes(DAEMON_DISABLED), 'webserver carries the daemon disable condition')
})

for (const id of ['pi-tui-visual-tools', 'mcp-manager', 'file-reference-local', 'deliverable-file-references']) {
  test(`${id} is conditionally disabled under the daemon supervisor`, () => {
    const block = rowBlock(id)
    assert.ok(block.includes(DAEMON_DISABLED), `${id} must not mount in the daemon supervisor`)
  })
}

test('the shared MCP manager row is declared exactly once with its official inject', () => {
  const rows = patch.split('\n').filter(line => line.trim() === '- id: mcp-manager')
  assert.equal(rows.length, 1, 'the Host composition must own exactly ONE mcp-manager row')
  const block = rowBlock('mcp-manager')
  assert.match(block, /name: '@deepseek-ai\/dsh-mcp-manager'/u)
  assert.match(block, /inject: \[credentials\]/u,
    'the manager resolves credential templates through the already-mounted provider')
  // The user profile's own servers must be inherited through the row id: this
  // composition layer never writes mcp-manager config.
  assert.ok(!/^ {6}config:/mu.test(block), 'the row must not declare a config block')
})

test('the shared terminal controller row is declared exactly once and disabled only in the daemon supervisor', () => {
  const rows = patch.split('\n').filter(line => line.trim() === '- id: terminal-controller')
  assert.equal(rows.length, 1, 'the Host composition must own exactly ONE terminal-controller row')
  const block = rowBlock('terminal-controller')
  assert.match(block, /name: '@deepseek-ai\/dsh-api-terminal-controller'/u)
  assert.ok(block.includes(DAEMON_DISABLED), 'the terminal controller must not mount in the daemon supervisor')
})

test('the canonical preferences row is a config-only carrier disabled only in the daemon supervisor', () => {
  const block = rowBlock('pi-tui-preferences')
  assert.match(block, /name: '@xmoon76\/dsh-pi-tui\/preferences'/u)
  assert.ok(block.includes(DAEMON_DISABLED), 'the supervisor PID must own no canonical preference authority')
  assert.ok(!block.includes('tuiStartup'), 'the row must NOT be gated on tuiStartup (--help and a Host-only graph still need it)')
  assert.ok(!/^ {6}config:/mu.test(block), 'the row must not pin a default config into every profile')
})

test('the web-preferences schema row is NOT disabled (it only projects Config)', () => {
  const block = rowBlock('pi-tui-web-preferences')
  assert.ok(!block.includes('disabled:'), 'the schema-only row stays mounted for Profile Config projection')
})

/**
 * The Host rows that gate on `tuiStartup`. Under the daemon backend the
 * supervisor never publishes that service, so each row carries the SAME daemon
 * disable used by the other Host-business rows, and keeps its original
 * injection for Host-only graphs.
 */
const HOST_TUI_STARTUP_DAEMON_DISABLED: ReadonlyArray<readonly [string, RegExp]> = [
  ['pi-tui-performance-host', /inject: \[tuiStartup, sessionProjections\]/u],
  ['workspace-files', /inject: \[tuiStartup\]/u],
  ['workspace-controller', /inject: \[tuiStartup\]/u],
  ['directory-picker', /inject: \[tuiStartup\]/u],
  ['pi-tui-schedule', /inject: \[tuiStartup, sessionController\]/u],
]

test('every Host tuiStartup row is conditionally disabled in the daemon supervisor', () => {
  for (const [id, inject] of HOST_TUI_STARTUP_DAEMON_DISABLED) {
    const block = rowBlock(id)
    assert.ok(block.includes(DAEMON_DISABLED),
      `${id} must be absent from the daemon supervisor instead of pending on tuiStartup`)
    assert.match(block, inject, `${id} must keep its Host-only injection`)
  }
  for (const retired of [
    'tui-app',
    'pi-tui-extension-host',
    'pi-tui-builtins',
    'pi-tui-direct-connection',
    'pi-tui-direct-file-upload',
    'pi-tui-direct-session-controller',
  ]) {
    assert.equal(patch.split('\n').some(line => line.trim() === `- id: ${retired}`), false,
      `retired Direct row ${retired} must not exist in cordis.patch.yml`)
  }
})

test('the daemon supervisor also disables the remaining storage and projection authorities', () => {
  // These official dsh-base rows are the Session/Storage/Jobs/Gateway/Account/
  // Attachment authorities. Under the daemon backend the CLI is a SHORT-LIVED
  // supervisor; the real Host is the detached local-host.mjs. Leaving any of
  // these enabled would be a SECOND Host business authority in the supervisor.
  for (const id of ['session-query-sqlite', 'storage', 'storage-domain', 'session-projection']) {
    const block = rowBlock(id)
    assert.ok(block.includes(DAEMON_DISABLED), `${id} must be daemon-disabled so the supervisor owns no second Host authority`)
  }
})
