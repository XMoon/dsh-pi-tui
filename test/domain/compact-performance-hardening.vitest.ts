/**
 * PR4/F4 hardening: large-history / grouping performance characterization.
 *
 * The F4 pure transforms must scale linearly and the presentation must not
 * resolve the active search reveal owner once per projected row (the
 * accidental O(n^2) this suite guards). The app-level guard is an operation
 * COUNT, not a wall-clock threshold, so it is stable in CI; the parser's
 * distinct-label dedup is guarded by a many-distinct smoke budget with a
 * >2000x margin.
 * @module @xmoon76/dsh-pi-tui/compact-performance-hardening.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { contextProvenance } from '../../src/domain/transcript/context-semantics.ts'
import type { TranscriptMessage } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const thinking = (turn: number, index: number): TranscriptMessage => ({ kind: 'thinking', turn, text: `reason ${index}`, running: false })
const tool = (turn: number, index: number): TranscriptMessage => ({ kind: 'tool', turn, name: 'read', args: `{"p":${index}}`, result: 'ok', status: 'ok' })
const assistant = (turn: number, index: number): TranscriptMessage => ({ kind: 'assistant', turn, text: `narration ${index}` })
const user = (turn: number, index: number): TranscriptMessage => ({ kind: 'user', turn, text: `prompt ${index}` })
/** P1 process-heavy: User + many Thinking/Tool + Assistant, repeated. */
function processHeavy(turns: number, perTurn = 8): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (let turn = 0; turn < turns; turn += 1) {
    out.push(user(turn, turn))
    for (let step = 0; step < perTurn; step += 1) {
      out.push(thinking(turn, step))
      out.push(tool(turn, step))
    }
    out.push(assistant(turn, turn))
  }
  return out
}

test('an active search resolves the reveal owner O(1) times per projection, not per row', () => {
  const messages = processHeavy(2000, 8) // ~36000 rows, ~2000 Work spans
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset: 'compact' } })
  app.start()
  startedApps.add(app)
  app.setTranscript(messages, new Map())
  app.resetTranscriptPresentationDiagnosticsForTest()
  app.setTranscriptSearchTarget({
    query: 'reason 0',
    match: { id: 0, turn: 0, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message: messages[1]!, // the first Thinking member of the first Work span
  })
  const diagnostics = app.transcriptPresentationDiagnosticsForTest()
  // The whole projection may resolve the owner a small constant number of
  // times (one per projection epoch); it must NEVER be proportional to the
  // number of Work spans or rows.
  assert.ok(diagnostics.searchOwnerResolutions > 0 && diagnostics.searchOwnerResolutions <= 3,
    `the reveal owner must be memoized per projection, got ${diagnostics.searchOwnerResolutions} resolutions for ${messages.length} rows`)
})

test('a many-distinct large source array dedupes in first-seen order within a linear-time smoke budget', () => {
  // Many DISTINCT labels plus a duplicate tail. The legacy `includes()` scan is
  // O(entries × distinct) and took ~32s at this size, while the Set path is
  // ~15ms — a >2000x margin, so this fails clearly on a quadratic regression
  // without being load-flaky. (A 100-distinct fixture would NOT guard it: the
  // legacy scan is then only O(entries × 100).)
  const changes = [
    ...Array.from({ length: 40000 }, (_, index) => ({ path: `file-${index}.ts` })),
    ...Array.from({ length: 100 }, (_, index) => ({ path: `file-${index}.ts` })),
  ]
  const start = performance.now()
  const provenance = contextProvenance({ kind: 'agent-instructions', form: 'instructions', changes })
  const elapsed = performance.now() - start
  assert.equal(provenance.label, Array.from({ length: 40000 }, (_, index) => `file-${index}.ts`).join(', '),
    'every distinct label keeps its first-seen order and the duplicate tail adds nothing')
  assert.ok(elapsed < 5000, `distinct-label dedup took ${elapsed.toFixed(0)}ms; expected a single linear pass`)
})
