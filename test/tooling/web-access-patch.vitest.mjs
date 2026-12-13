/**
 * The generated bundle-layer Web roster must stay in sync with its ONE
 * production authority and stay reachable from the installed package.
 *
 * The roster is generated from `src/app/host/features/web-roster.ts` because
 * every official Web row must be a profile-owned Loader entry: a command-line
 * overlay declaration is what made the official ConfigEditor refuse the user
 * writes this PR fixes. A hand-edited, stale or unlisted generated patch would
 * either resurrect that bug or silently drop rows from the Browser graph.
 *
 * @module @xmoon76/dsh-pi-tui/web-access-patch.vitest
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'vitest'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
test('the generated Web patch is byte-identical to the production roster', { timeout: 20_000 }, () => {
  const result = spawnSync(process.execPath, [
    '--import', 'tsx/esm', 'scripts/generate-web-access-patch.mjs', '--check',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 })
  assert.equal(result.status, 0, `the generated Web patch drifted:\n${result.stdout}\n${result.stderr}`)
})
