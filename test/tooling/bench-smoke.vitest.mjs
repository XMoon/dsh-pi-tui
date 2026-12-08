import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { test } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('bench:smoke completes with balanced app ownership', { timeout: 120_000 }, () => {
  const result = spawnSync('pnpm', ['bench:smoke'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 110_000,
    env: { ...process.env, BENCH_SMOKE: '1' },
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  assert.equal(result.status, 0, output)
  const lifecycle = output.match(/benchmark app lifecycle\s+created=(\d+) disposed=(\d+)/)
  assert.ok(lifecycle, `missing benchmark lifecycle counters:\n${output}`)
  assert.equal(lifecycle[1], lifecycle[2], `benchmark app leak:\n${output}`)
  assert.notEqual(lifecycle[1], '0', `benchmark did not create an app:\n${output}`)
})
