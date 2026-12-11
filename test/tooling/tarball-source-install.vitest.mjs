import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'

import { COMPAT_MATRIX } from '../../scripts/lib/dsh-compat.mjs'
import { isInside } from '../../scripts/tarball-smoke.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SMOKE = join(ROOT, 'scripts', 'tarball-smoke.mjs')
const VERSION = '0.1.2-alpha.1'
const SHA = 'a'.repeat(40)
const DSH_CLI = '@deepseek-ai/dsh'

function tarPackage(directory, fileName, metadata) {
  const staging = join(directory, `stage-${fileName.replace(/[^a-z0-9]/giu, '-')}`)
  const packageDir = join(staging, 'package')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(metadata)}\n`)
  const tarball = join(directory, fileName)
  const result = spawnSync('tar', ['-czf', tarball, '-C', staging, 'package'], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  assert.equal(result.status, 0, result.stderr)
  rmSync(staging, { recursive: true, force: true })
  return tarball
}

test('source CLI selection refuses skipped installs and malformed distributions', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('tarball-source-input-')
  const valid = join(root, 'valid')
  const invalid = join(root, 'invalid')
  const cwd = join(root, 'clean-cwd')
  for (const dir of [valid, invalid, cwd]) mkdirSync(dir)
  const candidate = tarPackage(root, 'candidate.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.0.0-test',
    private: false,
    engines: { dsh: `>=${COMPAT_MATRIX.matrix.at(-1).dshFrom}` },
  })
  tarPackage(valid, 'cli.tgz', { name: DSH_CLI, version: VERSION })
  writeFileSync(join(valid, 'dsh-source-distribution.json'), JSON.stringify({
    schemaVersion: 1,
    mode: 'source-pack',
    repository: 'deepseek-ai/deepseek-harness',
    sourceRef: SHA,
    sourceSha: SHA,
    version: VERSION,
    dirty: false,
    reproducible: true,
    packages: { [DSH_CLI]: 'cli.tgz' },
  }))
  writeFileSync(join(invalid, 'dsh-source-distribution.json'), JSON.stringify({ schemaVersion: 2 }))
  const skipped = /TARBALL_SMOKE_SKIP_INSTALL=1 cannot be combined with a DSH source distribution; source mode requires a fresh install/u
  for (const { args, distribution, expected } of [
    { args: ['--dsh-distribution', valid], distribution: invalid, expected: skipped },
    { args: [], distribution: valid, expected: skipped },
    { args: [], distribution: invalid, expected: /DSH distribution schemaVersion must be 1/u },
  ]) {
    const result = spawnSync(process.execPath, [SMOKE, candidate, ...args], {
      cwd,
      env: { ...process.env, DSH_SOURCE_DISTRIBUTION: distribution, TARBALL_SMOKE_SKIP_INSTALL: '1', TARBALL_SMOKE_KEEP: '0' },
      encoding: 'utf8', timeout: 30_000,
    })
    const output = `${result.stdout}\n${result.stderr}`
    assert.equal(result.error, undefined)
    assert.equal(result.status, 1, output)
    assert.match(output, expected)
  }
})

test('checkout containment keeps a ..-prefixed child path inside', () => {
  const parent = join(tmpdir(), 'tarball-smoke-containment')
  assert.equal(isInside(parent, parent), true)
  // The regression this guards: `relative(parent, parent/..cache)` is
  // `..cache`, which a `startsWith('..')` test would misclassify as outside.
  assert.equal(isInside(join(parent, '..cache'), parent), true,
    'a child whose NAME starts with two dots is still inside the checkout')
  assert.equal(isInside(join(parent, '..cache', 'probe'), parent), true)
  assert.equal(isInside(join(parent, '..', 'outside'), parent), false)
  assert.equal(isInside(parent, join(parent, '..cache')), false)
  if (process.platform === 'win32') {
    assert.equal(isInside('D:\\repo', 'C:\\repo'), false, 'a different drive is outside')
  }
})
