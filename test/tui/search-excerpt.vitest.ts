import assert from 'node:assert/strict'
import { test } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import { formatHighlightedSearchExcerpt } from '../../src/tui/presentation/search-excerpt.ts'

interface PaintedRun {
  readonly kind: 'plain' | 'match'
  readonly text: string
}

function paint(
  snippet: string,
  highlights: readonly { readonly start: number; readonly end: number }[] | undefined,
  maxCells: number,
): { readonly output: string; readonly runs: readonly PaintedRun[] } {
  const runs: PaintedRun[] = []
  const output = formatHighlightedSearchExcerpt(
    snippet,
    highlights,
    maxCells,
    (text) => {
      runs.push({ kind: 'plain', text })
      return text
    },
    (text) => {
      runs.push({ kind: 'match', text })
      return text
    },
  )
  return { output, runs }
}

test('whitespace folding maps raw highlight spans onto the painted excerpt', () => {
  const snippet = 'alpha\n\tbeta needle gamma'
  const needleStart = snippet.indexOf('needle')
  const { output, runs } = paint(
    snippet,
    [{ start: needleStart, end: needleStart + 'needle'.length }],
    80,
  )
  assert.equal(output, 'alpha beta needle gamma')
  assert.deepEqual(runs.filter(run => run.kind === 'match').map(run => run.text), ['needle'])
  assert.equal(runs.map(run => run.text).join(''), output)

  const whitespace = paint('alpha\n\tbeta', [{ start: 5, end: 7 }], 80)
  assert.equal(whitespace.output, 'alpha beta')
  assert.deepEqual(whitespace.runs.filter(run => run.kind === 'match').map(run => run.text), [' '])
})

test('a deep highlight opens a bounded window around the first match at 44 cells', () => {
  const snippet = `${'a'.repeat(80)}NEEDLE${'b'.repeat(80)}`
  const { output, runs } = paint(snippet, [{ start: 80, end: 86 }], 44)
  assert.equal(visibleWidth(output), 44)
  assert.ok(output.startsWith('…'))
  assert.ok(output.endsWith('…'))
  assert.ok(output.includes('NEEDLE'))
  assert.deepEqual(runs.filter(run => run.kind === 'match').map(run => run.text), ['NEEDLE'])
})

test('wide CJK and emoji graphemes are never split by the highlight window', () => {
  const prefix = '中'.repeat(60)
  const snippet = `${prefix}😀ne${'文'.repeat(60)}`
  const emojiStart = prefix.length
  for (const maxCells of [12, 20, 44] as const) {
    const { output, runs } = paint(snippet, [{ start: emojiStart, end: emojiStart + 4 }], maxCells)
    assert.equal(output.isWellFormed(), true, `well-formed UTF-16 at ${maxCells} cells`)
    assert.ok(visibleWidth(output) <= maxCells, `width bound at ${maxCells} cells`)
    assert.equal(runs.filter(run => run.kind === 'match').map(run => run.text).join(''), '😀ne')
    assert.ok(output.includes('😀ne'), `the whole emoji match stays visible at ${maxCells} cells`)
  }
})

test('control sequences are sanitized before any highlight slicing or painting', () => {
  const hostile = 'safe \x1b[31mred\x1b[0m \x1b]0;title\x07 \u009b2Jtail'
  const { output, runs } = paint(hostile, [{ start: 0, end: 4 }], 80)
  assert.ok(!output.includes('\x1b'))
  assert.ok(!output.includes('\u009b'))
  assert.ok(!output.includes('title'))
  assert.ok(!output.includes('[31m'))
  assert.ok(output.includes('safe'))
  assert.ok(output.includes('red'))
  assert.ok(output.includes('tail'))
  assert.deepEqual(runs.filter(run => run.kind === 'match'), [], 'raw offsets are discarded after sanitization')

  const narrow = paint(hostile, [{ start: 0, end: 4 }], 10)
  assert.ok(visibleWidth(narrow.output) <= 10)
  assert.ok(!narrow.output.includes('\x1b'))

  assert.equal(formatHighlightedSearchExcerpt('   \t\n  ', [{ start: 0, end: 1 }], 20, text => text, text => text), '')
  assert.equal(formatHighlightedSearchExcerpt('\x1b[31m\x07\u009b', undefined, 20, text => text, text => text), '')
  assert.equal(formatHighlightedSearchExcerpt('anything', undefined, 0, text => text, text => text), '')
})

test('out-of-range, unordered and overlapping highlight spans normalize safely', () => {
  const snippet = '0123456789Needle0123456789'
  const { output, runs } = paint(snippet, [
    { start: 100, end: 200 },
    { start: 22, end: 6 },
    { start: 12, end: 18 },
    { start: 10, end: 16 },
    { start: -5, end: 4 },
  ], 80)
  assert.equal(output, snippet)
  assert.deepEqual(runs.filter(run => run.kind === 'match').map(run => run.text), ['0123', 'Needle01'])
  assert.equal(runs.map(run => run.text).join(''), output)
})
