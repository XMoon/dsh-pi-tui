/**
 * The official rc.2 closed loop: static preset tool declarations consult the
 * live Host model-selection setting on each call, including existing Agents.
 * @module @xmoon76/dsh-pi-tui/subagent-model-selection-composition.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { ToolCallId, LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmResolvedModelInfo, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as tool from '@deepseek-ai/dsh-tool-subagent'
import SubagentModelSelectionConfig from '@deepseek-ai/dsh-tool-subagent/model-selection-settings'

const ALLOWED_MODELS = [{ provider: 'alpha', model: 'plain' }]

/** Whether one Agent's delegation definition carries the route fields. */
function selectable(ctx: Context, agent: Agent): boolean {
  const schema = ctx.tools.getAll(agent).find(candidate => candidate.name === 'subagent')
  const properties = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
  return properties?.['provider'] !== undefined
    && properties['model'] !== undefined
    && properties['reasoning_effort'] !== undefined
    && ctx.tools.getAll(agent).some(candidate => candidate.name === 'list_subagent_models')
}

type SubagentModelSelectionFiber = Awaited<ReturnType<Context['plugin']>>
type PresetScope = ReturnType<typeof createScope>

type ModelRoute = { provider: string; model: string }

let presetCounter = 0

/** Mount the tool row once into one fresh standing preset scope. */
async function mountPreset(ctx: Context): Promise<PresetScope> {
  presetCounter += 1
  const preset = createScope(ctx, { preset: `model-selection-${presetCounter}` })
  await preset.ctx.plugin(tool, {
    provider: 'spawn',
    modelSelection: true,
    modelDiscovery: true,
  })
  return preset
}

/** Create one Agent joined to the given standing preset scope. */
async function createAgent(ctx: Context, preset: PresetScope, id: string): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    // The parent route the no-policy fallback is limited to.
    agentOptions: { provider: 'alpha', model: 'fast' },
    setup: (agentCtx) => {
      bindScopeParent(scopeOf(agentCtx)!, scopeOf(preset.ctx)!)
    },
  })
  return handle.agent
}

async function boot(enabled = false, allowedModels: readonly ModelRoute[] = []): Promise<{ ctx: Context; create(id: string): Promise<Agent>; remount(next: { enabled: boolean; allowedModels?: readonly ModelRoute[] }): Promise<void> }> {
  const ctx = new Context()
  let selectionFiber: SubagentModelSelectionFiber | undefined
  selectionFiber = await ctx.plugin(SubagentModelSelectionConfig, { enabled, allowedModels: [...allowedModels] })
  // 0.2.1-rc.2's SubagentRuntime injects the official `workingDirectory` owner, so the
  // Agent/subagent fixture mounts it through the testkit's own option (the same
  // real directory owner the official base layer provides).
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const preset = await mountPreset(ctx)
  return {
    ctx,
    create: (id) => createAgent(ctx, preset, id),
    remount: async (next) => {
      await selectionFiber?.dispose()
      selectionFiber = await ctx.plugin(SubagentModelSelectionConfig, {
        enabled: next.enabled,
        allowedModels: [...(next.allowedModels ?? [])],
      })
    },
  }
}

/** A minimal LLM adapter advertising alpha/fast + alpha/plain. */
class CatalogAdapter extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: `${provider.toUpperCase()} API` }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([
      { provider, id: 'fast', name: 'Fast', description: 'Focused work.' },
      { provider, id: 'plain', name: 'Plain' },
    ])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model === 'plain' ? 'Plain' : 'Fast',
      ...model === 'plain' ? {} : { description: 'Focused work.' },
    })
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    return (async function* () { yield { type: 'finish' as const, reason: { kind: 'stop' as const } } })()
  }
}

let callCounter = 0

/** Execute one tool through the real ToolRuntime pipeline. */
function callTool(ctx: Context, name: string, args: unknown, agent: Agent) {
  return executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`composition-${++callCounter}`),
    name,
    arguments: args,
    agent,
  })
}

/** The tool result's text content. */
function text(result: { content?: readonly { type?: string; text?: string }[] }): string {
  return (result.content ?? []).map(block => block.text ?? '').join('')
}

test('the official subagent model-selection closed loop: the live setting governs existing and new Agents', async () => {
  const host = await boot()
  const { ctx, remount } = host
  try {
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())

    // 1. Settings default-off: the OFFICIAL preset still declares the route
    //    fields and the discovery tool (DSH 0.2.2 made that declaration static —
    //    it is NOT a regression), but no policy is sampled, so explicit
    //    selection is limited to the parent route.
    const disabled = await host.create('disabled')
    assert.equal(selectable(ctx, disabled), true,
      'the official preset declaration exposes the route fields and list_subagent_models statically')
    const parentOnly = await callTool(ctx, 'list_subagent_models', { provider: 'alpha' }, disabled)
    assert.equal(parentOnly.isError, false, 'without a policy the parent route stays discoverable')
    assert.match(text(parentOnly), /alpha\/fast/u)
    assert.doesNotMatch(text(parentOnly), /alpha\/plain/u,
      'without a policy the parent route is the ONLY route')
    const outsideParent = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'plain' }, disabled)
    assert.equal(outsideParent.isError, true, 'an explicit out-of-parent route is refused without a policy')
    assert.match(text(outsideParent), /is not allowed by the current subagent model selection setting/u)

    // An enabled allowlist different from the parent route must take effect
    // on the very same Agent, without recreating the standing preset.
    await remount({ enabled: true, allowedModels: ALLOWED_MODELS })
    const enabled = await host.create('enabled')
    for (const agent of [disabled, enabled]) {
      assert.equal(selectable(ctx, agent), true)
      const served = await callTool(ctx, 'list_subagent_models', { provider: 'alpha' }, agent)
      assert.equal(served.isError, false)
      assert.match(text(served), /alpha\/plain/u)
      assert.doesNotMatch(text(served), /alpha\/fast/u)
      const denied = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'fast' }, agent)
      assert.equal(denied.isError, true)
      assert.match(text(denied), /is not allowed by the current subagent model selection setting/u)
    }

    await remount({ enabled: false })
    for (const agent of [disabled, enabled]) {
      const parent = await callTool(ctx, 'list_subagent_models', { provider: 'alpha' }, agent)
      assert.equal(parent.isError, false)
      assert.match(text(parent), /alpha\/fast/u)
      assert.doesNotMatch(text(parent), /alpha\/plain/u)
      const denied = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'plain' }, agent)
      assert.equal(denied.isError, true)
      assert.match(text(denied), /is not allowed by the current subagent model selection setting/u)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
