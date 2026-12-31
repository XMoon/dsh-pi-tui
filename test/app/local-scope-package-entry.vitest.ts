/**
 * Installed package entry resolution: canonical shared-store roots are
 * admitted while a final entry symlink that leaves its package is refused.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-scope-package-entry
 */

import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  installedPackageFromEntry,
  installedPackageRootFromEntry,
  LocalScopeError,
} from '../../src/app/remote-process/local-scope.ts'

function packageAt(root: string): string {
  const packageRoot = join(root, 'package')
  mkdirSync(join(packageRoot, 'dist'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
    name: '@xmoon76/dsh-pi-tui',
    version: '0.5.7',
  }))
  writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'process.exit(0)\n')
  return packageRoot
}

function tempRoot(t: TestContext, prefix: string): string {
  return testLifecycle({ after: t.onTestFinished }).tempDir(prefix)
}

test('a shared-store package symlink resolves to its canonical package root', t => {
  const root = tempRoot(t, 'package-entry-store-')
  const storePackage = packageAt(join(root, 'store'))
  const profile = join(root, 'profile')
  const modules = join(profile, 'node_modules', '@xmoon76')
  mkdirSync(modules, { recursive: true })
  symlinkSync(storePackage, join(modules, 'dsh-pi-tui'))
  const invokedEntry = join(modules, 'dsh-pi-tui', 'dist', 'local-host.mjs')
  const resolved = installedPackageFromEntry(pathToFileURL(invokedEntry).href)
  assert.equal(resolved.packageRoot, join(root, 'store', 'package'))
  assert.equal(resolved.manifest.version, '0.5.7')
  assert.equal(installedPackageRootFromEntry(pathToFileURL(invokedEntry).href), join(root, 'store', 'package'))
})

test('a final entry symlink that escapes its package directory is refused', t => {
  const root = tempRoot(t, 'package-entry-escape-')
  const packageRoot = packageAt(join(root, 'own'))
  const other = packageAt(join(root, 'other'))
  const entry = join(packageRoot, 'dist', 'local-host.mjs')
  unlinkSync(entry)
  symlinkSync(join(other, 'dist', 'local-host.mjs'), entry)
  assert.throws(
    () => installedPackageRootFromEntry(pathToFileURL(entry).href),
    error => error instanceof LocalScopeError && error.code === 'SCOPE_DIRECTORY_UNSAFE',
  )
})
