import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { test } from 'vitest'
import { discoverOrdinaryTestFiles } from '../../scripts/test-discovery.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

test('ordinary static scanning reaches every owner and excludes infrastructure and Split', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-static-scan-')
  const expected = ['app/session/a.vitest.ts', 'root.vitest.ts', 'tmux/case.vitest.mjs', 'tooling/case.vitest.mjs']
  for (const file of [...expected, 'support/case.vitest.ts', 'app/fixtures/case.vitest.mjs',
    'compat/case.vitest.ts', 'integration/split-process/a.vitest.ts',
    'integration/split-upgrade/a.vitest.ts', 'app/old.test.ts']) {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, '')
  }
  assert.deepEqual(discoverOrdinaryTestFiles(root), expected)
})
