import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'vitest'
import { loadOfficialClientModulesOnce } from '../../../src/app/remote/client-runtime.ts'
import { loadInstalledCompanionJobModules } from '../../../src/app/remote/companion-client-runtime.ts'

const anchor = realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller/package.json'))

test('full official Client capture first and later companion Job modules reuse the same browser bundle across distinct anchors', async () => {
  const full = await loadOfficialClientModulesOnce()
  assert.ok(full.jobs !== undefined)
  assert.equal(typeof full.jobs.apply, 'function')
  const companion = await loadInstalledCompanionJobModules(anchor)
  assert.ok(Object.is(companion.client, full.jobs), 'companion reuses the already-captured full Client Jobs bundle')
  assert.ok(Array.isArray(companion.remote.descriptors))
})
