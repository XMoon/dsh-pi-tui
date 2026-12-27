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

import { hostConnection } from '../support/host-connection.ts'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { mountRootInclude, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { mountRemoteRunner, mountedEditor } from '../support/runner-remote-presentation-fixture.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { createExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { mountPreferencesSettingsPlane } from '../support/preferences-plane.ts'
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
  readonly systemTexts: string[][] = []
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }
  override listModels(): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider: PROVIDER, id: MODEL, name: MODEL }])
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.systemTexts.push(options.messages.filter(message => message.role === 'system').map(message =>
      message.content.filter(block => block.type === 'text').map(block => block.text).join('')))
    yield { type: 'finish', reason: { kind: 'stop' } } as never
  }
}

test('Settings confirmations persist each canonical prompt preference and reach the next eligible Host model request', { timeout: 90_000 }, async (t) => {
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
    '',
  ].join('\n'))
  const linkedScope = join(profileDir, 'node_modules')
  mkdirSync(linkedScope, { recursive: true })
  symlinkSync(bundleDir, join(linkedScope, 'remote-prefs-bundle'), 'dir')
  const rawFooter = [{ schemaVersion: 1, id: 'user:clock', kind: 'text', text: 'keep this footer item' }]
  writeFileSync(profilePatchPath, JSON.stringify([{
    id: 'pi-tui-preferences',
    config: {
      footerCustomItems: rawFooter,
      busyEnter: 'steer',
      progressUpdates: 'off',
      responseStyle: 'default',
      gitAttribution: 'off',
      fullscreen: 'off',
      displayPreset: 'full',
    },
  }]))

  const homeDir = join(workRoot, 'home')
  mkdirSync(homeDir)
  const profileContext = {
    name: 'remote-prefs-profile',
    dir: profileDir,
    patchPath: profilePatchPath,
    installAnchor: process.cwd(),
    cwd: workRoot,
    home: homeDir,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  }
  host.ctx.provide('profileContext', profileContext as never)
  await host.ctx.plugin(ConfigEditor)
  await host.ctx.plugin(SettingsForms)
  const profilePatches = readProfilePatches('dsh', profileContext)
  const basePath = join(profileDir, 'cordis.yml')
  writeFileSync(basePath, '[]\n')
  await mountRootInclude(
    host.ctx,
    basePath,
    profilePatches,
    pathToFileURL(join(process.cwd(), 'package.json')).href,
    'dsh',
  )
  await (host.ctx.get('loader' as never) as unknown as { await: () => Promise<void> }).await()
  await host.ctx.plugin(piTuiHostRuntimeOwner)
  await host.ctx.plugin(SubagentRuntime)
  {
    const agent = await host.harness.create(
      SessionId('remote-prefs-session'),
      { provider: PROVIDER, model: MODEL } as never,
      { cwd: host.anchorDir },
    )
    const fixture = await mountRemoteRunner(life, {
      presetId: 'remote-prefs-prompt',
      resumeSessionId: 'remote-prefs-session',
      host,
      productionSerializer: true,
    })
    fixture.vt.resize(140, 40)
    const config = fixture.aggregate.selected.backend.config
    const frame = () => fixture.vt.getViewport().join('\n')
    const key = async (value: string) => { fixture.vt.sendInput(value); await fixture.vt.waitForRender() }
    const descriptor = () => {
      const row = host.ctx.get('settings')!.describe().find(row => row.ns === 'pi-tui-preferences')
      assert.ok(row)
      return { effective: row.value as Record<string, unknown>, user: row.user as Record<string, unknown> }
    }
    await waitFor('mounted composer and ready canonical preferences', () =>
      frame().includes('❯') && config.configReadiness() === 'ready' && config.tuiSettings?.get().progressUpdates === 'off')
      .catch(error => { throw new Error(`${error}: readiness=${config.configReadiness()}, document=${JSON.stringify(config.tuiSettings?.get())}, frame=\n${frame()}`) })
    // The Settings journey tests prompt preferences, not the separate Client
    // presence owner. Establish eligibility through the real Host ACK.
    const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
    life.defer(() => peer.dispose())
    const ack = parsePresenceSyncResult(await host.ctx.typertGateway.invoke({
      namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
      method: 'syncView',
      args: { viewedSessionId: 'remote-prefs-session', displayPreset: 'full', revision: 1 },
      peer,
      signal: new AbortController().signal,
    }))
    assert.deepEqual(ack, { kind: 'applied', revision: 1 })
    const select = async (pattern: RegExp) => {
      for (let i = 0; i < 12; i++) {
        if (fixture.vt.getViewport().some(line => pattern.test(line))) return
        await key('\x1b[B')
      }
      assert.fail(`selection missing: ${pattern}\n${frame()}`)
    }
    const save = async (label: string, field: string, value: string) => {
      const before = structuredClone(descriptor())
      mountedEditor(fixture).setDraft('/settings')
      await key('\r')
      await waitFor('Settings categories', () => frame().includes('Settings ·'))
      await select(/^\s*>\s*Conversation\b/u)
      await key('\r')
      await select(new RegExp('>\\s*' + label + '\\b', 'u'))
      await key('\r')
      await select(new RegExp('>\\s*' + value + '\\b', 'u'))
      await key('\r')
      await waitFor(`verified ${field}`, () => descriptor().effective[field] === value
        && /Status\s+Verified/u.test(frame()))
      const after = descriptor()
      assert.deepEqual(after.effective, { ...before.effective, [field]: value })
      assert.deepEqual(after.user, { ...before.user, [field]: value })
      assert.deepEqual(after.user.footerCustomItems, rawFooter)
      assert.ok(readFileSync(profilePatchPath, 'utf8').includes('keep this footer item'))
      for (let i = 0; i < 4 && frame().includes('Settings ·'); i++) await key('\x1b')
      await waitFor('composer restored', () => !frame().includes('Settings ·') && frame().includes('❯'))
    }

    // Turn 1: initial off/default/off emits Progress updates: Off and omits Response style & Git attribution.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(adapter.systemTexts.length, 1)
    assert.match(adapter.systemTexts[0]!.join('\n'), /# Progress updates: Off/u)
    assert.doesNotMatch(adapter.systemTexts[0]!.join('\n'), /# Response style:|# Git attribution/u)

    await save('Progress updates', 'progressUpdates', 'frequent')
    await save('Response style', 'responseStyle', 'concise')
    await save('Git attribution', 'gitAttribution', 'product-model')

    // Turn 2: real LLM turn observes all three updated sections with model interpolation.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(adapter.systemTexts.length, 2)
    // rc.2 admits prospective system updates rather than rewriting earlier
    // model history. Prove the old bytes survive and the new request contains
    // the actual later replacement, not merely text anywhere in its history.
    const prior = adapter.systemTexts[0]!
    assert.deepEqual(adapter.systemTexts[1]!.slice(0, prior.length), prior)
    const turn2 = adapter.systemTexts[1]!.slice(prior.length).join('\n')
    assert.match(turn2, /replaces the earlier instructions/u)
    assert.match(turn2, /# Progress updates: Frequent/u)
    assert.match(turn2, /# Response style: Concise/u)
    assert.match(turn2, /Keep user-visible responses compact and result-first/u)
    assert.match(turn2, /# Git attribution/u)
    assert.ok(turn2.includes('Assisted-By: smoke/smoke-model'))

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

test('the four companion preferences write through the real Host settings authority without collateral unsets', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'remote-companion-prefs', {
    withoutPreferences: true,
    withoutHostRuntime: true,
  })
  const plane = await mountPreferencesSettingsPlane(host.ctx, join(host.workRoot, 'prefs'), {
    resetUserDocument: true,
  })
  await host.ctx.plugin(piTuiHostRuntimeOwner)
  const wire = await createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  life.defer(() => wire.dispose())
  const config = new RemoteConfigPort({
    remote: wire.client.remote,
    connection: { generation: wire.client.connection.generation },
  } as never)
  life.defer(() => config.dispose())
  await config.describe()
  assert.equal(config.configReadiness(), 'ready')
  const settings = config.tuiSettings
  assert.ok(settings !== undefined, 'the real Remote settings facade is available')
  assert.equal(settings.get().companionOpenMode, 'auto')
  assert.equal(settings.get().companionHost, 'auto')
  assert.equal(settings.get().companionMinColumns, '120')
  assert.equal(settings.get().companionSplitPercent, '45')
  assert.equal(settings.get().companionDisabledPanels, '')

  const descriptor = () => {
    const row = host.ctx.get('settings')!.describe().find(entry => entry.ns === 'pi-tui-preferences')
    assert.ok(row !== undefined)
    return { effective: row.value as Record<string, unknown>, user: row.user as Record<string, unknown> }
  }
  for (const [field, value] of [
    ['companionOpenMode', 'split'],
    ['companionHost', 'tmux'],
    ['companionMinColumns', '160'],
    ['companionSplitPercent', '60'],
    ['companionDisabledPanels', 'job,subagent'],
  ] as const) {
    await settings.replace({ ...settings.get(), [field]: value })
    assert.equal(descriptor().effective[field], value, `${field} is authoritative on the Host`)
    assert.equal(descriptor().user[field], value, `${field} is pinned in the USER layer`)
    assert.equal((settings.get() as unknown as Record<string, unknown>)[field], value,
      `${field} reads back through the Remote port`)
  }

  await settings.replace({ ...settings.get(), theme: 'dark' })
  const after = descriptor()
  for (const [field, value] of [
    ['companionOpenMode', 'split'],
    ['companionHost', 'tmux'],
    ['companionMinColumns', '160'],
    ['companionSplitPercent', '60'],
    ['companionDisabledPanels', 'job,subagent'],
  ] as const) {
    assert.equal(after.user[field], value, `an unrelated theme write never unsets ${field}`)
    assert.equal(after.effective[field], value)
    assert.equal((settings.get() as unknown as Record<string, unknown>)[field], value)
  }
  const persisted = readFileSync(plane.patchPath, 'utf8')
  assert.match(persisted, /companionOpenMode:\s*split/u)
  assert.match(persisted, /companionHost:\s*tmux/u)
  assert.match(persisted, /companionMinColumns:\s*['"]?160['"]?/u)
  assert.match(persisted, /companionSplitPercent:\s*['"]?60['"]?/u)
  assert.match(persisted, /companionDisabledPanels:\s*['"]?job,subagent['"]?/u)
})
