/** A failing disposer must retain the owned evidence when requested. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'

test('a cleanup-disposer failure retains the test root when retention is requested', async t => {
  const base = testLifecycle({ after: t.onTestFinished }).tempDir('lifecycle-retention-')
  let dispose
  const life = testLifecycle({ after: cleanup => { dispose = cleanup } })
  const root = life.tempDir('retention-', base)
  const evidence = join(root, 'plist-source.txt')
  writeFileSync(evidence, 'owned-evidence\n', { mode: 0o600 })
  life.retainOnCleanupFailure()
  life.defer(() => { throw new Error('cleanup refused') })
  await assert.rejects(dispose, /cleanup refused/u)
  assert.equal(readFileSync(evidence, 'utf8'), 'owned-evidence\n')
})
