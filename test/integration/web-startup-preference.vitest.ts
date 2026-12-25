/**
 * The profile-owned Web startup preference over the REAL DSH configuration
 * plane (`pi-tui-web-preferences`).
 *
 * ```text
 * /settings decision state (DirectConfigPort.webStartupPreference)
 *   -> official SettingsForms.mutate('pi-tui-web-preferences', [{ set autoStart }])
 *   -> real ConfigEditor/USER profile document write
 *   -> a NEW Host cold boot reads value.autoStart from the SAME profile
 * ```
 *
 * FIXTURE MANIFEST
 * - REAL: the Loader root Include over a disposable profile + bundle, the
 *   official ConfigEditor and SettingsForms, the production
 *   `src/app/host/web-preferences.ts` row (a thin ESM re-export shim is the only
 *   fixture module) and the production Direct config adapter.
 * - STAND-INS: none on this path. The preference row performs no work, so no
 *   Host business service is required.
 * - ABSENT: a model turn, a Remote Host, a real user DSH_HOME and the actual Web
 *   frontend toggle (this suite proves the PREFERENCE, never the live state).
 * @module @xmoon76/dsh-pi-tui/test/integration/web-startup-preference
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { parse as parseYaml } from 'yaml'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import {
  mountWebPreferencesSettingsPlane,
  WEB_PREFERENCES_ROW_ID as ROW_ID,
} from '../support/web-preferences-plane.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

interface Plane {
  readonly ctx: Context
  readonly port: RemoteConfigPort
  readonly profileDir: string
  readonly patchPath: string
  dispose(): Promise<void>
}

async function remoteConfigPortFor(ctx: Context): Promise<RemoteConfigPort> {
  const settings = (ctx as unknown as {
    settings: {
      describe(): readonly unknown[]
      mutate(ns: string, ops: readonly unknown[], revision?: number): Promise<unknown>
    }
  }).settings
  const generation = { id: 1 }
  const port = new RemoteConfigPort({
    connection: { generation: { getSnapshot: () => generation, subscribe: () => () => {} } },
    remote: {
      $on: () => () => {},
      settings: {
        describe: async () => ({ ok: true, value: { writable: true, hasDocument: true, namespaces: settings.describe() } }),
        mutate: async (ns: string, ops: readonly unknown[], revision?: number) => {
          try { return { ok: true, value: await settings.mutate(ns, ops, revision) } }
          catch (error) { return { ok: false, error } }
        },
      },
      llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
      permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
      agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }) },
    },
  } as never)
  await port.describe()
  return port
}

async function bootPlane(
  life: TestLifecycle,
  root: string,
  options: { readonly resetUserDocument?: boolean; readonly disabledRow?: boolean } = {},
): Promise<Plane> {
  const ctx = new Context()
  await ctx.plugin(Loader)
  const plane = await mountWebPreferencesSettingsPlane(ctx, root, options)
  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await ctx.fiber.dispose()
  }
  life.defer(dispose)
  return {
    ctx,
    port: await remoteConfigPortFor(ctx),
    profileDir: plane.profileDir,
    patchPath: plane.patchPath,
    dispose,
  }
}

/** The Host's own settings projection of the preference section. */
function settingsDescriptor(plane: Plane): {
  readonly ns: string
  readonly value?: Record<string, unknown>
  readonly user?: Record<string, unknown>
  readonly revision?: number
} | undefined {
  return (plane.ctx as unknown as {
    settings: {
      describe(): readonly {
        ns: string
        value?: Record<string, unknown>
        user?: Record<string, unknown>
        revision?: number
      }[]
    }
  }).settings.describe().find(entry => entry.ns === ROW_ID)
}

test('a revision-checked On write persists the USER patch and a NEW Host cold boot reads it', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('web-prefs-persist-')
  const first = await bootPlane(life, root, { resetUserDocument: true })
  const before = first.port.webStartupPreference.read()
  assert.ok(before !== undefined && before.generation !== undefined)
  assert.equal(before.autoStart, false, 'the real schema default is OFF')
  assert.equal(before.userOverridden, false)
  assert.equal(settingsDescriptor(first)?.user?.autoStart, undefined)

  assert.deepEqual(
    await first.port.webStartupPreference.setAutoStart(true, before.revision, before.generation),
    { kind: 'accepted' },
  )
  const after = first.port.webStartupPreference.read()
  assert.ok(after !== undefined, 'the committed preference must be re-readable')
  assert.equal(after.autoStart, true, 'the authoritative read carries the committed On')
  assert.equal(after.userOverridden, true, 'the USER layer now owns the value')
  const stale = await first.port.webStartupPreference.setAutoStart(false, before.revision, before.generation)
  assert.equal(stale.kind, 'conflict', 'a stale decision cannot overwrite the committed choice')
  assert.equal(first.port.webStartupPreference.read()?.autoStart, true)

  // The durable document is the profile's own USER patch, and it carries
  // exactly the one namespace/field — no second settings file.
  const document = parseYaml(readFileSync(first.patchPath, 'utf8')) as unknown
  const serialized = JSON.stringify(document)
  assert.match(serialized, new RegExp(ROW_ID, 'u'), 'the profile patch addresses the preference row')
  assert.match(serialized, /"autoStart":true|autoStart: true/u, 'the patch stores the committed On')
  assert.doesNotMatch(serialized, /tui-app/u, 'the preference never lands in the TUI settings document')

  // A NEW Host over the SAME profile reads the persisted On at boot — the fact
  // the cold-boot sequence consumes before Ready.
  await first.dispose()
  const second = await bootPlane(life, root)
  const restarted = second.port.webStartupPreference.read()
  assert.ok(restarted !== undefined)
  assert.equal(restarted.autoStart, true, 'the next Host cold boot reads On')
  assert.equal(restarted.userOverridden, true)
  assert.equal(typeof restarted.revision, 'number', 'the restarted section exposes its own decision fence')
})

test('a DISABLED preference row contributes no writable section', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const plane = await bootPlane(life, life.tempDir('web-prefs-disabled-'), { disabledRow: true })
  assert.equal(settingsDescriptor(plane), undefined, 'a disabled row must not project a settings section')
  assert.equal(plane.port.webStartupPreference.read(), undefined, 'and the adapter must not fabricate the default')
  const outcome = await plane.port.webStartupPreference.setAutoStart(true, 1, {})
  assert.deepEqual(outcome, {
    kind: 'rejected',
    reason: 'settings namespace "pi-tui-web-preferences" is not available in this deployment',
  })
})

test('the four network fields project from the real schema and setNetwork persists them for the next cold boot', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('web-prefs-network-')
  const first = await bootPlane(life, root, { resetUserDocument: true })
  const before = first.port.webStartupPreference.read()
  assert.ok(before?.network !== undefined, 'the schema defaults project a readable network block')
  assert.deepEqual(before.network, {
    bindHost: '127.0.0.1',
    port: 'auto',
    publicUrl: '',
    trustedHosts: [],
    userOverridden: { bindHost: false, port: false, publicUrl: false, trustedHosts: false },
  })
  assert.ok(before.generation !== undefined)
  const writer = first.port.webStartupPreference.setNetwork
  assert.ok(writer !== undefined, 'the Remote web preference adapter exposes setNetwork')
  const next = {
    bindHost: '::1',
    port: 3081,
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example'],
  } as const
  assert.deepEqual(
    await writer.call(first.port.webStartupPreference, next, before.revision, before.generation),
    { kind: 'accepted' },
  )
  const after = first.port.webStartupPreference.read()
  assert.deepEqual(after?.network, {
    ...next,
    trustedHosts: ['proxy.example'],
    userOverridden: { bindHost: true, port: true, publicUrl: true, trustedHosts: true },
  })
  const document = JSON.stringify(parseYaml(readFileSync(first.patchPath, 'utf8')) as unknown)
  for (const fragment of ['"bindHost":"::1"', '"port":3081', '"publicUrl":"https://proxy.example/ui/"', '"trustedHosts":["proxy.example"]']) {
    assert.ok(document.includes(fragment), `the USER profile patch stores ${fragment}`)
  }

  await first.dispose()
  const second = await bootPlane(life, root)
  const restarted = second.port.webStartupPreference.read()
  assert.deepEqual(restarted?.network, after?.network, 'a NEW Host cold boot reads the persisted network policy')
})
