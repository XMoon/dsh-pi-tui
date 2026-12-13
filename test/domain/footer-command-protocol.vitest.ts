/**
 * Headless tests for the footer command protocol (plan §17.5): the V1
 * JSON payload carries the safe StatusSnapshot projection — no secrets,
 * no live objects, no session events.
 * @module @xmoon76/dsh-pi-tui/footer-command-protocol.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildCommandInput } from '../../src/domain/footer/command-protocol.ts'
import { emptyStatusSnapshot, type StatusSnapshot } from '../../src/domain/status/types.ts'

/** Deep-mutable build shape (the snapshot is deeply readonly). */
type DeepMutable<T> = { -readonly [K in keyof T]: DeepMutable<T[K]> }

function mutableSnapshot(): DeepMutable<StatusSnapshot> {
  return emptyStatusSnapshot() as DeepMutable<StatusSnapshot>
}

test('the V1 payload serializes the snapshot + geometry', () => {
  const snap = mutableSnapshot()
  snap.composition.model = { provider: 'deepseek', id: 'flash', displayName: 'flash' }
  snap.interaction.displayPreset = 'focus'
  const input = buildCommandInput(snap, 160, 45)
  assert.equal(input.schemaVersion, 1)
  assert.deepEqual(input.surface, { width: 160, height: 45, fullscreen: false, focusedSeat: 'editor' })
  assert.deepEqual(input.view, { subject: 'main' })
  assert.equal(input.composition.model?.id, 'flash')
  assert.equal(input.interaction.displayPreset, 'focus')
  assert.ok(!('focusMode' in input.interaction), 'the canonical V1 projection must not expose the retired boolean')
})

test('the subagent view maps to the subject string', () => {
  const snap = mutableSnapshot()
  snap.view.subject = { kind: 'subagent', id: 'c1', mode: 'one-shot' }
  const input = buildCommandInput(snap, 80, 24)
  assert.deepEqual(input.view, { subject: 'subagent' })
})

test('the payload is an EXACT allow-list: unknown snapshot fields never reach the command', () => {
  // A hostile/legacy snapshot carrying sensitive extra fields: the
  // protocol builder must project ONLY its declared keys — JSON.stringify
  // of the input proves the allow-list byte-for-byte.
  const snap = mutableSnapshot()
  ;(snap as unknown as Record<string, unknown>).sessionEvents = [{ kind: 'user', text: 'secret prompt' }]
  ;(snap as unknown as Record<string, unknown>).apiKeys = { provider: 'sk-secret' }
  ;(snap as unknown as Record<string, unknown>).toolArguments = { command: 'private command' }
  ;(snap as unknown as Record<string, unknown>).env = { SECRET: 'private environment' }
  snap.workspace = { cwd: '/ws', branch: 'main' } as never
  const input = buildCommandInput(snap, 80, 24)
  const json = JSON.stringify(input)
  assert.deepEqual(Object.keys(JSON.parse(json)).sort(), [
    'schemaVersion', 'surface', 'view', 'composition', 'access', 'collaboration',
    'interaction', 'workspace', 'activity', 'usage', 'host',
  ].sort())
  assert.deepEqual(JSON.parse(json).workspace, { cwd: '/ws', branch: 'main' })
  // The injected sensitive fields are absent (no raw prompt, no secret).
  assert.ok(!json.includes('secret prompt'), 'raw prompts must never reach the command')
  assert.ok(!json.includes('sk-secret'), 'api keys must never reach the command')
  assert.ok(!json.includes('sessionEvents'), 'session events must never reach the command')
  assert.ok(!json.includes('apiKeys'), 'unknown snapshot fields must never reach the command')
  assert.ok(!json.includes('private command'))
  assert.ok(!json.includes('private environment'))
})
