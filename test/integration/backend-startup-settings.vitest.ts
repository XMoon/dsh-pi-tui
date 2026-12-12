import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'
import { mountBackendStartupPlane } from '../support/backend-startup-plane.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

test('onboarding commits both volatile startup fields through official SettingsForms without reapplying the startup row', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(async () => { await ctx.fiber.dispose() })
  const previous = process.env.DSH_PI_TUI_BACKEND
  delete process.env.DSH_PI_TUI_BACKEND
  life.defer(() => {
    if (previous === undefined) delete process.env.DSH_PI_TUI_BACKEND
    else process.env.DSH_PI_TUI_BACKEND = previous
  })
  await ctx.plugin(Loader)
  const plane = await mountBackendStartupPlane(ctx, life.tempDir('backend-startup-'), 'direct')
  const startup = ctx.get(TUI_STARTUP_SERVICE)
  assert.ok(startup?.markSurfaceMounted)
  const application = startup.markSurfaceMounted
  const descriptor = () => ctx.settings.describe().find(entry => entry.ns === 'tui-startup')
  const before = descriptor()
  assert.ok(before)
  assert.deepEqual(before.value, { backend: 'direct', onboarding: 'pending' })
  const preference = new DirectConfigPort(ctx, undefined, () => undefined).backendStartupPreference
  const decision = preference.read()
  assert.ok(decision?.generation)
  assert.equal(decision.userOverridden, false)
  assert.equal((await preference.confirmOnboarding({ kind: 'backend', backend: 'daemon' }, decision.revision, decision.generation)).kind, 'accepted')
  await ctx.loader.await()
  const saved = await preference.readFresh()
  assert.equal(saved?.backend, 'daemon')
  assert.equal(saved?.onboarding, 'backend-confirmed')
  assert.equal(saved?.generation, decision.generation)
  const after = descriptor()
  assert.deepEqual(after?.value, { backend: 'daemon', onboarding: 'backend-confirmed' })
  assert.deepEqual(after?.base, before.base)
  assert.deepEqual(after?.user, { backend: 'daemon', onboarding: 'backend-confirmed' })
  const patches = loadProfileDirectory('dsh', plane.profileDir, plane.anchor).patches
  assert.deepEqual(patches.map(({ id, config }) => ({ id, config })), [
    { id: 'tui-startup', config: { backend: 'daemon', onboarding: 'backend-confirmed' } },
  ])
  assert.equal(ctx.get(TUI_STARTUP_SERVICE)?.markSurfaceMounted, application,
    'the actual startup application closure survives the volatile commit')
})
