/**
 * TS7 ONE-authority identity: the stable `src/transcript.ts` facade must
 * re-export the canonical `src/domain/transcript/**` owners.
 * Keep that identity, the dependency direction, and the sole provenance writer.
 * @module @xmoon76/dsh-pi-tui/transcript-domain-identity.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { foldTranscript as facadeFoldTranscript, TranscriptFolder as FacadeTranscriptFolder } from '../../src/transcript.ts'
import { foldTranscript as canonicalFoldTranscript, TranscriptFolder as CanonicalTranscriptFolder } from '../../src/domain/transcript/folder.ts'

const SRC = fileURLToPath(new URL('../../src/', import.meta.url))

/** Every production source file under `src/`, recursively. */
function productionSources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      out.push(...productionSources(path))
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) {
      out.push(path)
    }
  }
  return out
}

test('the facade re-exports the canonical TranscriptFolder identity', () => {
  assert.strictEqual(FacadeTranscriptFolder, CanonicalTranscriptFolder)
  assert.strictEqual(facadeFoldTranscript, canonicalFoldTranscript)
})

test('the stable transcript facade owns no implementation and imports no client/tui module', () => {
  const source = readFileSync(new URL('../../src/transcript.ts', import.meta.url), 'utf8')
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  assert.equal(/\brenderTranscriptMarkdown\b/.test(code), false, 'the Markdown exporter is not a facade export')
  assert.equal(/\b(?:function|class)\s/.test(code), false, 'the facade declares no local function/class implementation')
  assert.equal(/^\s*import\b/m.test(code), false, 'the facade is pure re-exports — no local imports')
  assert.equal(/from\s+['"][^'"]*(?:\/client\/|\/tui\/)/.test(code), false, 'the facade imports neither client/** nor tui/**')
})

test('the post-turn replay provenance is marked only by the ONE fold authority', () => {
  // `markPostTurnReplayEvidence` is fold-internal authority: only the fold can
  // know a row materialized after its owning turn's `turn/end`. The weak sidecar
  // lives in `semantics.ts` (a sibling module) purely to keep the grouping
  // eligibility authority importable without a folder <-> grouping value cycle,
  // so this locks the "only the fold writes it" claim that used to be a comment.
  const MARKER_CALL = /(?<!function )\bmarkPostTurnReplayEvidence\s*\(/u
  const callers = productionSources(SRC)
    .filter(path => MARKER_CALL.test(readFileSync(path, 'utf8')))
    .map(path => path.slice(SRC.length))
  assert.deepEqual(callers, ['domain/transcript/folder.ts'])
})
