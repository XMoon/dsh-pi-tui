/**
 * The documentation gate prevents unindexed owners, broken local targets, and
 * runaway bloat in internal architecture/TSP docs.
 * It does not claim to validate GitHub anchor slugs or product semantics.
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { INTERNAL_DOC_MAX_BYTES, checkDocsTree } from '../../scripts/docs-gate.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

function fixture(t) {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('docs-gate-')
  mkdirSync(join(root, 'docs/guides'), { recursive: true })
  const tick = String.fromCharCode(96)
  writeFileSync(join(root, 'docs/README.md'),
    '# Documentation\n\n| Path | Audience | Owner |\n|---|---|---|\n'
    + '| ' + tick + 'README.md' + tick + ' | everyone | map |\n'
    + '| ' + tick + 'guides/user.md' + tick + ' | users | guide |\n')
  writeFileSync(join(root, 'docs/guides/user.md'),
    '# User guide\n\nSee [index](../README.md).\n')
  return root
}

test('accepts one indexed owner for every document and valid relative links', (t) => {
  const root = fixture(t)
  assert.deepEqual(checkDocsTree(root), [])
})

test('finds missing index entries, duplicate owners and broken links', (t) => {
  const root = fixture(t)
  const tick = String.fromCharCode(96)
  writeFileSync(join(root, 'docs/README.md'),
    '| ' + tick + 'README.md' + tick + ' | everyone | map |\n'
    + '| ' + tick + 'README.md' + tick + ' | everyone | duplicate |\n')
  writeFileSync(join(root, 'docs/guides/user.md'),
    '# User guide\n\n[missing](./unknown.md)\n')
  const failures = checkDocsTree(root).join('\n')
  assert.match(failures, /duplicate document index row: README\.md/u)
  assert.match(failures, /missing document index row: guides\/user\.md/u)
  assert.match(failures, /missing local link: \.\/unknown\.md/u)
})

test('ignores inline-code link examples but checks adjacent real links', (t) => {
  const root = fixture(t)
  const tick = String.fromCharCode(96)
  writeFileSync(join(root, 'docs/guides/user.md'),
    '# User guide\n\nExample: ' + tick + '[demo](./not-installed.md)' + tick
    + ' is syntax; see [index](../README.md).\n'
    + 'Double: ' + tick.repeat(2) + '[demo](./also-not-installed.md)'
    + tick.repeat(2) + ' and [missing](./really-missing.md).\n')
  assert.deepEqual(checkDocsTree(root), [
    'docs/guides/user.md:4: missing local link: ./really-missing.md',
  ])
})

test('ignores Markdown examples in fenced blocks and external links', (t) => {
  const root = fixture(t)
  writeFileSync(join(root, 'docs/guides/user.md'),
    '# User guide\n\n[remote](https://example.invalid/missing.md)\n'
    + '\n~~~markdown\n[example](./not-installed.md)\n~~~\n'
    + '\n[local](../README.md)\n')
  assert.deepEqual(checkDocsTree(root), [])
})

test('enforces the 30 KiB circuit-breaker on architecture/ and tsp/ docs only', (t) => {
  const root = fixture(t)
  mkdirSync(join(root, 'docs/architecture'), { recursive: true })
  mkdirSync(join(root, 'docs/tsp'), { recursive: true })
  mkdirSync(join(root, 'docs/user'), { recursive: true })
  const tick = String.fromCharCode(96)
  writeFileSync(join(root, 'docs/README.md'),
    '# Documentation\n\n| Path | Audience | Owner |\n|---|---|---|\n'
    + '| ' + tick + 'README.md' + tick + ' | everyone | map |\n'
    + '| ' + tick + 'guides/user.md' + tick + ' | devs | guide |\n'
    + '| ' + tick + 'user/manual.md' + tick + ' | users | manual |\n'
    + '| ' + tick + 'architecture/ok.md' + tick + ' | devs | ok |\n'
    + '| ' + tick + 'architecture/bloated.md' + tick + ' | devs | bloated |\n'
    + '| ' + tick + 'tsp/bloated.md' + tick + ' | devs | bloated |\n')
  const overLimit = 'a'.repeat(INTERNAL_DOC_MAX_BYTES + 1)
  writeFileSync(join(root, 'docs/user/manual.md'), overLimit)
  writeFileSync(join(root, 'docs/architecture/ok.md'), 'a'.repeat(INTERNAL_DOC_MAX_BYTES))
  writeFileSync(join(root, 'docs/architecture/bloated.md'), overLimit)
  writeFileSync(join(root, 'docs/tsp/bloated.md'), overLimit)

  const failures = checkDocsTree(root)
  assert.equal(failures.length, 2)
  assert.match(failures[0], /^docs\/architecture\/bloated\.md: exceeds 30720 byte circuit-breaker/u)
  assert.match(failures[1], /^docs\/tsp\/bloated\.md: exceeds 30720 byte circuit-breaker/u)
})
