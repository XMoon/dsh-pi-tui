/**
 * The input-recall SCOPE kernel — pure-semantics unit tests.
 *
 * These exercise ONLY `src/client/history/recall-scope.ts`'s public contract:
 * no terminal, no renderer, no Session and no history file. The point is the
 * rare boundaries of that contract — the sessionless-pool adoption, the
 * settlement/append watermark, the run-bounded occurrences and the linear
 * reconcile — because the PiTui adapter and the TSP adapter now share this ONE
 * implementation and neither may re-derive it.
 *
 * The PiTui-visible half of the same rules (the editor ↑/↓ stack, the mirror,
 * the real submit entries) stays covered by `test/client/pitui-composer-recall.vitest.ts`; the
 * renderer wiring by `test/tui/tern-tsp-submission.vitest.ts` and
 * `test/app/tern-tsp-history-recall-composition.vitest.ts`. Nothing here re-implements the merge:
 * every expectation is the OUTCOME the public API must produce.
 * @module @xmoon76/dsh-pi-tui/history-recall-scope.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createHistoryRecallScope, INPUT_RECALL_LIMIT } from '../../src/client/history/recall-scope.ts'

/** Settle one occurrence the kernel handed back, in append order. */
function settleToken(
  scope: ReturnType<typeof createHistoryRecallScope>,
  token: number | undefined,
  owner: string | undefined,
  outcome: 'written' | 'skipped',
  text: string,
): void {
  scope.settle({
    ...(token === undefined ? {} : { token }),
    owner,
    outcome,
    text,
    ...(outcome === 'written' ? { writeId: 'w-' + String(token) } : {}),
  })
}

test('the first published owner adopts the pool occurrence and closes on its own reseed', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['cwd-new', 'cwd-old'])
  assert.deepEqual(scope.snapshot(), ['cwd-new', 'cwd-old'])
  const poolToken = scope.rememberAccepted('pool prompt')
  assert.equal(typeof poolToken, 'number')
  assert.deepEqual(scope.snapshot(), ['pool prompt', 'cwd-new', 'cwd-old'])

  scope.begin('B')
  // The outgoing cwd recall never survives into the published owner, while the
  // pool's own unsettled occurrence is adopted (its row lands behind the
  // transition, so the snapshot cannot carry it yet).
  assert.deepEqual(scope.snapshot(), ['pool prompt'],
    'the boot cwd seed is gone and the adopted pool occurrence stays')

  scope.reset([], 'B', [])
  assert.deepEqual(scope.snapshot(), ['pool prompt'],
    "B's empty hydration snapshot must not drop the accepted pool input")
  assert.equal(scope.rememberAccepted('after close'), undefined,
    'the owner whose hydration committed the reseed closed the scope')
})

test('a pool occurrence settled under another identity stays out of the new owner, written or skipped', () => {
  // A row already written under `undefined` belongs to no Session; a SKIP under
  // `undefined` is equally foreign (cross-Session visibility follows the
  // SETTLEMENT's identity, not whether a row happened to exist).
  for (const outcome of ['written', 'skipped'] as const) {
    const scope = createHistoryRecallScope()
    scope.reset(['cwd-old'])
    const foreignToken = scope.rememberAccepted('/help')
    settleToken(scope, foreignToken, undefined, outcome, '/help')

    scope.begin('B')
    assert.deepEqual(scope.snapshot(), [],
      `a pool occurrence settled as ${outcome} under \`undefined\` never enters B`)

    const bToken = scope.rememberAccepted('b prompt')
    assert.equal(typeof bToken, 'number')
    assert.deepEqual(scope.snapshot(), ['b prompt'],
      `B's own accepted input is unaffected by the ${outcome} exclusion`)
  }
})

test('a replaced owner drops its pending occurrences, its settlements and its projection', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['a row'], 'A', [undefined])
  scope.begin('B')
  const bToken = scope.rememberAccepted('b pending')
  settleToken(scope, bToken, 'B', 'written', 'b pending')
  assert.deepEqual(scope.snapshot(), ['b pending'])

  // C publishes before B's hydration ever committed.
  scope.begin('C')
  assert.deepEqual(scope.snapshot(), [],
    "B's accepted occurrence and its settlement never cross into C")

  scope.reset(['c row'], 'C', [undefined])
  assert.deepEqual(scope.snapshot(), ['c row'], 'C carries only its own snapshot')

  // The A→B→A shape in the REAL publication order (a scope is only ever
  // published, then reseeded by its OWN owner): B's pending occurrence and its
  // settlement leave nothing behind when A is re-published and re-hydrated.
  scope.begin('B')
  const bPending = scope.rememberAccepted('b again')
  settleToken(scope, bPending, 'B', 'written', 'b again')
  scope.begin('A')
  assert.equal(scope.scopeFactCountForTest(), 0,
    "the replaced owner's durable settlement fact goes with its scope")
  scope.reset(['a row'], 'A', [undefined])
  assert.deepEqual(scope.snapshot(), ['a row'],
    'A recalls only its own rows — nothing accepted for B crosses back')
})

test('skipped, written and unsettled occurrences interleave in append order, not by outcome', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const a = scope.rememberAccepted('a')
  settleToken(scope, a, 'B', 'skipped', 'a')
  const b = scope.rememberAccepted('b')
  settleToken(scope, b, 'B', 'written', 'b')
  scope.rememberAccepted('c')          // still unsettled at the reseed

  scope.reset(['b'], 'B', ['w-' + String(b)])
  assert.deepEqual(scope.snapshot(), ['c', 'b', 'a'],
    'the skipped occurrence sits at its settlement rank, never hoisted ahead of every row')
})

test('a long run of identical pending input costs bounded state and never evicts an older occurrence', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const b = scope.rememberAccepted('b')
  const tokens: number[] = []
  for (let index = 0; index < 1000; index += 1) tokens.push(scope.rememberAccepted('a')!)

  assert.deepEqual(scope.snapshot(), ['a', 'b'],
    'the projection collapses adjacent duplicates to one row')

  // Settle EVERY token, including the ones a run superseded: only the live
  // occurrences may hold a durable fact.
  settleToken(scope, b, 'B', 'written', 'b')
  settleToken(scope, tokens[0], 'B', 'written', 'a')
  for (const token of tokens.slice(1)) settleToken(scope, token, 'B', 'skipped', 'a')
  assert.ok(scope.scopeFactCountForTest() <= 3,
    `a 1000-long run must not keep 1000 facts: ${scope.scopeFactCountForTest()}`)

  scope.reset(['a', 'b'], 'B', ['w-' + String(tokens[0]), 'w-' + String(b)])
  assert.deepEqual(scope.snapshot(), ['a', 'b'], 'the older distinct occurrence survives a thousand duplicates')
})

test('the per-owner append watermark outlives the bounded settlement queue', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const early = scope.rememberAccepted('early')
  settleToken(scope, early, 'B', 'skipped', 'early')   // appendsBefore = 0
  // 60 real writes followed by 100 policy skips evict both the early skip and the writes.
  for (let index = 0; index < 60; index += 1) {
    scope.settle({ owner: 'B', outcome: 'written', text: 'row' + index, writeId: 'w-' + index })
  }
  for (let index = 0; index < 100; index += 1) scope.settle({ owner: 'B', outcome: 'skipped', text: 'x' })
  const entries = Array.from({ length: 60 }, (_, index) => `row${59 - index}`)

  assert.equal(scope.scopeFactCountForTest(), 1, 'the evicted settlement still has its live occurrence fact')
  scope.reset(entries, 'B', Array.from({ length: 60 }, (_, index) => 'w-' + (59 - index)))
  assert.equal(scope.snapshot().length, 61, 'the evicted skip still contributes one row')
  assert.equal(scope.snapshot()[0], 'row59', 'the newest disk row is recalled first')
  assert.equal(scope.snapshot()[60], 'early',
    'the queue-evicted skip stays BEHIND the covered window it settled before')
})

test('a settlement of an occurrence the scope cap dropped neither resurrects it nor duplicates a row', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const tokens: number[] = []
  for (let index = 0; index < 130; index += 1) tokens.push(scope.rememberAccepted(`p${index}`)!)
  // Every occurrence settles as a write; the oldest 30 are already gone.
  for (const [index, token] of tokens.entries()) {
    settleToken(scope, token, 'B', 'written', `p${index}`)
  }
  const entries = Array.from({ length: 100 }, (_, index) => `p${129 - index}`)

  assert.equal(scope.scopeFactCountForTest(), INPUT_RECALL_LIMIT, 'only live occurrences own facts before reset')
  scope.reset(entries, 'B', Array.from({ length: 100 }, (_, index) => 'w-' + String(tokens[129 - index])))
  const recalled = scope.snapshot()
  assert.equal(recalled.length, INPUT_RECALL_LIMIT, 'the recall window stays capped at 100')
  assert.deepEqual(recalled, entries, 'no synthetic row is inserted for an occurrence the scope no longer holds')
  assert.equal(recalled.includes('p0'), false, 'a token the scope cap evicted never comes back')
})

test('boot recall keeps non-consecutive repeats and caps newest-first input', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['a', 'a', 'b', 'a'])
  assert.deepEqual(scope.snapshot(), ['a', 'b', 'a'])
  scope.reset(Array.from({ length: 150 }, (_, index) => 'r' + index))
  assert.deepEqual(scope.snapshot(), Array.from({ length: 100 }, (_, index) => 'r' + index))
})

test('the recall reconcile visits a linear number of positions in the scope and the window', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  for (let index = 1; index <= 100; index += 1) scope.rememberAccepted(`pending ${index}`)
  const rows: string[] = []
  for (let index = 1; index <= 100; index += 1) {
    const text = `written ${index}`
    rows.push(text)
    scope.settle({ owner: 'B', outcome: 'written', text, writeId: 'w-' + index })
  }

  scope.reset([...rows].reverse(), 'B', Array.from({ length: 100 }, (_, index) => 'w-' + (100 - index)))
  assert.deepEqual(scope.snapshot(), Array.from({ length: 100 }, (_, index) => 'pending ' + (100 - index)))
  assert.ok(scope.reconcileStepsForTest() <= 4 * (INPUT_RECALL_LIMIT + INPUT_RECALL_LIMIT),
    `the reconcile must stay linear: ${scope.reconcileStepsForTest()} positions visited`)
})

test('evicted skips retain their separate append boundaries', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const w = scope.rememberAccepted('w')
  const s1 = scope.rememberAccepted('s1')
  const w2 = scope.rememberAccepted('w2')
  const s2 = scope.rememberAccepted('s2')
  settleToken(scope, w, 'B', 'written', 'w')
  settleToken(scope, s1, 'B', 'skipped', 's1')
  settleToken(scope, w2, 'B', 'written', 'w2')
  settleToken(scope, s2, 'B', 'skipped', 's2')
  for (let index = 0; index < 100; index += 1) {
    scope.settle({ owner: 'B', outcome: 'skipped', text: 'x' })
  }

  scope.reset(['w2', 'w'], 'B', ['w-' + String(w2), 'w-' + String(w)])
  assert.deepEqual(scope.snapshot(), ['s2', 'w2', 's1', 'w'],
    'each evicted skip stays at the append boundary of its own settlement')
})

test('a blank input is refused an occurrence and never enters the projection', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['cwd'])
  assert.equal(scope.rememberAccepted('   '), undefined,
    'blank input is not a submission, even with an OPEN scope')
  assert.deepEqual(scope.snapshot(), ['cwd'], 'blank input adds no recall row')
})

test('the snapshot is a defensive copy: a caller cannot mutate the projection', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['a', 'b'])
  const first = scope.snapshot() as string[]
  first.push('injected')
  first[0] = 'clobbered'
  assert.deepEqual(scope.snapshot(), ['a', 'b'], 'the kernel owns its snapshot, not the caller')
})

// ---------------------------------------------------------------------------
// Cold cross-cwd seed provenance (writeId): the deterministic prefix is the
// writer's true append order — never a `ts` guess.
// ---------------------------------------------------------------------------

test('the cold seed prefix follows the real write order when stored ts is reversed', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  // Submission order is irrelevant; the SETTLE order is the writer's append
  // order. `b` is appended first, `a` second (so `a` is truly newer), while the
  // persisted ts says the opposite (ts is captured before the async write).
  scope.settle({ owner: 'B', outcome: 'written', text: 'b', writeId: 'w-b' })
  scope.settle({ owner: 'B', outcome: 'written', text: 'a', writeId: 'w-a' })
  // Disk seed in ts order: b newer, a older.
  scope.reset(['b', 'a'], 'B', ['w-b', 'w-a'])
  assert.deepEqual(scope.snapshot(), ['a', 'b'],
    'the open scope appends (a last) lead the recall; each row appears exactly once')
})

test('skip, tokenless write and a later same-text write interleave at their real append positions', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const firstA = scope.rememberAccepted('a')
  scope.settle({ token: firstA, owner: 'B', outcome: 'skipped', text: 'a' })
  // A tokenless writer (steer) appends z between the two Enters.
  scope.settle({ owner: 'B', outcome: 'written', text: 'z', writeId: 'w-z' })
  const secondA = scope.rememberAccepted('a')
  scope.settle({ token: secondA, owner: 'B', outcome: 'written', text: 'a', writeId: 'w-a' })
  scope.rememberAccepted('p') // still unsettled when the reseed lands
  scope.reset(['a', 'z'], 'B', ['w-a', 'w-z'])
  assert.deepEqual(scope.snapshot(), ['p', 'a', 'z', 'a'],
    'p stays newest, the written a precedes z, and the skipped a keeps its settlement rank')
})

test('150 window writes keep the newest 100 real appends with an evicted early skip boundary', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const early = scope.rememberAccepted('early')
  scope.settle({ token: early, owner: 'B', outcome: 'skipped', text: 'early' })
  for (let index = 0; index < 150; index += 1) {
    scope.settle({ owner: 'B', outcome: 'written', text: `row${index}`, writeId: `w${index}` })
  }
  const entries = Array.from({ length: 150 }, (_, index) => `row${149 - index}`)
  const writeIds = Array.from({ length: 150 }, (_, index) => `w${149 - index}`)
  scope.reset(entries, 'B', writeIds)
  assert.equal(scope.snapshot().length, INPUT_RECALL_LIMIT, 'the recall window stays capped at 100')
  assert.equal(scope.snapshot()[0], 'row149', 'the newest real append leads')
  assert.equal(scope.snapshot().at(-1), 'row50', 'the window is the newest 100 real writes')
  assert.ok(!scope.snapshot().includes('early'),
    'a skip older than the whole 100-write window is outside the recall projection')
})

test('a forged or reused writeId with different text never cancels the real current append', () => {
  const scope = createHistoryRecallScope()
  scope.reset(['anchor'], 'A', [undefined])
  scope.begin('B')
  const token = scope.rememberAccepted('a')
  scope.settle({ token, owner: 'B', outcome: 'written', text: 'a', writeId: 'w1' })
  // The disk seed carries a non-authoritative row that reuses the id with a
  // different body; only the exact (id, text) pair of the real append is
  // removed from the baseline.
  scope.reset(['a', 'forged'], 'B', ['w1', 'w1'])
  assert.deepEqual(scope.snapshot(), ['a', 'forged'],
    'the real append leads, the forged row survives and nothing is cancelled')
})

test('writeIds must stay positionally aligned with entries', () => {
  const scope = createHistoryRecallScope()
  scope.begin('B')
  assert.throws(() => scope.reset(['a', 'b'], 'B', ['w1']), /positionally aligned/)
})

test('a written settlement without a writeId fails the provenance commit loudly', () => {
  const scope = createHistoryRecallScope()
  scope.begin('B')
  scope.settle({ owner: 'B', outcome: 'written', text: 'a' })
  assert.throws(() => scope.reset(['a'], 'B', [undefined]), /carries no writeId/)
})
