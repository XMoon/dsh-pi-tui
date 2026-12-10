/**
 * The display-only `/copy` projection over the shared visual placement planner.
 *
 * These cases pin the two dangerous directions: a consumed marker must vanish,
 * and EVERY byte that is not a consumed marker must survive exactly (CRLF, CJK,
 * tabs, code fences, ordinary definitions, unpublished/duplicate markers). The
 * expected strings are built from hand-written source text — never from the
 * planner's own output — so a planner regression cannot move the expectation
 * with it.
 * @module @xmoon76/dsh-pi-tui/domain/visual-display-copy.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { visibleAssistantTextForCopy } from '../../src/domain/visual/display-copy.ts'
import type { PublishedVisual } from '../../src/domain/visual/publication.ts'

const REF_A = `sv2_${'a'.repeat(20)}`
const REF_B = `sv2_${'b'.repeat(20)}`

function marker(ref: string): string {
  return `[dsh-visual-${ref}]: <#>`
}

/** A qualified publication: the copy projection only reads `ref`/order. */
function publication(ref: string, title = 'Request latency'): PublishedVisual {
  return {
    ref,
    turn: 0,
    step: 1,
    stepStartSeq: 5,
    callSeq: 6,
    resultSeq: 7,
    callId: `present-${ref.slice(-1)}`,
    source: {
      ref,
      type: 'chart',
      title,
      turn: 0,
      step: 0,
      stepStartSeq: 1,
      callSeq: 2,
      resultSeq: 3,
      callId: `chart-${ref.slice(-1)}`,
      chart: {
        version: 1,
        type: 'chart',
        kind: 'bars',
        title,
        unit: 'ms',
        series: [{ label: 'p50', value: 42 }],
      },
      svg: undefined,
      svgSource: undefined,
      svgAdmissionWidth: undefined,
    },
  }
}

test('no publications returns the original flat text even when it looks like a marker', () => {
  const text = `Keep ${marker(REF_A)} exactly.`
  assert.equal(visibleAssistantTextForCopy({ text, publications: [] }), text)
})

test('a marker-only answer copies nothing while its text block contributes no fake row', () => {
  const text = marker(REF_A)
  assert.equal(
    visibleAssistantTextForCopy({ text, publications: [publication(REF_A)] }),
    '',
  )
})

test('copy joins original text blocks without consumed markers or injected definitions', () => {
  const before = `第一段。\r\n\r\n${marker(REF_A)}\r\n\r\n`
  const after = `\t第二段 😀\r\n\r\n${marker(REF_A)}\r\n\r\n${marker(REF_B)}\r\n\r\n[link]: https://example.com/x "Title"\r\n\r\n\`\`\`\r\n${marker(REF_A)}\r\n\`\`\`\r\n`
  const content: ContentBlock[] = [
    { type: 'text', text: before },
    { type: 'reasoning', text: 'internal reasoning' },
    { type: 'text', text: after },
  ]
  assert.equal(
    visibleAssistantTextForCopy({ text: before + after, content, publications: [publication(REF_A)] }),
    '第一段。\r\n\r\n\r\n\r\n' + after,
  )
})

test('a tail-only publication adds no text and removes no marker-shaped prose', () => {
  const text = 'Plain answer with no marker.'
  assert.equal(
    visibleAssistantTextForCopy({ text, publications: [publication(REF_A)] }),
    text,
  )
})
