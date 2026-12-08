import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { scanSource, scanTree } from '../../scripts/temp-hygiene-gate.mjs'

const TEST_ROOT = join(import.meta.dirname, '..')
const REPO_ROOT = join(TEST_ROOT, '..')

test('direct synchronous and async temp creation are reported at their actual lines', () => {
  const file = 'test/example.test.ts'
  const source = "const a = mkdtempSync('/tmp/a-')\nconst b = await fs.mkdtemp('/tmp/b-')\n"
  assert.deepEqual(scanSource(file, source), [
    { file, line: 1, api: 'mkdtempSync' },
    { file, line: 2, api: 'mkdtemp' },
  ])
})

test('lifecycle-owned temp creation is clean', () => {
  assert.deepEqual(scanSource('test/clean.test.ts', "const dir = testLifecycle(t).tempDir('example-')"), [])
})

test('tree scan reaches residual and native sources, excluding only the allowed helper and non-source files', (t) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-gate-tree-')
  mkdirSync(join(root, 'support'))
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'support', 'temp-lifecycle.ts'), "const a = mkdtempSync('/tmp/a-')")
  writeFileSync(join(root, 'app', 'stray.test.ts'), "const a = mkdtempSync('/tmp/a-')")
  writeFileSync(join(root, 'app', 'stray.vitest.mjs'), "const b = await fs.mkdtemp('/tmp/b-')")
  writeFileSync(join(root, 'notes.md'), 'mkdtempSync')
  assert.deepEqual(scanTree(root).sort((a, b) => a.file.localeCompare(b.file)), [
    { file: join(root, 'app', 'stray.test.ts'), line: 1, api: 'mkdtempSync' },
    { file: join(root, 'app', 'stray.vitest.mjs'), line: 1, api: 'mkdtemp' },
  ])
})

test('an ambiguous allowed basename fails both the tree scan and CLI', (t) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-gate-ambiguous-')
  for (const directory of ['app', 'tui']) {
    mkdirSync(join(root, directory))
    writeFileSync(join(root, directory, 'temp-lifecycle.ts'), "const a = mkdtempSync('/tmp/a-')")
  }
  assert.deepEqual(scanTree(root), [
    { file: 'temp-lifecycle.ts', line: 0, api: 'ambiguous-allowlist-entry' },
  ])
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'temp-hygiene-gate.mjs'), root], {
    encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /two files share an allowed basename/u)
})

test('repository test tree satisfies temp hygiene', () => {
  const violations = scanTree(TEST_ROOT)
  assert.deepEqual(violations, [])
})
