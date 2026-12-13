import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, vi } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'

test('cleanup removes nested roots recursively after all disposers, in reverse registration order', async t => {
  vi.stubEnv('DSH_TEST_KEEP_TMP', '0')
  t.onTestFinished(() => vi.unstubAllEnvs())
  const base = testLifecycle({ after: t.onTestFinished }).tempDir('lifecycle-order-')
  let cleanup
  const life = testLifecycle({ after: callback => { cleanup = callback } })
  const order = []
  life.defer(() => { assert.ok(existsSync(root)); order.push('first') })
  const root = life.tempDir('root-', base)
  assert.equal(dirname(root), base)
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  writeFileSync(join(root, 'a', 'b', 'deep.txt'), 'payload')
  life.defer(async () => {
    assert.equal(readFileSync(join(root, 'a', 'b', 'deep.txt'), 'utf8'), 'payload')
    order.push('second')
  })
  await cleanup()
  assert.deepEqual(order, ['second', 'first'])
  assert.equal(existsSync(root), false)
})

test('invalid prefixes are rejected before any directory is created', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const base = life.tempDir('lifecycle-prefix-')
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) assert.throws(() => life.tempDir(bad, base), TypeError)
  assert.deepEqual(readdirSync(base), [])
})

for (const retain of [false, true]) test(`cleanup failure surfaces and other disposers run; retain=${retain}`, async t => {
  vi.stubEnv('DSH_TEST_KEEP_TMP', '0')
  t.onTestFinished(() => vi.unstubAllEnvs())
  const base = testLifecycle({ after: t.onTestFinished }).tempDir('lifecycle-failure-')
  let cleanup
  const life = testLifecycle({ after: callback => { cleanup = callback } })
  const root = life.tempDir('root-', base)
  const evidence = join(root, 'source.txt')
  writeFileSync(evidence, 'owned-evidence\n')
  if (retain) life.retainOnCleanupFailure()
  const order = []
  life.defer(() => { order.push('remaining') })
  life.defer(() => { order.push('failed'); throw new Error('cleanup refused') })
  await assert.rejects(cleanup, /cleanup refused/u)
  assert.deepEqual(order, ['failed', 'remaining'])
  assert.equal(existsSync(root), retain)
  if (retain) assert.equal(readFileSync(evidence, 'utf8'), 'owned-evidence\n')
})

test('keep mode retains the owned directory and reports its path', async t => {
  const base = testLifecycle({ after: t.onTestFinished }).tempDir('lifecycle-keep-')
  let cleanup
  const life = testLifecycle({ after: callback => { cleanup = callback } })
  const root = life.tempDir('root-', base)
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  vi.stubEnv('DSH_TEST_KEEP_TMP', '1')
  try {
    await cleanup()
    assert.ok(existsSync(root))
    assert.ok(stderr.mock.calls.some(([chunk]) => String(chunk).includes(root) && String(chunk).includes('DSH_TEST_KEEP_TMP=1')))
  } finally {
    vi.unstubAllEnvs()
    stderr.mockRestore()
  }
})
