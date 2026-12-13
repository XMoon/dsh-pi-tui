import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { scanSource, scanTree } from '../../scripts/raw-persistence-coupling-gate.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const ROOT = join(import.meta.dirname, '..', '..')

test('all physical-persistence tokens are reported, including consecutive violations', () => {
  const file = 'src/example.ts'
  const source = [
    'const first = await persistence.readRaw(id)',
    'const second = await persistence.readRaw(other)',
    'const artifact = persistence.locate({ id })',
    "const path = join(dir, 'session.jsonl')",
    "const generation = join(dir, 'session.v2.jsonl')",
  ].join('\n')
  assert.deepEqual(scanSource(file, source).map(({ file, line, token }) => ({ file, line, token })), [
    { file, line: 1, token: 'readRaw' },
    { file, line: 2, token: 'readRaw' },
    { file, line: 3, token: '.locate(' },
    { file, line: 4, token: 'session.jsonl' },
    { file, line: 5, token: 'session.vN' },
  ])
})

test('semantic session-query reads are clean', () => {
  const source = [
    "import { DirectSessionReader } from './runtime/direct/session-direct.ts'",
    'const rows = await reader.list(undefined)',
    'const projections = await reader.projectionBatch(rows)',
  ].join('\n')
  assert.deepEqual(scanSource('src/clean.ts', source), [])
})

test('the source tree scan reaches nested TSX files', (t) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('raw-persistence-tree-')
  mkdirSync(join(root, 'nested'))
  writeFileSync(join(root, 'nested', 'example.tsx'), 'const raw = persistence.readRaw(id)\n')
  assert.deepEqual(scanTree(root).map(({ file, line, token }) => ({ file, line, token })), [
    { file: 'nested/example.tsx', line: 1, token: 'readRaw' },
  ])
})

test('the real gate CLI scans the clean production tree', () => {
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'raw-persistence-coupling-gate.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /raw-persistence coupling gate: clean/u)
})
