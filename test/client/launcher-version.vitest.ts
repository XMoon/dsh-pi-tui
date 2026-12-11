/**
 * Client-local launcher version reads: the installed DSH runtime identity is
 * the Direct CLI manifest (argv walk) or, for a real Split surface Client, the
 * official Profile launcher's install anchor — never the local-client argv or
 * this bundle's own manifest. `bundleVersion` stays the TUI's own patch level.
 * @module @xmoon76/dsh-pi-tui/launcher-version.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundleVersion, dshVersion } from '../../src/client/launcher/version.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

/** The repository's own shipped version (the source-mode expectation). */
function repositoryVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  return manifest.version
}

/** Write a `@deepseek-ai/dsh` manifest and return its package.json path. */
function writeDshManifest(root: string, path: string, version: string): string {
  const manifestPath = join(root, path)
  mkdirSync(join(manifestPath, '..'), { recursive: true })
  writeFileSync(manifestPath, JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  return manifestPath
}

/** Write a fake `dsh` bin under `root/node_modules/@deepseek-ai/dsh/bin`. */
function writeDshBin(root: string): string {
  const dshRoot = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(join(dshRoot, 'bin'), { recursive: true })
  writeFileSync(join(dshRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.7-direct-a' }))
  const bin = join(dshRoot, 'bin', 'dsh')
  writeFileSync(bin, '#!/usr/bin/env node\n')
  return bin
}

interface EnvSnapshot {
  readonly mode: string | undefined
  readonly anchor: string | undefined
}

/** Set the Split env facts and restore them with the test lifecycle. */
function setSplitEnvironment(life: TestLifecycle, mode: string | undefined, anchor: string | undefined): void {
  const previous: EnvSnapshot = {
    mode: process.env.SPLIT_PROCESS_CLIENT_MODE,
    anchor: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  life.defer(() => {
    if (previous.mode === undefined) delete process.env.SPLIT_PROCESS_CLIENT_MODE
    else process.env.SPLIT_PROCESS_CLIENT_MODE = previous.mode
    if (previous.anchor === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previous.anchor
  })
  if (mode === undefined) delete process.env.SPLIT_PROCESS_CLIENT_MODE
  else process.env.SPLIT_PROCESS_CLIENT_MODE = mode
  if (anchor === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
  else process.env.SPLIT_PROCESS_DSH_ANCHOR = anchor
}

/** Point `process.argv[1]` at one fake entry and restore it afterwards. */
function setInvokedEntry(life: TestLifecycle, entry: string): void {
  const previousArgv = process.argv[1]
  process.argv[1] = entry
  life.defer(() => { process.argv[1] = previousArgv })
}

test('Direct version follows the invoked DSH manifest, independently of a residual Split anchor and bundle version', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-pi-tui-launcher-version-direct-')
  setInvokedEntry(life, writeDshBin(root))
  const anchor = writeDshManifest(root, join('competing', 'package.json'), '9.9.9-residual')
  setSplitEnvironment(life, undefined, anchor)

  assert.equal(dshVersion(), '0.4.7-direct-a', 'the Direct launcher owns the runtime version')
  assert.equal(bundleVersion(), repositoryVersion(), 'the bundle has its own independent source identity')
  process.env.SPLIT_PROCESS_CLIENT_MODE = 'qualification'
  assert.equal(dshVersion(), '0.4.7-direct-a', 'only exact surface mode selects the anchor')
})

test('Split surface uses only a valid install anchor, refuses unavailable or invalid manifests, and recovers on a valid read', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-pi-tui-launcher-version-anchor-')
  const valid = writeDshManifest(root, join('valid', 'package.json'), '0.2.2-anchor-b')
  // A readable competing Direct installation proves that falling back to argv
  // would invent a value, not merely encounter another missing manifest.
  setInvokedEntry(life, writeDshBin(root))
  setSplitEnvironment(life, 'surface', valid)
  assert.equal(dshVersion(), '0.2.2-anchor-b')
  assert.equal(bundleVersion(), repositoryVersion())

  const cases: readonly { readonly name: string; readonly anchor: string | undefined }[] = [
    { name: 'missing anchor', anchor: undefined },
    { name: 'empty anchor', anchor: '' },
    { name: 'unreadable path', anchor: join(root, 'missing', 'package.json') },
    { name: 'malformed JSON', anchor: join(root, 'malformed.json') },
    { name: 'non-object JSON', anchor: join(root, 'array.json') },
    { name: 'wrong package name', anchor: join(root, 'wrong-name.json') },
    { name: 'empty version', anchor: join(root, 'empty-version.json') },
    { name: 'non-string version', anchor: join(root, 'number-version.json') },
  ]
  writeFileSync(join(root, 'malformed.json'), '{not json')
  writeFileSync(join(root, 'array.json'), '[]')
  writeFileSync(join(root, 'wrong-name.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.2.2-anchor-b' }))
  writeFileSync(join(root, 'empty-version.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '' }))
  writeFileSync(join(root, 'number-version.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: 42 }))
  for (const { name, anchor } of cases) {
    if (anchor === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = anchor
    assert.equal(dshVersion(), undefined, `${name}: no fallback to the readable competing argv installation`)
  }
  process.env.SPLIT_PROCESS_DSH_ANCHOR = valid
  assert.equal(dshVersion(), '0.2.2-anchor-b', 'a subsequent valid observation recovers')
})
