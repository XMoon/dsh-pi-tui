/**
 * Native Client DSH compatibility: the evaluator and exemptions are loaded only
 * from the validated dshAnchor, and real read failures are never hidden as an
 * empty exemption map.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/native-client-compatibility
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { attachNativeClient } from '../../src/app/remote-process/native-client.ts'

const DSH_VERSION = '0.2.2-rc.5'

function anchorFixture(t: TestContext): { readonly root: string; readonly anchor: string } {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('native-client-compat-')
  const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(dshDir, { recursive: true })
  const anchor = join(dshDir, 'package.json')
  writeFileSync(anchor, `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION })}\n`)
  return { root, anchor }
}

function writeModule(directory: string, name: string, source: string): void {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version: DSH_VERSION, type: 'module', main: 'index.js' }))
  writeFileSync(join(directory, 'index.js'), source)
}

test('an unresolvable anchor compatibility evaluator fails closed with its cause instead of borrowing the Client dependency graph', async t => {
  const { root, anchor } = anchorFixture(t)
  const blocked = join(root, 'node_modules', '@deepseek-ai', 'dsh-app-boot')
  mkdirSync(blocked, { recursive: true })
  writeFileSync(join(blocked, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-app-boot',
    version: DSH_VERSION,
    exports: {},
  }))
  await assert.rejects(
    attachNativeClient({ dshAnchor: anchor, profile: 'pi-tui' }),
    (error: unknown) => {
      assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_UNSUPPORTED_DSH')
      assert.equal((error as { readonly cause?: { readonly code?: unknown } }).cause?.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED')
      return true
    },
  )
})

test('a non-ENOENT exemption read failure is reported instead of becoming an empty exemption map', async t => {
  const { root, anchor } = anchorFixture(t)
  const modules = join(root, 'node_modules', '@deepseek-ai')
  writeModule(join(modules, 'dsh-app-boot'), '@deepseek-ai/dsh-app-boot', [
    'export function evaluatePluginCompatibility() { return { exempted: true } }',
    "export function readProfileVersionExemptions() { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) }",
    'export function resolveProfileDir(name, home) { return `${home}/profiles/${name}` }',
    '',
  ].join('\n'))
  writeModule(join(modules, 'dsh-home-paths'), '@deepseek-ai/dsh-home-paths', [
    `export function resolveDshHome() { return ${JSON.stringify(join(root, 'dsh-home'))} }`,
    '',
  ].join('\n'))
  await assert.rejects(
    attachNativeClient({ dshAnchor: anchor, profile: 'pi-tui' }),
    (error: unknown) => {
      assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_UNSUPPORTED_DSH')
      assert.equal((error as { readonly cause?: { readonly code?: unknown } }).cause?.code, 'EACCES')
      return true
    },
  )
})
