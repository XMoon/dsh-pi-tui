/**
 * The single-pack contract: `pack:artifact` must stay a pure pack, and the
 * local `pack:release` orchestration must keep every explicit stage.
 *
 * @module pack-artifact.vitest
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const packStages = PACKAGE.scripts['pack:artifact'].split(/\s+&&\s+/u)
const packArgs = packStages.at(-1).split(/\s+/u).slice(1)

function assertOrder(text, parts) {
  let cursor = -1
  for (const part of parts) {
    const next = text.indexOf(part, cursor + 1)
    assert.ok(next > cursor, `'${part}' is missing or out of order in: ${text}`)
    cursor = next
  }
}

test('the root package has ONE lifecycle-free pack entry and no implicit hooks', () => {
  const scripts = PACKAGE.scripts
  assert.equal(scripts.prepack, undefined, 'a prepack lifecycle hook must not come back')
  assert.equal(scripts.postpack, undefined, 'a postpack lifecycle hook must not come back')
  assert.equal(scripts.prepare, undefined, 'the husky prepare lifecycle hook must not come back')
  assert.equal(packStages.length, 2)
  assert.match(packStages[0], /^rm -f /u)
  assert.match(packStages[1], /^pnpm pack /u)
  assert.ok(packArgs.includes('--config.ignore-scripts=true'))
})

test('the published dependency graph owns no Koffi copy', () => {
  assert.equal(PACKAGE.dependencies.koffi, undefined, 'TUI production dependencies must not carry koffi')
  assert.equal(PACKAGE.optionalDependencies?.koffi, undefined, 'koffi must not be an optional production dependency')
  assert.equal(PACKAGE.peerDependencies.koffi, undefined, 'koffi must not be pushed to the Profile as a peer')
})

test('pack:release is the explicit full order and never delegates to a second builder', () => {
  assertOrder(PACKAGE.scripts['pack:release'], [
    'pnpm clean',
    'pnpm clean:fork',
    'pnpm build',
    'pnpm typecheck:bundle',
    'pnpm test:product',
    'pnpm pack:artifact',
    'pnpm smoke:release',
    'pnpm smoke:fresh-profile',
  ])
})
