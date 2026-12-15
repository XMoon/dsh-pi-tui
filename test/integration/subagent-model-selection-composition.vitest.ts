/**
 * The official subagent model-selection CLOSED LOOP on the DSH 0.3.0 contract:
 * the shipped preset declaration is STATIC (`modelSelection: true` +
 * `modelDiscovery: true` expose provider/model/reasoning_effort and register
 * `list_subagent_models`), while the `subagent-model-selection-settings`
 * service is read LIVE at each delegation. DSH 0.3.0 neither samples nor reads
 * a per-Session durable policy: a settings change applies to every Session's
 * next delegation, and an omitted setting permits only the parent route.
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

const ALLOWED_MODELS = [{ provider: 'alpha', model: 'fast' }]

/** Whether one Agent's delegation definition carries the route fields. */
function selectable(ctx: Context, agent: Agent): boolean {
  const schema = ctx.tools.getAll(agent).find(candidate => candidate.name === 'subagent')
  const properties = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
  return properties?.['provider'] !== undefined
    && properties['model'] !== undefined
    && properties['reasoning_effort'] !== undefined
    && ctx.tools.getAll(agent).some(candidate => candidate.name === 'list_subagent_models')
}

/** Any durable model-selection policy events in this Session's log (0.3.0
 *  records none: delegation reads the live Host setting). */
function durablePoliciesOf(agent: Agent): readonly unknown[] {
  const events = agent.session.snapshotEvents() as readonly { type?: string }[]
  return events.filter(event => event.type === 'subagent/model-selection-policy')
}

type SubagentModelSelectionFiber = Awaited<ReturnType<Context['plugin']>>
type PresetScope = ReturnType<typeof createScope>

/** Mount the real Agent, provider, and tool services with the official
 * model-selection service composed at one preference value. The preference
 * lives on the service's own plugin Config: `replaceSettings` swaps the
 * live service instance, exactly like a settings edit.
 *
 * 0.2.1-rc.2 shape: `modelSelectionSettings` samples a STANDING, preset-scoped
 * composition. The tool row is therefore mounted once into a scope every Agent
 * binds to (`bindScopeParent`), never per Agent — the official shipped preset
 * declarations compose it that way, and a per-Agent mount registered after the
 * Agent's own `agent/created` can never sample. */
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

async function boot(enabled = false, allowedModels: readonly ModelRoute[] = []): Promise<{ ctx: Context; create(id: string): Promise<Agent>; replaceSettings(next: { enabled: boolean; allowedModels?: readonly ModelRoute[] }): Promise<void> }> {
  const ctx = new Context()
  let selectionFiber: SubagentModelSelectionFiber | undefined
  selectionFiber = await ctx.plugin(SubagentModelSelectionConfig, { enabled, allowedModels: [...allowedModels] })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const preset = await mountPreset(ctx)
  return {
    ctx,
    create: (id) => createAgent(ctx, preset, id),
    replaceSettings: async (next) => {
      // A live settings edit swaps the Host service instance; the standing tool
      // reads the current service at every delegation, so the preset stays
      // mounted and every already-composed Session sees the new setting.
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

test('the official subagent model-selection closed loop: the live setting governs every Session over a static declaration', async () => {
  const host = await boot()
  const { ctx, replaceSettings } = host
  try {
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())

    // 1. Settings default-off: the OFFICIAL preset still declares the route
    //    fields and the discovery tool statically, but no allowlist is live,
    //    so explicit selection is limited to the parent route.
    const before = await host.create('before')
    assert.equal(selectable(ctx, before), true,
      'the official preset declaration exposes the route fields and list_subagent_models statically')
    assert.deepEqual(durablePoliciesOf(before), [], 'default-off records no durable model-selection policy')
    const parentOnly = await callTool(ctx, 'list_subagent_models', { provider: 'alpha' }, before)
    assert.equal(parentOnly.isError, false, 'without a live setting the parent route stays discoverable')
    assert.match(text(parentOnly), /alpha\/fast/u)
    assert.doesNotMatch(text(parentOnly), /alpha\/plain/u,
      'without a live setting the parent route is the ONLY route')
    const outsideParent = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'plain' }, before)
    assert.equal(outsideParent.isError, true, 'an explicit out-of-parent route is refused without a live setting')
    assert.match(text(outsideParent), /not allowed by the current subagent model selection setting/u)

    // 2. Enable + allowlist: the live setting governs ALREADY-COMPOSED and new
    //    Sessions alike (a settings change never rewrites Session logs).
    await replaceSettings({ enabled: true, allowedModels: ALLOWED_MODELS })
    const enabled = await host.create('enabled')
    assert.deepEqual(durablePoliciesOf(enabled), [], 'a fresh Session records no durable policy event')
    for (const agent of [before, enabled]) {
      const served = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'fast' }, agent)
      assert.equal(served.isError, false, 'an allowlisted model is served')
      assert.match(text(served), /alpha\/fast/u)
      const denied = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'plain' }, agent)
      assert.equal(denied.isError, true, 'an out-of-allowlist model is refused')
      assert.match(text(denied), /not allowed by the current subagent model selection setting/u)
    }

    // 3. Disable again: every Session immediately reads the disabled setting at
    //    its next delegation, while no Session log carries a sampled policy.
    await replaceSettings({ enabled: false })
    for (const agent of [before, enabled]) {
      const disabledAgain = await callTool(ctx, 'list_subagent_models', { provider: 'alpha', model: 'plain' }, agent)
      assert.equal(disabledAgain.isError, true, 'disabling the live setting restores parent-route-only selection')
      assert.match(text(disabledAgain), /not allowed by the current subagent model selection setting/u)
      assert.deepEqual(durablePoliciesOf(agent), [], 'no Session records a durable model-selection policy')
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
