import assert from 'node:assert/strict'
import { test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { parseReleaseTag } from '../../scripts/release-context.mjs'

test('parses v tags to latest regardless of SemVer maturity', () => {
  for (const [tag, version, isPrerelease] of [
    ['v1.2.3', '1.2.3', false],
    ['v1.2.3-rc.1', '1.2.3-rc.1', true],
  ]) {
    assert.deepEqual(parseReleaseTag(tag), {
      channel: 'latest',
      version,
      npmTag: 'latest',
      isPrerelease,
    })
  }
})

test('parses next-v tags to next regardless of SemVer maturity', () => {
  for (const [tag, version, isPrerelease] of [
    ['next-v1.2.3', '1.2.3', false],
    ['next-v1.2.3-rc.1', '1.2.3-rc.1', true],
  ]) {
    assert.deepEqual(parseReleaseTag(tag), {
      channel: 'next',
      version,
      npmTag: 'next',
      isPrerelease,
    })
  }
})

test('rejects malformed tags', () => {
  for (const tag of ['1.2.3', 'next-v', 'vinvalid', 'v01.2.3', 'next-v1.2.3-alpha.01']) {
    assert.throws(() => parseReleaseTag(tag), /release tag|SemVer/)
  }
})

test('keeps build-metadata leading zeroes legal (SemVer 2.0.0)', () => {
  assert.deepEqual(parseReleaseTag('v1.2.3+build.01'), {
    channel: 'latest',
    version: '1.2.3+build.01',
    npmTag: 'latest',
    isPrerelease: false,
  })
})

test('CLI writes channel outputs to stdout and GitHub output', (t) => {
  const output = join(testLifecycle({ after: t.onTestFinished }).tempDir('release-context-'), 'github-output')
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'release-context.mjs')
  const parse = text => Object.fromEntries(text.trim().split('\n').map(line => line.split('=')))
  const result = spawnSync(process.execPath, [script, 'next-v1.2.3'], {
    encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output }, timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stderr)
  const expected = { channel: 'next', version: '1.2.3', npm_tag: 'next', is_prerelease: 'false' }
  assert.deepEqual(parse(result.stdout), expected)
  assert.deepEqual(parse(readFileSync(output, 'utf8')), expected)
})
