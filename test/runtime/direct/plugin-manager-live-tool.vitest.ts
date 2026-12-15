/**
 * rc.2 dynamic tool-registry change through the production Plugin Manager seam
 * (implementation plan §13).
 *
 * A real DSH AgentLoop + Session + tool runtime runs against a recording LLM
 * adapter. A live tool-registry change is dispatched through the production
 * semantic seam (`PluginManagerController` → `DirectPluginManagerPort` →
 * official `pluginManager.setBundleEnabled`), and the Host service double
 * registers exactly one new tool — the same registry change an installed
 * profile produces when a tool source changes. The SAME Agent/Session then
 * sends its next request, and the proof is that:
 *
 * - the request/tool projection contains the newly registered tool;
 * - the Session records the official `developer/message` tool-addition;
 * - `Session.toolHistory()` — the DSH-owned fold — reflects the update;
 * - the Agent/Session identity never changed (no recreation).
 *
 * Scope note: this isolates the Agent-loop dynamic-tool behavior plus the TUI
 * dispatch seam. In a real installed profile, rc.2 reports `restart-required`
 * for a Plugin Manager bundle/plugin-row toggle rather than hot-applying it,
 * and the TUI presents that outcome; there is no "hot-enable without Session
 * recreation" claim here.
 *
 * @module @xmoon76/dsh-pi-tui/plugin-manager-live-tool.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { PluginManagerController } from '../../../src/app/plugin-manager/controller.ts'
import { bundleValue } from '../../../src/app/plugin-manager/model.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'
import { DirectPluginManagerPort } from '../../../src/runtime/direct/plugin-manager-direct.ts'

const PROBE_TOOL = 'rc2_live_tool_probe'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A recording adapter that answers every request with one text response. */
class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    for (const chunk of textResponse('ok')) yield chunk
  }
}

interface LoopHarness {
  readonly ctx: Context
  readonly agent: Agent
  readonly adapter: RecordingAdapter
  readonly registerProbe: () => () => void
}

async function mountLoop(): Promise<LoopHarness> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '' })
  await ctx.plugin(ToolRuntime)
  // The official executor owns batch settlement (DSH 0.2.2 Base installs it;
  // this standalone fixture must do the same).
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('live-tool'), { provider: 'mock', model: 'model' })
  return {
    ctx,
    agent,
    adapter,
    registerProbe: () => ctx.tools.register(defineContentToolFixture({
      name: PROBE_TOOL,
      description: 'probe tool',
      parameters: {},
      execute: async () => [{ type: 'text', text: 'probe done' }],
    })),
  }
}

async function send(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

function fakePluginManager(register: () => () => void): Record<string, unknown> {
  let enabled = false
  let unregister: (() => void) | undefined
  return {
    listBundles: async () => [{
      name: 'probe-bundle',
      official: false,
      availability: 'profile',
      enabled,
      installed: true,
      optional: false,
      removable: true,
      rows: [],
      overrides: [],
    }],
    listPlugins: async () => [],
    registries: async () => ({ registry: null, fallbackRegistries: [], resolved: null }),
    listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
    inspect: async () => ({ status: 'refused', problem: 'unknown', reason: 'not used' }),
    setBundleEnabled: async (name: string, next: boolean) => {
      assert.equal(name, 'probe-bundle')
      assert.notEqual(next, enabled)
      if (next) unregister = register()
      else { unregister?.(); unregister = undefined }
      enabled = next
      return { changed: true, application: 'applied', stage: next ? 'enable' : 'disable', target: name }
    },
    removeBundle: async () => ({ changed: false, application: 'applied', stage: 'remove', target: '' }),
    installBundle: async () => ({ changed: false, application: 'applied', stage: 'install', target: '' }),
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
  }
}

function toolNames(agent: Agent): readonly string[] {
  return agent.session.requestHeader()?.tools?.map(schema => schema.name) ?? []
}

function developerContent(agent: Agent): readonly (readonly { type: string; toolName: string }[])[] {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'developer/message')
    .map(event => (event.data as { message: { content: readonly { type: string; toolName: string }[] } }).message.content)
}

test('a live tool-registry change through the production Plugin Manager seam reaches the next request on the SAME Session', async ({ onTestFinished }) => {
  const { ctx, agent, adapter, registerProbe } = await mountLoop()
  const sessionId = agent.session.id

  // Request 1: the probe tool is not registered yet.
  await send(agent, 'first')
  assert.deepEqual(toolNames(agent), [], 'the probe tool is absent from the first request')
  assert.deepEqual(adapter.requests[0]?.tools?.map(schema => schema.name) ?? [], [])

  // Dispatch through the FULL production chain: the TUI controller calls the
  // Direct port, which calls the official mutation. Only the official Host
  // service is faked — its setBundleEnabled performs the live registry change.
  // (An installed profile's rc.2 Host reports `restart-required` for a bundle
  // toggle instead; the TUI presents that outcome there.)
  ctx.provide('pluginManager', fakePluginManager(registerProbe) as never)
  const port = new DirectPluginManagerPort(ctx as never)
  let observe: (() => void) | undefined
  const controller = new PluginManagerController(port, {
    requestRender: () => observe?.(),
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  onTestFinished(() => controller.dispose())
  const observeSettled = (enabled: boolean) => new Promise<void>(resolve => {
    observe = () => {
      if (controller.status().state === 'ready' && controller.busy() === undefined
        && controller.card(bundleValue('probe-bundle'))?.enabled === enabled) {
        observe = undefined
        resolve()
      }
    }
  })
  const opened = observeSettled(false)
  controller.open()
  await opened
  const activated = observeSettled(true)
  controller.toggleCard(bundleValue('probe-bundle'))
  await activated

  // Request 2 on the SAME Agent/Session.
  await send(agent, 'second')
  assert.equal(agent.session.id, sessionId, 'the Session identity never changed')
  assert.deepEqual(toolNames(agent), [PROBE_TOOL], 'the next request declares the newly enabled tool')
  assert.ok(adapter.requests[1]?.tools?.some(schema => schema.name === PROBE_TOOL))

  // The official durable tool history is the owner — never the TUI.
  const updates = developerContent(agent)
  assert.equal(updates.length, 1, 'the Agent loop recorded exactly one tool update')
  assert.deepEqual(updates[0], [{ type: 'tool-addition', toolName: PROBE_TOOL }])
  assert.ok(agent.session.toolHistory().updates.some(update => update.additions.some(schema => schema.name === PROBE_TOOL)),
    'Session.toolHistory() is the DSH-owned fold and reflects the addition')
  const deactivated = observeSettled(false)
  controller.toggleCard(bundleValue('probe-bundle'))
  await deactivated
  await send(agent, 'third')
  assert.equal(agent.session.id, sessionId)
  assert.deepEqual(toolNames(agent), [])
  assert.deepEqual(adapter.requests[2]?.tools?.map(schema => schema.name) ?? [], [])
  assert.deepEqual(developerContent(agent), [
    [{ type: 'tool-addition', toolName: PROBE_TOOL }],
    [{ type: 'tool-removal', toolName: PROBE_TOOL }],
  ])
})
