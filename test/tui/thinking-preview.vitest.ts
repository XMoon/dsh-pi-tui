/**
 * The compact Thinking follow-end window (dsh-web running collapsed-reasoning
 * parity): the visible window always ends at the reasoning tail, and the
 * clip never splits a wide/grapheme cell.
 * @module @xmoon76/dsh-pi-tui/thinking-preview.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import { thinkingPreviewTail } from '../../src/tui/components/transcript/thinking-preview.ts'

test('thinkingPreviewTail leaves a line that fits untouched', () => {
  assert.equal(thinkingPreviewTail('hello', 5), 'hello')
  assert.equal(thinkingPreviewTail('hello', 10), 'hello')
  assert.equal(thinkingPreviewTail('', 5), '')
  assert.equal(thinkingPreviewTail('hello', 0), '')
})

test('thinkingPreviewTail shifts its window right as new tokens arrive', () => {
  const first = thinkingPreviewTail('abcdefghijklmnop', 6)
  const grown = thinkingPreviewTail('abcdefghijklmnopQRST', 6)
  assert.equal(first, 'klmnop')
  assert.equal(grown, 'opQRST')
  assert.ok(grown.endsWith('T'), 'the newest token must stay visible')
})

test('thinkingPreviewTail never splits a wide CJK grapheme at its left edge', () => {
  const line = '你好世界你好世界'
  const tail = thinkingPreviewTail(line, 5)
  assert.ok(visibleWidth(tail) <= 5, `the window must fit its budget: ${JSON.stringify(tail)}`)
  assert.equal(tail, '世界', 'the maximal suffix fits without cutting a wide cell')
  // A wide grapheme is dropped whole, never half-rendered.
  assert.equal(tail.includes('\uFFFD'), false)
})

test('the running preview never starts inside an emoji or combining grapheme', () => {
  for (const grapheme of ['👩‍💻', 'e\u0301']) {
    const line = `prefix${grapheme}Z`
    const budget = visibleWidth(grapheme + 'Z')
    assert.equal(thinkingPreviewTail(line, budget), grapheme + 'Z')
    assert.equal(thinkingPreviewTail(line, 1), 'Z')
  }
})

test('thinkingPreviewTail with a budget of one column keeps the last character', () => {
  assert.equal(thinkingPreviewTail('abcdef', 1), 'f')
})
