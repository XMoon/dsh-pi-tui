/**
 * In-process application composition proof for Action Cards.
 *
 * The official Host services and the official generated Remote/client modules
 * run through the test carrier and app composition fixture. The Host rows here
 * come from this test's isolated profile bundle, not the shipped
 * `cordis.patch.yml`, and no Host/Client OS processes are started. This is L6
 * application/wire evidence, not an OS-process Split qualification.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { readProfilePatches, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { mountRemoteRunner, scriptedTextTurn } from '../support/runner-remote-presentation-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const PRESET = 'action-cards-wire'
const SESSION = SessionId('action-cards-wire-session')
const BUNDLE = 'action-cards-wire-bundle'
const PROFILE = 'action-cards-wire-profile'
const OPTIONAL_BUNDLE = '@deepseek-ai/dsh-experimental-terminal-bundle'

class ScriptedActionCardAdapter extends LlmAdapter {
  readonly replies: string[] = []
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke', name: 'Smoke' }])
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const reply = this.replies.shift()
    yield* scriptedTextTurn(reply ?? 'No scripted answer.')
  }
}

function cardAnswer(title: string, brief: string): string {
  return `Answer for ${title}.\n\n\`\`\`action-card\n${JSON.stringify({
    action: 'enable_official_plugin',
    title,
    brief,
    details: { name: OPTIONAL_BUNDLE },
  })}\n\`\`\`\n`
}

test('in-process Host/Client composition projects Action Cards, dismisses with a notice, and enables the isolated plugin', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const adapter = new ScriptedActionCardAdapter()
  const host = await createRemoteApplicationHostFixture(life, PRESET, { llmAdapter: adapter })
  await host.ctx.plugin(SubagentRuntime)

  // The official profile/bundle composition mounts the real Host-owned
  // `plugin-manager`, `action-cards` and `plugin-recommendations` rows over
  // Loader, so settings.describe and the profile CAS read the live entries.
  const profileDir = join(host.workRoot, 'action-profile')
  const bundleDir = join(host.workRoot, 'action-bundle')
  const profileNodeModules = join(profileDir, 'node_modules')
  const optionalDir = join(profileNodeModules, '@deepseek-ai', OPTIONAL_BUNDLE.split('/')[1]!)
  mkdirSync(optionalDir, { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  mkdirSync(join(host.workRoot, 'action-home'), { recursive: true })
  writeFileSync(join(optionalDir, 'package.json'), JSON.stringify({
    name: OPTIONAL_BUNDLE,
    version: '0.0.0',
    private: true,
    dsh: { bundle: { patch: [] } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: BUNDLE,
    version: '0.0.0',
    private: true,
    dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: plugin-manager',
    "      name: '@deepseek-ai/dsh-plugin-manager'",
    '    - id: action-cards',
    "      name: '@deepseek-ai/dsh-action-cards'",
    '    - id: plugin-recommendations',
    "      name: '@deepseek-ai/dsh-plugin-recommendations'",
    '',
  ].join('\n'))
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: PROFILE,
    private: true,
    dependencies: { [OPTIONAL_BUNDLE]: '0.0.0' },
    dsh: { profile: { bundles: [BUNDLE], patch: 'cordis.patch.yml' } },
  }, null, 2))
  symlinkSync(bundleDir, join(profileNodeModules, BUNDLE), 'dir')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchPath, '[]\n')
  const basePath = join(profileDir, 'cordis.yml')
  writeFileSync(basePath, '[]\n')
  const anchor = join(process.cwd(), 'package.json')
  const profileContext = {
    name: PROFILE,
    dir: profileDir,
    patchPath,
    installAnchor: anchor,
    cwd: host.anchorDir,
    home: join(host.workRoot, 'action-home'),
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  }
  host.ctx.provide('profileContext', profileContext as never)
  await host.ctx.plugin(ConfigEditor)
  await host.ctx.plugin(SettingsForms)
  await mountRootInclude(
    host.ctx,
    basePath,
    readProfilePatches('dsh', profileContext),
    pathToFileURL(anchor).href,
    'dsh',
  )
  await host.ctx.loader.await()
  assert.ok(host.ctx.get('actionCards' as never) !== undefined, 'official action-cards Host row must mount')
  assert.ok(host.ctx.get('pluginManager' as never) !== undefined, 'real plugin manager must mount')
  assert.ok(host.ctx.get('pluginRecommendations' as never) !== undefined, 'official recommendations Host row must mount')

  const settings = host.ctx.get('settings' as never) as unknown as {
    describe(): Array<{ ns: string; value: Record<string, unknown> }>
    update(ns: string, patch: object, expectedRevision?: number): Promise<void>
  }
  const actionSettings = () => settings.describe().find(row => row.ns === 'action-cards')
  assert.equal(actionSettings()?.value.enabled, true, 'action-cards.enabled defaults to true in the official descriptor')
  // Persist a settings mutation through the real forms/CAS plane, then restore
  // the enabled default for the card actions below.
  await settings.update('action-cards', { enabled: false })
  assert.equal(actionSettings()?.value.enabled, false)
  assert.match(readFileSync(patchPath, 'utf8'), /"enabled":false|enabled: false/u)
  await settings.update('action-cards', { enabled: true })
  assert.equal(actionSettings()?.value.enabled, true)

  const pluginManager = host.ctx.get('pluginManager' as never) as unknown as {
    listBundles(options?: { names?: readonly string[] }): Promise<Array<Record<string, unknown>>>
  }
  const listed = await pluginManager.listBundles({ names: [OPTIONAL_BUNDLE] })
  assert.equal(listed[0]?.official, true, 'the isolated official optional bundle is listed as official')
  assert.equal(listed[0]?.optional, true)
  assert.equal(listed[0]?.enabled, false)

  const agent = await host.harness.create(SESSION, { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, {
    host,
    presetId: PRESET,
    resumeSessionId: SESSION,
    productionSerializer: true,
  })
  await waitFor('remote runner composer ready', () => fixture.vt.getViewport().join('\n').includes('❯'))

  adapter.replies.push(cardAnswer('Terminal Tools', 'Add a terminal tool for the agent.'))
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Recommend a plugin for terminal work.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const viewAfterFirst = () => fixture.vt.getViewport().join('\n')
  await waitFor('first Action Card tail painted', () => viewAfterFirst().includes('Action card · official'))
  const firstFrame = viewAfterFirst()
  assert.match(firstFrame, /Terminal Tools/u)
  assert.ok(!firstFrame.includes('"enable_official_plugin"'), 'the raw action-card JSON fence never reaches the viewport')

  const actionCardsHost = host.ctx.get('actionCards' as never) as unknown as {
    view(session: unknown): { proposals: Record<string, { cardId: string; turn: number; title: string }> }
  }
  const firstProjection = actionCardsHost.view(agent.session)
  const firstCard = Object.values(firstProjection.proposals).find(proposal => proposal.turn === 1)
  assert.ok(firstCard !== undefined, 'official actionCards projection created the first card')

  const clientRemote = (fixture.aggregate.wire.client as unknown as {
    remote: {
      pluginRecommendations: {
        describe(sessionId: string, cardId: string): Promise<{ ok: boolean; value?: Record<string, unknown> }>
      }
      actionCards: {
        act(sessionId: string, cardId: string, verb: string, payload: unknown): Promise<{ ok: boolean; value?: Record<string, unknown> }>
      }
    }
  }).remote
  const description = await clientRemote.pluginRecommendations.describe(SESSION, firstCard.cardId)
  assert.equal(description.ok, true, 'official Remote describe succeeds')
  assert.equal(description.value?.status, 'available')
  assert.equal(description.value?.enabled, false)

  const dismissed = await clientRemote.actionCards.act(SESSION, firstCard.cardId, 'dismiss', undefined)
  assert.equal(dismissed.ok, true, 'official Remote dismiss succeeds')
  assert.equal((dismissed.value?.decision as Record<string, unknown> | undefined)?.phase, 'dismissed')
  await waitFor('dismissed card painted', () => viewAfterFirst().includes('‣ Dismissed'))
  assert.ok(
    agent.session.snapshotEvents().some(event => (event as { type?: string }).type === 'action-cards/decision'),
    'the dismissal is preserved as an official durable decision event',
  )

  adapter.replies.push(cardAnswer('Terminal Tools', 'Enable the terminal plugin now.'))
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Please enable it.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const secondRequest = adapter.requests.at(-1)
  assert.ok(secondRequest !== undefined, 'the second model request was issued')
  assert.ok(
    JSON.stringify(secondRequest.messages).includes('Latest status of action cards'),
    'the official agent/pre-step composed the action-cards status notice into the next model request',
  )
  const secondProjection = actionCardsHost.view(agent.session)
  const secondCard = Object.values(secondProjection.proposals).find(proposal => proposal.turn !== 1)
  assert.ok(secondCard !== undefined, 'the second turn produced a live card')
  await waitFor(
    'second Action Card tail painted',
    () => viewAfterFirst().split('Action card · official').length - 1 >= 2,
  )
  const secondDescription = await clientRemote.pluginRecommendations.describe(SESSION, secondCard.cardId)
  assert.equal(secondDescription.ok, true)
  assert.equal(secondDescription.value?.status, 'available')
  const enabled = await clientRemote.actionCards.act(SESSION, secondCard.cardId, 'enable', undefined)
  assert.equal(enabled.ok, true, 'official Remote enable succeeds against the isolated official bundle')
  await waitFor('approved enable settles in the profile', () => {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dsh?: { profile?: { bundles?: string[] } }
    }
    return manifest.dsh?.profile?.bundles?.includes(OPTIONAL_BUNDLE) === true
  })
  await waitFor('enabled card settles in the UI', () => /‣ Enabled|‣ Already enabled/u.test(viewAfterFirst()))
  assert.ok(!viewAfterFirst().includes('"enable_official_plugin"'), 'no wall JSON fence from the second turn')
})
