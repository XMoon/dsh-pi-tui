/**
 * Windows Host shell capability: the official pwsh-local module resolves from
 * the trusted DSH anchor without textual dependency/peer declarations or a
 * handwritten installation-closure rule.
 *
 * @module @xmoon76/dsh-pi-tui/test/runtime/host-shell-capability
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { hostShellLocalForAttempt } from '../../src/runtime/host-shell-capability.ts'

function fixture(t: TestContext, options: { sandboxName?: string; localName?: string } = {}): {
  readonly anchor: string
  readonly preamble: string
  readonly overrides: Record<string, string>
} {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('host-shell-capability-')
  const modules = join(root, 'node_modules', '@deepseek-ai')
  const write = (directory: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void => {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest))
    for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content)
  }
  const dshDir = join(modules, 'dsh')
  const sandboxDir = join(modules, 'dsh-pwsh-sandbox')
  const localDir = join(modules, 'dsh-pwsh-local')
  write(dshDir, { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' })
  write(sandboxDir, { name: options.sandboxName ?? '@deepseek-ai/dsh-pwsh-sandbox', version: '0.2.2-rc.5' })
  const preamble = '/*fixture-preamble*/ '
  const overrides = { FIXTURE_PAGER: 'cat' }
  write(localDir, {
    name: options.localName ?? '@deepseek-ai/dsh-pwsh-local',
    version: '0.2.2-rc.5',
    type: 'module',
    main: 'custom-entry.mjs',
  }, {
    'custom-entry.mjs': [
      `export const ENCODING_PREAMBLE = ${JSON.stringify(preamble)}`,
      `export const ENV_OVERRIDES = ${JSON.stringify(overrides)}`,
      '',
    ].join('\n'),
  })
  return { anchor: join(dshDir, 'package.json'), preamble, overrides }
}

test('pwsh-local resolves from the trusted anchor without dependency or peer declarations', async t => {
  const value = fixture(t)
  const capability = await hostShellLocalForAttempt({
    platform: 'win32',
    shell: { pwshPath: 'C:\\fixture\\pwsh.exe' },
    anchor: value.anchor,
  })
  assert.deepEqual(capability, {
    dialect: 'pwsh',
    executable: 'C:\\fixture\\pwsh.exe',
    encodingPreamble: value.preamble,
    envOverrides: value.overrides,
  })
})

test('pwsh-local still rejects a resolved package with another package identity', async t => {
  const value = fixture(t, { sandboxName: '@example/not-pwsh-sandbox' })
  await assert.rejects(
    hostShellLocalForAttempt({
      platform: 'win32',
      shell: { pwshPath: 'C:\\fixture\\pwsh.exe' },
      anchor: value.anchor,
    }),
    /not @deepseek-ai\/dsh-pwsh-sandbox/u,
  )
})
