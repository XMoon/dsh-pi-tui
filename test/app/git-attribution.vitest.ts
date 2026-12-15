/**
 * Git attribution prompt policy (the prompt-based migration plan §17):
 * parser boundaries, per-mode section text, live mode changes without
 * re-registration, `{{provider}}/{{model}}` resolution through the OFFICIAL
 * prompt-variable seam (DSH 0.2.2's agent loop registers those two variables
 * from the step's model selection; the TUI only ships the placeholders), and
 * composed-Agent installation beside the existing TUI sections.
 * @module @xmoon76/dsh-pi-tui/git-attribution.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GIT_ATTRIBUTION_MODE,
  GIT_ATTRIBUTION_SECTION_NAME,
  parseGitAttributionMode,
  type GitAttributionState,
} from '../../src/domain/communication/git-attribution.ts'
import { installFocusPrompt, installGitAttributionPrompt, installProgressUpdatesPrompt, installResponseStylePrompt, type SystemPromptLike } from '../../src/app/direct/system-prompt.ts'
import type { DisplayState } from '../../src/domain/display/preset.ts'
// The attribution state is a Direct-application internal concern: it is NOT part
// of the public composeAgent() surface, so the composition regressions exercise
// the internal owner directly.
import { composeDirectAgent } from '../../src/app/direct/composition.ts'

const OFFICIAL_TRAILER = 'Co-Authored-By: @xmoon76/dsh-pi-tui <dsh-pi-tui@xmoon.org>'

test('parser accepts only the exact values and defaults missing/invalid settings', () => {
  assert.equal(DEFAULT_GIT_ATTRIBUTION_MODE, 'off')
  assert.equal(parseGitAttributionMode('off'), 'off')
  assert.equal(parseGitAttributionMode('product'), 'product')
  assert.equal(parseGitAttributionMode('product-model'), 'product-model')
  assert.equal(parseGitAttributionMode(undefined), 'off')
  assert.equal(parseGitAttributionMode('nope'), 'off')
  assert.equal(parseGitAttributionMode(42), 'off')
})

test('omitting the attribution state installs no section', async t => {
  const ctx = new Context()
  t.onTestFinished(async () => { await ctx.fiber.dispose() })
  const display: DisplayState = { preset: 'full' }
  const sections = new Map<string, Parameters<SystemPromptLike['section']>[0]>()
  const composition = await composeDirectAgent(
    ctx,
    (agentCtx: Context) => {
      ;(agentCtx as unknown as { get(name: string): unknown }).get = (name: string): unknown => {
        if (name === 'systemPrompt') {
          return {
            section(section: Parameters<SystemPromptLike['section']>[0]) {
              sections.set(section.name, section)
              return () => { sections.delete(section.name) }
            },
          }
        }
        return undefined
      }
    },
    undefined,
    display,
  )
  composition.setup(ctx, {} as never)
  assert.equal(sections.has(GIT_ATTRIBUTION_SECTION_NAME), false, 'no attribution section without the state')
})

test('one real SystemPrompt registration follows mode and model-route changes', async t => {
  // The full production chain: the REAL dsh SystemPrompt service owns the
  // section registry AND drives the assembly itself (DSH 0.2.2's agent loop
  // registers the `provider`/`model` variables from the step's model
  // selection), and renderPrompt performs the {{variable}} interpolation
  // (plan §9/§17: no unresolved variable may survive in the final
  // model-facing text).
  const { Context: RealContext } = await import('@deepseek-ai/cordis')
  const { default: SystemPrompt, renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const ctx = new RealContext()
  t.onTestFinished(async () => { await ctx.fiber.dispose() })
  // DSH 0.3.0's SystemPrompt injects `sessionProjections` (section admissions).
  ctx.provide('sessionProjections', {
    register: async () => ({ key: 'systemSections', stateOf: () => undefined }),
  } as never)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '' })
  const systemPrompt = ctx.get('systemPrompt') as unknown as {
    section(section: Parameters<SystemPromptLike['section']>[0]): () => void
    variable(name: string, provider: () => string | undefined): () => void
    assemble(): Promise<Parameters<typeof renderPrompt>[0]>
  }

  // The loop's own variable providers: evaluated per assembly, so a live
  // Agent model switch reaches the next rendering with no listener.
  const route = { provider: 'openai-codex', model: 'gpt-5.6' }
  systemPrompt.variable('provider', () => route.provider)
  systemPrompt.variable('model', () => route.model)
  const state: GitAttributionState = { mode: 'off' }
  const dispose = installGitAttributionPrompt(systemPrompt as unknown as SystemPromptLike, state)

  const render = async (): Promise<string> => systemPrompt.assemble().then(renderPrompt)

  assert.ok(!(await render()).includes(OFFICIAL_TRAILER))
  state.mode = 'product'
  const product = await render()
  assert.equal(product.split(OFFICIAL_TRAILER).length - 1, 1)
  assert.doesNotMatch(product, /Assisted-By|\{\{provider\}\}|\{\{model\}\}/u)
  state.mode = 'product-model'
  const first = await render()
  assert.ok(first.includes('Assisted-By: openai-codex/gpt-5.6'), `real service + real variables:\n${first}`)
  assert.ok(first.includes(OFFICIAL_TRAILER), 'the official trailer is in the final prompt')
  assert.ok(!first.includes('{{provider}}') && !first.includes('{{model}}'), 'no unresolved variable survives')

  // Model switch: the SAME registration renders the new route on the next
  // assembly (DSH's own variables; no listener, no re-registration).
  route.provider = 'deepseek-official'
  route.model = 'deepseek-v4'
  const second = await render()
  assert.ok(second.includes('Assisted-By: deepseek-official/deepseek-v4'), `the next assembly uses the new route:\n${second}`)
  state.mode = 'off'
  assert.ok(!(await render()).includes(OFFICIAL_TRAILER))
  state.mode = 'product-model'
  dispose()
  assert.ok(!(await render()).includes(OFFICIAL_TRAILER))
})

test('the `minimal` preset contract: a COMPLETE persona suppresses every TUI prompt policy, attribution included', async t => {
  // The shipped `minimal` preset declares its persona with `complete: true`
  // (a parity-gated mirror of the official DSH preset asset, so the semantics
  // are upstream-owned): the system-prompt service restores that section as
  // the SOLE prompt after the waterfall. Every TUI prompt policy — the
  // pre-existing progress / response-style / Focus sections AND the
  // attribution section — is therefore absent under `minimal`. This test
  // pins that contract with the REAL SystemPrompt + REAL dsh-persona, and
  // includes a positive control per section so it cannot pass vacuously.
  const { Context: RealContext } = await import('@deepseek-ai/cordis')
  const { default: SystemPrompt, renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const { apply: applyPersona } = await import('@deepseek-ai/dsh-persona')

  const renderWithPersona = async (persona: { prefix: string, complete: boolean }, displayPreset: DisplayState['preset']): Promise<string> => {
    const ctx = new RealContext()
    t.onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('sessionProjections', {
      register: async () => ({ key: 'systemSections', stateOf: () => undefined }),
    } as never)
    await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '' })
    const systemPrompt = ctx.get('systemPrompt') as unknown as {
      assemble(options?: unknown): Promise<Parameters<typeof renderPrompt>[0]>
    }
    const scopeKey = {}
    const scoped = createScope(ctx, scopeKey)
    // The minimal preset's persona row, mounted in an agent scope exactly as
    // the preset composition does.
    await scoped.ctx.plugin({
      name: 'persona',
      inject: ['systemPrompt'],
      apply: (c: never) => applyPersona(c, { ...persona, includeRuntimeContext: false }),
    })
    const display: DisplayState = { preset: displayPreset }
    const scopedPrompt = scoped.ctx.get('systemPrompt') as unknown as SystemPromptLike
    installGitAttributionPrompt(scopedPrompt, { mode: 'product' })
    installProgressUpdatesPrompt(scopedPrompt, display, { mode: 'frequent' })
    installResponseStylePrompt(scopedPrompt, { style: 'concise' })
    // Production composition installs Focus whenever a display state exists.
    installFocusPrompt(scopedPrompt, display)
    return renderPrompt(await systemPrompt.assemble({ scope: scopeKey }))
  }
  const MINIMAL_PERSONA = { prefix: 'You are a helpful software engineer assistant.', complete: true }
  const OPEN_PERSONA = { prefix: 'You are a helpful software engineer assistant.', complete: false }

  // minimal (complete persona): the persona IS the whole prompt — attribution
  // plus BOTH pre-existing policies are gone.
  const minimal = await renderWithPersona(MINIMAL_PERSONA, 'full')
  assert.ok(minimal.includes('You are a helpful software engineer assistant.'), `the persona is the prompt:\n${minimal}`)
  assert.ok(!minimal.includes(OFFICIAL_TRAILER), 'no attribution guidance reaches a complete-persona preset')
  assert.ok(!minimal.includes('# Progress updates'), 'the pre-existing progress policy is suppressed identically')
  assert.ok(!minimal.includes('# Response style'), 'the pre-existing response-style policy is suppressed identically')
  // Focus needs its own render: its text is non-empty only while the display
  // preset IS focus (and the progress policy is empty then by its own rule).
  const minimalFocus = await renderWithPersona(MINIMAL_PERSONA, 'focus')
  assert.ok(!minimalFocus.includes('# Focus mode'), 'the pre-existing Focus policy is suppressed identically')

  // Positive controls: every one of those sections DOES render under a
  // non-complete persona, so the assertions above are about `complete` and
  // cannot pass because a section silently failed to register.
  const open = await renderWithPersona(OPEN_PERSONA, 'full')
  assert.ok(open.includes(OFFICIAL_TRAILER), `attribution renders without a complete persona:\n${open}`)
  assert.ok(open.includes('# Progress updates'), 'the progress policy renders too')
  assert.ok(open.includes('# Response style'), 'the response-style policy renders too')
  const openFocus = await renderWithPersona(OPEN_PERSONA, 'focus')
  assert.ok(openFocus.includes('# Focus mode'), `the Focus policy renders too:\n${openFocus}`)
})
