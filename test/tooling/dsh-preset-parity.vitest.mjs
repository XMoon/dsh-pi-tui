import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')

test('the generated preset mirror is byte-identical to the official exported assets', () => {
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'generate-dsh-presets.mjs'), '--check'], {
    cwd: ROOT, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /byte parity with @deepseek-ai\/dsh-web-app verified/u)
})
