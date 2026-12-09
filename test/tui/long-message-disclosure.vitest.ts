/**
 * Pure tests for the ONE long-message disclosure geometry shared by the user
 * bubble and the relay Context row.
 * @module @xmoon76/dsh-pi-tui/long-message-disclosure.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { longMessageDisclosureWindow } from '../../src/tui/transcript/long-message-disclosure.ts'

const geometry = { thresholdRows: 10, headRows: 4, tailRows: 3 }
const marker = (hidden: number): string => `… ${hidden} hidden`

test('a body at or below the threshold is never folded', () => {
  const body = Array.from({ length: 10 }, (_, index) => `row ${index}`)
  const window = longMessageDisclosureWindow(body, geometry, { expanded: false, marker })
  assert.equal(window.long, false)
  assert.equal(window.markerRow, undefined)
  assert.deepEqual(window.rows, body)
  assert.equal(window.hiddenRows, 0)
  assert.equal(window.sourceIndices, undefined, 'unfolded rows use identity source mapping')
})

test('a long body keeps head + marker + tail with the hidden count between them', () => {
  const body = Array.from({ length: 30 }, (_, index) => `row ${index}`)
  const window = longMessageDisclosureWindow(body, geometry, { expanded: false, marker })
  assert.equal(window.long, true)
  assert.equal(window.markerRow, 4)
  assert.equal(window.hiddenRows, 30 - 4 - 3)
  assert.deepEqual(window.rows, [...body.slice(0, 4), '… 23 hidden', ...body.slice(-3)])
  assert.deepEqual(window.sourceIndices, [0, 1, 2, 3, -1, 27, 28, 29],
    'copy provenance preserves visible source rows and identifies the marker')
})

test('an expanded body renders in full with no marker and no duplicated rows', () => {
  const body = Array.from({ length: 30 }, (_, index) => `row ${index}`)
  const window = longMessageDisclosureWindow(body, geometry, { expanded: true, marker })
  assert.equal(window.long, true)
  assert.equal(window.markerRow, undefined)
  assert.equal(window.hiddenRows, 0)
  assert.equal(window.sourceIndices, undefined, 'unfolded rows use identity source mapping')
  assert.deepEqual(window.rows, body)
})
