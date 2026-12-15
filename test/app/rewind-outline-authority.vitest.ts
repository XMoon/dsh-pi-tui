/** Shared rewind outline row projection. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { rewindOutlineRows } from '../../src/app/surface/rewind-presentation.ts'

test('shared row builder: the first outline entry is excluded on every branch (no predecessor boundary)', () => {
  const rows = rewindOutlineRows([
    { turn: 0, seq: 0, prompt: 'first', response: 'r' },
    { turn: 1, seq: 6, prompt: 'second', response: 'r' },
    { turn: 2, seq: 12, prompt: 'third', response: 'r' },
  ])
  assert.deepEqual(rows.map(row => row.value), ['12', '6'], 'newest-first, first entry excluded')
  assert.match(rows[0]!.label, /turn 2 · third/)
})
