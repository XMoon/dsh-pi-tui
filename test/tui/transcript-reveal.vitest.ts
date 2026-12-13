/**
 * Pure tests for the extracted search-reveal resolution
 * (`tui/transcript/reveal.ts`): which canonical Work/Context containers could
 * hide one row, and which of them hide it RIGHT NOW. The TuiApp-level
 * grant/revoke/promotion behaviour stays covered by
 * `disclosure-search-path.test.ts`; this file proves the rule itself and keeps
 * every positive control anchored by a negative one.
 * @module @xmoon76/dsh-pi-tui/transcript-reveal.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { TranscriptMessage } from '../../src/transcript.ts'
import {
  transcriptRevealAncestryFor,
  transcriptRevealPathFor,
} from '../../src/tui/transcript/reveal.ts'
import { clusterByMemberOf, projectTranscriptStructure, workByMemberOf } from '../../src/tui/transcript/structure.ts'

const thinking = (turn: number, text = 'reasoning'): TranscriptMessage => ({ kind: 'thinking', turn, text, running: true })
test('search reveals only actual canonical containers and their currently hidden ancestors', () => {
  const first: TranscriptMessage = {
    kind: 'system', turn: 1, text: 'A', context: true,
    contextPresentation: { form: 'snapshot', sourceKind: 'time-context', role: 'inject' },
  }
  const second: TranscriptMessage = { ...first, text: 'B' }
  const process = thinking(1)
  const outsider = thinking(2)
  const structure = projectTranscriptStructure([first, second, process])
  const workByMember = workByMemberOf(structure)
  const clusterByMember = clusterByMemberOf(structure)
  const work = workByMember.get(second)
  const cluster = clusterByMember.get(second)
  assert.ok(work && cluster, 'the nested snapshot cluster belongs to a canonical Work span')
  const inputs = { workByMember, clusterByMember, workIsContainer: true, clusterIsContainer: true }
  const both = transcriptRevealAncestryFor(second, inputs)
  assert.deepEqual(both, { work, cluster })
  assert.deepEqual(transcriptRevealAncestryFor(process, inputs), { work })
  assert.deepEqual(transcriptRevealAncestryFor(outsider, inputs), {})
  assert.deepEqual(transcriptRevealAncestryFor(second, { ...inputs, workIsContainer: false }), { cluster })
  assert.deepEqual(transcriptRevealAncestryFor(second, { ...inputs, clusterIsContainer: false }), { work })
  const flat = transcriptRevealAncestryFor(second, { ...inputs, workIsContainer: false, clusterIsContainer: false })
  assert.deepEqual(flat, {})
  assert.equal(transcriptRevealPathFor(flat, { workOpen: () => false, clusterOpen: () => false }), undefined)
  // A canonical owner excluded from the actual materialized projection is not a disclosure target.
  assert.deepEqual(transcriptRevealAncestryFor(second, { ...inputs, workOwnersMaterialized: new Set() }), { cluster })
  const workNode = { kind: 'work', owner: first }
  const clusterNode = { kind: 'context-cluster', owner: first }
  for (const [workOpen, clusterOpen, expected] of [
    [false, false, [workNode, clusterNode]],
    [true, false, [clusterNode]],
    [false, true, [workNode]],
    [true, true, undefined],
  ] as const) {
    assert.deepEqual(transcriptRevealPathFor(both, {
      workOpen: candidate => workOpen && candidate.owner === first,
      clusterOpen: candidate => clusterOpen && candidate.owner === first,
    }), expected)
  }
})
