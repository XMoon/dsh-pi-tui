import assert from 'node:assert/strict'
import { test } from 'vitest'
import { pathToFileURL } from 'node:url'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry, { installModelSelection } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry, { type SkillProvider } from '@deepseek-ai/dsh-skill'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { DirectSkillCatalog } from '../../src/runtime/direct/catalog-direct.ts'

/** One provider feeding the REAL registry (global layer — visible to any
 * scope along the chain, exactly like a host-layered skill row). */
function fixtureProvider(): SkillProvider {
  return {
    name: 'fixture-provider',
    list: async () => [
      {
        name: 'user-skill', description: 'User invocable', rank: 10,
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'bundled', provider: 'fixture-provider', locator: 'user-skill',
      },
      {
        name: 'model-only-skill', description: 'Model only', rank: 10,
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'bundled', provider: 'fixture-provider', locator: 'model-only-skill',
      },
    ],
    get: async (candidate) => ({ ...candidate, content: 'body' }),
  }
}

/** Mount the full test runtime: loader + agent loop prerequisites + the
 * registries + the preset roster over the fixture root. */
async function mountRuntime(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Loader)
  ctx.baseUrl = pathToFileURL(`${process.cwd()}/`).href
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  // The official executor owns batch settlement (DSH 0.2.2 Base installs it;
  // this standalone fixture must do the same).
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SkillRegistry, {})
  // alpha.2 agent-presets registers its projection unit at construction and
  // requires the shared projection registry to be composed first (mounted
  // once, above).
  await ctx.plugin(AgentPresetRegistry, { default: 'fixture' })
  // One EMPTY declarative preset (rows would require services outside the
  // bundle dependency tree; shipped-preset row mounts are verified in the
  // real-profile smoke).
  await ctx.get('agentPresets')!.register({ id: 'fixture', plugins: [] })
  return ctx
}

/** Tear down every mounted plugin fiber (the root context owns no runtime). */
async function disposeRuntime(ctx: Context): Promise<void> {
  await ctx.fiber.dispose()
}

test('the Direct standing skill catalog is sessionless and matches the live Agent view', async ({ onTestFinished }) => {
  const ctx = await mountRuntime()
  onTestFinished(() => disposeRuntime(ctx))
  const presets = ctx.get('agentPresets')!
  ctx.get('skills')!.registerProvider(fixtureProvider)
  let agent: unknown
  const catalog = new DirectSkillCatalog(ctx, id => id === 'session-stand-1' ? agent : undefined)
  const location = { kind: 'co-located-directory' as const, cwd: '/ws' }
  const standing = await catalog.standing('fixture', location)
  assert.deepEqual(standing.catalog, {
    complete: true,
    skills: [{ name: 'user-skill', description: 'User invocable', modelInvocable: true }],
  })
  assert.equal(standing.notice, undefined)
  assert.deepEqual(ctx.sessions.list(), [], 'the standing read creates no durable session')
  assert.equal(ctx.agents.list?.().length ?? 0, 0)
  assert.deepEqual(await catalog.standing('fixture', location), standing)

  const handle = await ctx.agents.create({
    sessionId: SessionId('session-stand-1'),
    meta: { cwd: '/ws', agentPreset: 'fixture' },
    agentOptions: {},
    setup: async agentCtx => {
      installModelSelection(agentCtx)
      await presets.mount(agentCtx, 'fixture')
    },
  })
  onTestFinished(() => handle.dispose())
  agent = handle.agent
  await handle.agent.whenIdle()
  assert.deepEqual(await catalog.listHumanSkills('session-stand-1'), standing.catalog)
  assert.equal(await catalog.listHumanSkills('unrelated-session'), undefined)
  assert.equal(Number(handle.agent.session.seq), 0)
})
