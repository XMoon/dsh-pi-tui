/**
 * Real Host catalog platform negative for the darwin-only CUA shipped Optional
 * bundle.
 *
 * `PRODUCTION PREREQUISITES REPRODUCED`: the published `@deepseek-ai/dsh-base`
 * family and the official Host plugin manager over a real profile root.
 * `TEST STAND-INS`: the disposable profile/installation/HOME roots.
 * `DELIBERATELY ABSENT`: the user's real DSH_HOME/credentials and a native CUA
 * desktop environment.
 * @module @xmoon76/dsh-pi-tui/experimental-bundle-lifecycle.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  skippedInstallationReason,
  startOptionalBundleHost,
} from '../support/optional-bundle-fixture.ts'

const CUA_BUNDLE = '@deepseek-ai/dsh-cua-bundle'

test('the darwin-only CUA shipped Optional bundle is a REAL Host catalog platform negative', async t => {
  const reason = skippedInstallationReason([])
  if (reason) t.skip(reason)
  const host = await startOptionalBundleHost({ after: t.onTestFinished }, { bundles: [] })
  const bundles = await host.pluginManager.listBundles() as readonly {
    readonly name: string
    readonly official: boolean
    readonly availability: string
    readonly enabled: boolean
    readonly installed: boolean
    readonly listedByDefault?: boolean
    readonly installTarget?: { readonly spec: string; readonly version: string }
    readonly error?: { readonly code: string; readonly diagnostic?: string }
  }[]
  const cua = bundles.find(candidate => candidate.name === CUA_BUNDLE)
  assert.ok(cua !== undefined, 'the real Host catalog carries the CUA shipped Optional bundle')
  assert.equal(cua.official, true)
  // rc.2 moved CUA from the on-demand catalog to the shipped Optional roster:
  // it is installation-owned and has no install target.
  assert.equal(cua.availability, 'installation')
  assert.equal(cua.enabled, false)
  assert.equal(cua.installTarget, undefined)
  if (process.platform === 'darwin') {
    // On its supported Host the platform refusal is absent; the native
    // Accessibility/Consent/desktop operations remain EXTERNAL_NOT_QUALIFIED.
    assert.equal(cua.error, undefined)
    assert.equal(cua.listedByDefault, undefined)
  } else {
    assert.equal(cua.error?.code, 'unsupported-platform')
    assert.equal(cua.listedByDefault, false, 'the Host hides a platform-refused entry from the default listing')
  }
  // This Host never selects the bundle: the case is a catalog/platform negative,
  // not a native CUA qualification.
  assert.equal(host.activeBundles.includes(CUA_BUNDLE), false)
})
