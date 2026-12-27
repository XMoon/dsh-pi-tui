/**
 * Auxiliary models over the REAL in-process Host/Client wire.
 *
 * REAL: the `createRemoteApplicationHostFixture` Host, the real
 * `@deepseek-ai/dsh-auxiliary-model` service and its `/slot` row (resolved from
 * the official settings-controller dependency closure), the real
 * `ModelController.catalog()` (`models` Remote), the real SettingsForms /
 * ConfigEditor profile plane, the real `RemoteModelCatalog` and
 * `RemoteConfigPort` assembled by `createRemoteBackendRuntime`.
 * ABSENT: a physical terminal and a real user DSH_HOME.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { loadProfileDirectory, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteBackendRuntime } from '../../src/app/remote/runtime.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import { createRemoteApplicationHostFixture, testPromptSerializer, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import type { SectionRead } from '../../src/runtime/config-port.ts'

const require = createRequire(import.meta.url)
const settingsControllerRequire = createRequire(require.resolve('@deepseek-ai/dsh-api-settings-controller/package.json'))
const AUXILIARY_MODEL_ENTRY = settingsControllerRequire.resolve('@deepseek-ai/dsh-auxiliary-model')
const AUXILIARY_SLOT_ENTRY = settingsControllerRequire.resolve('@deepseek-ai/dsh-auxiliary-model/slot')

interface AuxiliarySlotHandle {
  resolve(primary?: { provider: string; model: string }): Promise<{
    readonly route: { provider: string; model: string }
    readonly requestedEffort?: string
  }>
}

interface AuxiliaryModelModule {
  readonly AuxiliaryModel: {
    bindSlot(
      ctx: Context,
      task: {
        id: string
        label: unknown
        defaultModel: 'primary' | 'auxiliary'
        defaultEffort: 'lowest' | 'inherit'
        notice?: 'history' | 'fullAccess' | 'sessionLog'
      },
      page?: 'bundle' | 'builtin',
    ): AuxiliarySlotHandle
  }
}

class WireLlmAdapter extends LlmAdapter {
  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: provider === 'alpha' ? 'Alpha Provider' : 'Beta Provider' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider === 'alpha') {
      return [
        { provider, id: 'alpha-fast', name: 'Alpha Fast' },
        { provider, id: 'alpha-max', name: 'Alpha Max' },
      ]
    }
    return [{ provider, id: 'beta-fast', name: 'Beta Fast' }]
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (model === 'alpha-max') {
      return {
        provider,
        id: model,
        name: 'Alpha Max',
        reasoning: {
          efforts: [
            { id: 'low' as never, name: 'Low' },
            { id: 'high' as never, name: 'High' },
          ],
          defaultEffort: 'low' as never,
        },
      }
    }
    return { provider, id: model, name: model }
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
  }
}

/** Mount the disposable official Settings plane whose Loader rows ARE the real
 *  auxiliary-model service and its `/slot` task preference row. */
async function mountAuxiliaryModelsPlane(ctx: Context, root: string): Promise<void> {
  const profileDir = join(root, 'profile')
  const bundleDir = join(root, 'bundle')
  const anchor = require.resolve('@deepseek-ai/dsh-api-settings-controller/package.json')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'auxiliary-models-wire-profile',
    private: true,
    dsh: { profile: { bundles: ['auxiliary-models-wire-bundle'], patch: 'cordis.patch.yml' } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: 'auxiliary-models-wire-bundle',
    version: '0.0.0',
    private: true,
    dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: auxiliary-model',
    "      name: '@deepseek-ai/dsh-auxiliary-model'",
    '      config:',
    '        candidates:',
    '          - provider: alpha',
    '            model: alpha-fast',
    '          - provider: beta',
    '            model: beta-fast',
    '    - id: auxiliary-model-session-title',
    "      name: '@deepseek-ai/dsh-auxiliary-model/slot'",
    '      config: {}',
    '',
  ].join('\n'))
  symlinkSync(bundleDir, join(profileDir, 'node_modules', 'auxiliary-models-wire-bundle'), 'dir')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchPath, '[]\n')
  ctx.provide('profileContext', {
    name: 'auxiliary-models-wire-profile',
    dir: profileDir,
    patchPath,
    installAnchor: anchor,
    cwd: root,
    home: root,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  } as never)
  await ctx.plugin(ConfigEditor)
  await ctx.plugin(SettingsForms)
  const profile = loadProfileDirectory('dsh', profileDir, anchor)
  await mountRootInclude(
    ctx,
    patchPath,
    [...profile.layers.flatMap(layer => layer.patches), ...profile.patches],
    pathToFileURL(anchor).href,
    'dsh',
  )
  await ctx.loader.await()
}

function ready<T extends object>(read: SectionRead<T>) {
  assert.equal(read.kind, 'ready', `the section must be readable: ${read.kind === 'ready' ? '' : read.reason}`)
  if (read.kind !== 'ready') throw new Error('unreachable')
  return read
}

test('the real auxiliary-model rows flow through the Remote wire, ModelController catalog and slot.resolve()', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'auxiliary-models-wire')
  host.ctx.llm.registerAdapter(['alpha', 'beta'], new WireLlmAdapter())
  await mountAuxiliaryModelsPlane(host.ctx, join(host.workRoot, 'auxiliary-models-plane'))

  const auxiliary = await import(pathToFileURL(AUXILIARY_MODEL_ENTRY).href) as AuxiliaryModelModule
  const slot = auxiliary.AuxiliaryModel.bindSlot(host.ctx, {
    id: 'session-title',
    label: { en: 'Session titles' },
    defaultModel: 'auxiliary',
    defaultEffort: 'lowest',
    notice: 'sessionLog',
  }, 'builtin')
  await host.ctx.fiber.await()
  await slot.resolve({ provider: 'alpha', model: 'alpha-fast' })

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  const assembled = await createRemoteBackendRuntime({
    runtime: client,
    promptSerializer: testPromptSerializer,
    fetch: hostRuntime.carrier.fetch,
  })
  t.onTestFinished(async () => {
    assembled.dispose()
    await client.dispose()
    await hostRuntime.dispose()
    await host.dispose()
  })

  const config = assembled.backend.config
  assert.ok(config instanceof RemoteConfigPort)
  assert.equal(config.configReadiness(), 'ready')
  const auxiliaryModels = config.auxiliaryModels
  assert.ok(auxiliaryModels !== undefined, 'the Remote config port exposes the auxiliaryModels sub-domain')

  // 1) The real ModelController.catalog() carries auxiliarySlots and the
  //    Automatic preview through the production RemoteModelCatalog.
  const directory = await assembled.backend.catalog.models.loadDirectory()
  const slots = directory.auxiliarySlots ?? []
  assert.equal(slots.some(item => item.id === 'session-title' && item.settingsNs === 'auxiliary-model-session-title'
    && item.defaultModel === 'auxiliary' && item.defaultEffort === 'lowest' && item.notice === 'sessionLog'), true)
  assert.deepEqual(directory.auxiliaryAutomatic, { provider: 'alpha', model: 'alpha-fast' })

  // 2) Shared default: set-model writes the real USER patch and slot.resolve()
  //    truly follows; set-effort is independent; a later set-model clears it.
  const shared = ready(auxiliaryModels.readDefault())
  assert.deepEqual(shared.effective, { model: 'automatic' })
  assert.deepEqual(await auxiliaryModels.mutateDefault(
    { kind: 'set-model', model: { provider: 'alpha', model: 'alpha-max' } }, shared.revision, shared.generation,
  ), { kind: 'accepted' })
  const afterModel = ready(auxiliaryModels.readDefault())
  assert.deepEqual(afterModel.effective.model, { provider: 'alpha', model: 'alpha-max' })
  assert.equal((await slot.resolve()).route.model, 'alpha-max')

  assert.deepEqual(await auxiliaryModels.mutateDefault(
    { kind: 'set-effort', reasoningEffort: 'high' }, afterModel.revision, afterModel.generation,
  ), { kind: 'accepted' })
  const afterEffort = ready(auxiliaryModels.readDefault())
  assert.equal(afterEffort.effective.reasoningEffort, 'high')
  assert.equal((await slot.resolve()).route.model, 'alpha-max')

  assert.deepEqual(await auxiliaryModels.mutateDefault(
    { kind: 'set-model', model: { provider: 'alpha', model: 'alpha-fast' } }, afterEffort.revision, afterEffort.generation,
  ), { kind: 'accepted' })
  const afterSwitch = ready(auxiliaryModels.readDefault())
  assert.equal(afterSwitch.effective.reasoningEffort, undefined, 'a model switch really unsets the old reasoning effort')
  assert.equal(afterSwitch.inherited.reasoningEffort, undefined)
  assert.equal(afterSwitch.effective.reasoningEffort, undefined)

  // 3) Task override: independent 'primary' / exact route / explicit effort.
  const task = ready(auxiliaryModels.readTask('auxiliary-model-session-title'))
  assert.deepEqual(task.effective, {})
  assert.deepEqual(await auxiliaryModels.mutateTask('auxiliary-model-session-title', { kind: 'set-model', model: 'primary' }, task.revision, task.generation), { kind: 'accepted' })
  assert.deepEqual((await slot.resolve({ provider: 'alpha', model: 'alpha-fast' })).route, { provider: 'alpha', model: 'alpha-fast' })
  const afterPrimary = ready(auxiliaryModels.readTask('auxiliary-model-session-title'))
  assert.equal(afterPrimary.effective.model, 'primary')
  assert.deepEqual(await auxiliaryModels.mutateTask('auxiliary-model-session-title', { kind: 'set-model', model: { provider: 'beta', model: 'beta-fast' } }, afterPrimary.revision, afterPrimary.generation), { kind: 'accepted' })
  assert.deepEqual((await slot.resolve({ provider: 'alpha', model: 'alpha-fast' })).route, { provider: 'beta', model: 'beta-fast' })
  const afterRoute = ready(auxiliaryModels.readTask('auxiliary-model-session-title'))
  assert.deepEqual(await auxiliaryModels.mutateTask('auxiliary-model-session-title', { kind: 'set-effort', reasoningEffort: 'low' }, afterRoute.revision, afterRoute.generation), { kind: 'accepted' })
  assert.equal((await slot.resolve({ provider: 'alpha', model: 'alpha-fast' })).requestedEffort, 'low')

  // 4) An external Host edit advances the revision: the old intent is a real
  //    conflict and must not overwrite the external winner.
  const sharedBeforeConflict = ready(auxiliaryModels.readDefault())
  const hostSettings = (host.ctx as unknown as { settings: {
    describe(): readonly { ns: string; revision?: number }[]
    mutate(ns: string, ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[], expectedRevision?: number): Promise<unknown>
  } }).settings
  const live = hostSettings.describe().find(entry => entry.ns === 'auxiliary-model')
  assert.ok(live !== undefined && live.revision !== undefined)
  await hostSettings.mutate('auxiliary-model', [{ op: 'set', path: ['reasoningEffort'], value: 'low' }], live.revision)
  await config.describe()
  const conflicted = await auxiliaryModels.mutateDefault(
    { kind: 'set-model', model: { provider: 'beta', model: 'beta-fast' } },
    sharedBeforeConflict.revision,
    sharedBeforeConflict.generation,
  )
  assert.equal(conflicted.kind, 'conflict')
  assert.equal(ready(auxiliaryModels.readDefault()).effective.reasoningEffort, 'low')

  // 5) Host-side dynamic task-slot mount/unmount fires 'auxiliary-model/changed'
  //    and invalidates the production RemoteModelCatalog cache.
  const observerTasks: Array<Promise<void>> = []
  const disposeObserver = assembled.backend.catalog.models.subscribeDirectoryChanges!(() => {}, (_label, task) => {
    observerTasks.push(Promise.resolve(task()).then(() => undefined, () => undefined))
  })
  const flush = async (): Promise<void> => { while (observerTasks.length > 0) await observerTasks.shift()! }
  await flush()
  const beforeSlots = await assembled.backend.catalog.models.loadDirectory()
  assert.equal(beforeSlots.auxiliarySlots?.some(item => item.id === 'extra-slot') ?? false, false)

  const mount = await host.ctx.plugin((owner: Context) => {
    auxiliary.AuxiliaryModel.bindSlot(owner, {
      id: 'extra-slot', label: { en: 'Extra slot' }, defaultModel: 'primary', defaultEffort: 'inherit',
    }, 'builtin')
  })
  await waitFor('the added slot reaches the catalog through the event refresh', () => observerTasks.length > 0)
  await flush()
  const mounted = await assembled.backend.catalog.models.loadDirectory()
  assert.equal(mounted.auxiliarySlots?.some(item => item.id === 'extra-slot') ?? false, true)

  await mount.dispose()
  await waitFor('the removed slot reaches the catalog through the event refresh', () => observerTasks.length > 0)
  await flush()
  const unmounted = await assembled.backend.catalog.models.loadDirectory()
  assert.equal(unmounted.auxiliarySlots?.some(item => item.id === 'extra-slot') ?? false, false)
  disposeObserver()
})
