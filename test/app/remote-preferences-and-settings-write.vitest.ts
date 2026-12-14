/**
 * Remote `pi-tui-preferences` prompt propagation and `RemoteTuiSettingsConfig`
 * causal write-failure classification proofs:
 *
 * - Updating `progressUpdates`, `responseStyle`, and `gitAttribution` through
 *   the canonical Remote `tuiSettings` write path (`pi-tui-preferences`)
 *   reaches the live Split Host and changes the exact model-facing system
 *   prompt on a real LLM turn after a real `syncView` ACK.
 * - `RemoteTuiSettingsConfig.replace()` distinguishes pre-dispatch failures
 *   (`SETTINGS_WRITE_NOT_DISPATCHED_CODE`) and CAS conflicts
 *   (`settings/conflict`) from post-dispatch unknown outcomes (e.g. transport
 *   timeout/disconnect after dispatch even when readback still equals the base
 *   value — ABA — must never be tagged as not-dispatched).
 *
 * @module @xmoon76/dsh-pi-tui/remote-preferences-and-settings-write.vitest
 */

import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { loadProfileDirectory, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import * as piTuiHostRuntimeOwner from '../../src/app/host/pi-tui-host-runtime-owner.ts'
import {
  RemoteConfigPort,
  type RemoteSettingsRemotes,
  type RemoteSettingsDescribeValue,
  type RemoteSettingsNamespaceView,
} from '../../src/runtime/remote/config-remote.ts'
import { SETTINGS_WRITE_NOT_DISPATCHED_CODE } from '../../src/runtime/config-port.ts'
import {
  PI_TUI_PROMPT_PRESENCE_NAMESPACE,
  parsePresenceSyncResult,
} from '../../src/runtime/remote/pi-tui-prompt-presence-contract.ts'

const PROVIDER = 'smoke'
const MODEL = 'smoke-model'

class CapturingAdapter extends LlmAdapter {
  readonly systemTexts: string[] = []
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }
  override listModels(): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider: PROVIDER, id: MODEL, name: MODEL }])
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const system = options.messages.find(message => message.role === 'system')
    const blocks = (system?.content ?? []) as readonly { readonly type: string; readonly text?: string }[]
    this.systemTexts.push(blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join(''))
    yield { type: 'finish', reason: { kind: 'stop' } } as never
  }
}

test('Remote tuiSettings writes for progressUpdates/responseStyle/gitAttribution reach real Split Host LLM turns', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const adapter = new CapturingAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'remote-prefs-prompt', {
    llmAdapter: adapter,
    withoutHostRuntime: true,
    withoutPreferences: true,
  })
  const workRoot = host.workRoot
  const profileDir = join(workRoot, 'profile')
  mkdirSync(profileDir, { recursive: true })
  const profilePatchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-remote-prefs-profile',
    private: true,
    dsh: { profile: { bundles: ['remote-prefs-bundle'], patch: 'cordis.patch.yml' } },
  }, null, 2))
  const preferencesModulePath = join(workRoot, 'pi-tui-preferences-row.mjs')
  writeFileSync(preferencesModulePath, [
    `import { Config, apply } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/app/config/preferences.ts')).href)}`,
    'export { Config, apply }',
    "export const name = 'pi-tui-preferences'",
    '',
  ].join('\n'))
  const bundleDir = join(workRoot, 'bundle')
  mkdirSync(bundleDir, { recursive: true })
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: 'remote-prefs-bundle',
    version: '0.0.0',
    private: true,
    dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: pi-tui-preferences',
    `      name: ${JSON.stringify(preferencesModulePath)}`,
    '      config:',
    "        progressUpdates: 'off'",
    "        responseStyle: 'default'",
    "        gitAttribution: 'off'",
    '',
  ].join('\n'))
  const linkedScope = join(profileDir, 'node_modules')
  mkdirSync(linkedScope, { recursive: true })
  symlinkSync(bundleDir, join(linkedScope, 'remote-prefs-bundle'), 'dir')
  writeFileSync(profilePatchPath, '[]\n')

  host.ctx.provide('profileContext', {
    name: 'remote-prefs-profile',
    dir: profileDir,
    patchPath: profilePatchPath,
    installAnchor: process.cwd(),
    cwd: workRoot,
    home: workRoot,
    startedBundles: [],
    overlays: [],
    telemetryDisabledEnv: undefined,
  } as never)
  await host.ctx.plugin(ConfigEditor)
  await host.ctx.plugin(SettingsForms)
  const loadedProfile = loadProfileDirectory('dsh', profileDir, process.cwd(), { userLayer: false })
  const profilePatches = [
    ...loadedProfile.layers.flatMap(layer => layer.patches),
    ...loadedProfile.patches,
  ]
  await mountRootInclude(
    host.ctx,
    profilePatchPath,
    profilePatches,
    pathToFileURL(join(process.cwd(), 'package.json')).href,
    'dsh',
  )
  await (host.ctx.get('loader' as never) as unknown as { await: () => Promise<void> }).await()
  await host.ctx.plugin(piTuiHostRuntimeOwner)

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const clientRuntime = await createRemoteClientRuntime(hostRuntime)
  const peer = host.ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const configPort = new RemoteConfigPort({
    remote: clientRuntime.remote,
    connection: clientRuntime.connection,
  } as never)
  try {
    await waitFor('remote client connection generation', () => clientRuntime.connection.generation.getSnapshot() !== undefined)
    await configPort.describe()
    const agent = await host.harness.create(
      SessionId('remote-prefs-session'),
      { provider: PROVIDER, model: MODEL } as never,
      { cwd: host.anchorDir },
    )
    const ack = parsePresenceSyncResult(await host.ctx.typertGateway.invoke({
      namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
      method: 'syncView',
      args: { viewedSessionId: 'remote-prefs-session', displayPreset: 'full', revision: 1 },
      peer,
      signal: new AbortController().signal,
    }))
    assert.deepEqual(ack, { kind: 'applied', revision: 1 })

    const tuiSettings = configPort.tuiSettings
    assert.ok(tuiSettings !== undefined, 'RemoteConfigPort must expose tuiSettings')

    // Turn 1: initial off/default/off emits Progress updates: Off and omits Response style & Git attribution.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(adapter.systemTexts.length, 1)
    assert.match(adapter.systemTexts[0]!, /# Progress updates: Off/u)
    assert.doesNotMatch(adapter.systemTexts[0]!, /# Response style:|# Git attribution/u)

    // Write all three prompt preferences through the canonical Remote settings path.
    await tuiSettings.replace({
      ...tuiSettings.get(),
      progressUpdates: 'frequent',
      responseStyle: 'concise',
      gitAttribution: 'product-model',
    })

    // Turn 2: real LLM turn observes all three updated sections with model interpolation.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(adapter.systemTexts.length, 2)
    const turn2 = adapter.systemTexts[1]!
    assert.match(turn2, /# Progress updates: Frequent/u)
    assert.match(turn2, /# Response style:/u)
    assert.match(turn2, /# Git attribution/u)
    assert.ok(turn2.includes('Assisted-By: smoke/smoke-model'))

    // Write them back to off/default/off and verify the next turn reverts them.
    await tuiSettings.replace({
      ...tuiSettings.get(),
      progressUpdates: 'off',
      responseStyle: 'default',
      gitAttribution: 'off',
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 3' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(adapter.systemTexts.length, 3)
    assert.match(adapter.systemTexts[2]!, /# Progress updates: Off/u)
    assert.doesNotMatch(adapter.systemTexts[2]!, /# Response style:|# Git attribution/u)
  } finally {
    configPort.dispose()
    await peer.dispose()
    await clientRuntime.dispose()
    await hostRuntime.dispose()
    await host.dispose()
  }
})

test('RemoteTuiSettingsConfig causally tags pre-dispatch failures and leaves post-dispatch ABA failures indeterminate', async () => {
  const baseView: RemoteSettingsNamespaceView = {
    ns: 'pi-tui-preferences',
    value: { progressUpdates: 'milestones' },
    base: { progressUpdates: 'milestones' },
    user: {},
    revision: 1,
  }
  const describeValue: RemoteSettingsDescribeValue = {
    writable: true,
    hasDocument: true,
    namespaces: [baseView],
  }
  let mode: 'post-dispatch-timeout' | 'cas-conflict' = 'post-dispatch-timeout'
  let mutateCalls = 0
  let currentGeneration: unknown = undefined
  const listeners = new Set<() => void>()
  const remotes: RemoteSettingsRemotes = {
    describe: async () => ({ ok: true, value: describeValue }),
    update: async () => ({ ok: true, value: baseView }),
    replace: async () => ({ ok: true, value: baseView }),
    mutate: async () => {
      mutateCalls += 1
      if (mode === 'cas-conflict') {
        return { ok: false, error: { code: 'settings/conflict', message: 'revision mismatch' } }
      }
      // Simulate a transport timeout/disconnect AFTER the RPC was dispatched.
      // Readback would still see `baseView` (ABA), so only causal dispatch
      // tracking can prevent misclassifying this as `not-saved`.
      throw new Error('connection dropped while awaiting settings/mutate reply')
    },
  }
  const config = new RemoteConfigPort({
    remote: {
      $on: () => () => {},
      settings: remotes,
      llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
      permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
      agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }) },
    },
    connection: {
      generation: {
        getSnapshot: () => currentGeneration,
        subscribe: (listener: () => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
  } as never)

  try {
    // Bring mirror ready first so `tuiSettings` namespace is present.
    currentGeneration = {}
    for (const listener of listeners) listener()
    await config.describe()
    const tuiSettings = config.tuiSettings
    assert.ok(tuiSettings !== undefined, 'tuiSettings must be available once mirror is ready')

    // 1. Post-dispatch ABA unknown failure: NOT tagged NOT_DISPATCHED.
    mode = 'post-dispatch-timeout'
    await assert.rejects(
      async () => { await tuiSettings.replace({ ...tuiSettings.get(), progressUpdates: 'frequent' }) },
      (error: unknown) => {
        const code = (error as { readonly code?: unknown })?.code
        assert.notEqual(code, SETTINGS_WRITE_NOT_DISPATCHED_CODE,
          'a dispatched unknown failure must never be classified as pre-dispatch not-saved')
        return true
      },
    )
    assert.equal(mutateCalls, 1)

    // 2. Explicit CAS conflict: carries `settings/conflict`.
    mode = 'cas-conflict'
    await assert.rejects(
      async () => { await tuiSettings.replace({ ...tuiSettings.get(), progressUpdates: 'frequent' }) },
      (error: unknown) => {
        const code = (error as { readonly code?: unknown })?.code
        assert.equal(code, 'settings/conflict')
        return true
      },
    )
    assert.equal(mutateCalls, 2)

    // 3. Pre-dispatch failure (disconnected / mirror not ready): tagged NOT_DISPATCHED.
    currentGeneration = undefined
    for (const listener of listeners) listener()
    await assert.rejects(
      async () => { await tuiSettings.replace({ ...tuiSettings.get(), progressUpdates: 'off' }) },
      (error: unknown) => {
        const code = (error as { readonly code?: unknown })?.code
        assert.equal(code, SETTINGS_WRITE_NOT_DISPATCHED_CODE)
        return true
      },
    )
    assert.equal(mutateCalls, 2, 'pre-dispatch failure must never dispatch settings/mutate')
  } finally {
    config.dispose()
  }
})
