import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createOpeningJournal } from '../../src/app/surface/opening-journal.ts'

type Event = { readonly kind: string }

test('the live opening cut buffers only its target until live delivery takes ownership', () => {
  const journal = createOpeningJournal<Event>()
  const token = journal.begin('s1')
  const cut = journal.cut('s1')
  assert.ok(cut !== undefined)
  assert.equal(journal.isOpening('s1'), true)
  assert.equal(journal.isOpening('s2'), false)
  assert.equal(journal.cut('s2'), undefined)
  journal.close('s2')
  journal.record('s2', { kind: 'wrong' })
  journal.record('s1', { kind: 'pre-commit' })
  assert.deepEqual(cut, { id: 's1', events: [{ kind: 'pre-commit' }] })
  journal.close('s1')
  assert.equal(journal.isOpening('s1'), false)
  journal.record('s1', { kind: 'post-commit' })
  assert.deepEqual(journal.cut('s1'), cut)
  assert.deepEqual(cut.events, [{ kind: 'pre-commit' }])
  assert.equal(journal.current(), token)
  journal.clear(token)
  assert.equal(journal.cut('s1'), undefined)
})

test('a stale clear cannot retire a replacement opening; reset retires the current one', () => {
  const journal = createOpeningJournal<Event>()
  const first = journal.begin('s1')
  const second = journal.begin('s2')
  journal.record('s2', { kind: 'kept' })
  journal.clear(first)
  assert.equal(journal.current(), second)
  assert.deepEqual(journal.cut('s2'), { id: 's2', events: [{ kind: 'kept' }] })
  journal.reset()
  journal.clear(second)
  assert.equal(journal.current(), undefined)
  assert.equal(journal.cut('s2'), undefined)
})
