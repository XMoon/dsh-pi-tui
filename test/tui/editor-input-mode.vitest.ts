/**
 * Pure tests for the editor input-mode codec (src/tui/interaction/editor-input-mode.ts):
 * the `!` / `!!` prefixes are editor STATE, never document text — the
 * codec serializes a mode + body back into the wire form at host
 * boundaries and decodes serialized lines (history entries, pastes,
 * restored submissions) into mode + body.
 * @module @xmoon76/dsh-pi-tui/editor-input-mode.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  editorModeFromHistoryEntry,
  serializeEditorInput,
  serializedDraftHasPayload,
} from '../../src/tui/interaction/editor-input-mode.ts'

test('wire form preserves shell mode, empty prefixes and literal exclamation marks', () => {
  for (const [mode, body, wire] of [
    ['prompt', 'hello', 'hello'],
    ['prompt', 'echo !', 'echo !'],
    ['shell-context', 'pwd', '!pwd'],
    ['shell-context', '', '!'],
    ['shell-context', 'echo !', '!echo !'],
    ['shell-local', 'pwd', '!!pwd'],
    ['shell-local', '', '!!'],
    ['shell-local', '!echo !', '!!!echo !'],
  ] as const) {
    assert.equal(serializeEditorInput(mode, body), wire)
    assert.deepEqual(editorModeFromHistoryEntry(wire), { mode, text: body })
  }
})

test('serializedDraftHasPayload: the shared empty-input verdict', () => {
  // Plain empty + whitespace-only: no payload.
  assert.equal(serializedDraftHasPayload(''), false)
  assert.equal(serializedDraftHasPayload('   '), false)
  assert.equal(serializedDraftHasPayload('\n\t '), false)
  // A bare shell prefix IS payload (§7.6: never killed by an empty guard).
  assert.equal(serializedDraftHasPayload('!'), true)
  assert.equal(serializedDraftHasPayload('!!'), true)
  assert.equal(serializedDraftHasPayload('!pwd'), true)
  assert.equal(serializedDraftHasPayload('!!pwd'), true)
  // Normal prompts are payload.
  assert.equal(serializedDraftHasPayload('hello'), true)
  assert.equal(serializedDraftHasPayload('  hello  '), true)
})
