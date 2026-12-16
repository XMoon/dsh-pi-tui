/** The official rc.2 Host catalog no longer offers the retired CUA bundle. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { skippedInstallationReason, startOptionalBundleHost } from '../support/optional-bundle-fixture.ts'

test('the real rc.2 Host catalog does not offer a retired Computer Use bundle', async t => {
  const reason = skippedInstallationReason([])
  if (reason) t.skip(reason)
  const host = await startOptionalBundleHost({ after: t.onTestFinished }, { bundles: [] })
  const bundles = await host.pluginManager.listBundles()
  assert.equal(bundles.some(candidate => (candidate as { name?: unknown }).name === '@deepseek-ai/dsh-cua-bundle'), false)
})
