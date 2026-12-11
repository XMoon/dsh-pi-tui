/**
 * The official `/goal` command reaches the mounted Goal Dock.
 *
 * `PRODUCTION PREREQUISITES REPRODUCED`: the installed DSH rc.3 base /
 * `dsh-goal` / `dsh-command-goal` family, the shipped `standard` preset, the
 * official profile/patch reader and `boot()` Loader, the production TUI runner
 * mounted on the SAME Context, and the existing Direct status owner that folds
 * `goal/change` into the dock's single goal line.
 * `TEST STAND-INS`: the temporary profile/installation/home roots, a scripted
 * deterministic LLM transport and the VirtualTerminal.
 * `DELIBERATELY ABSENT`: the user's real DSH_HOME/credentials, network model
 * calls and a physical terminal.
 *
 * Evidence tier: Direct L6 application composition. The goal's durable
 * authority is the official `goal/change` event; the dock is its presentation.
 *
 * @module @xmoon76/dsh-pi-tui/goal-command-dock.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { startS4D3Application, type S4D3Application } from '../support/application-fixture.ts'
import { skippedInstallationReason } from '../support/optional-bundle-fixture.ts'

// The provisioned official DSH rc.3 base installation is the production
// prerequisite of every case here: without it the shared fixture reports
// BLOCKED_ENV, and the case is SKIPPED — never recorded as an L6 pass.
const skip = skippedInstallationReason([])

const OBJECTIVE = '完成 FR8 目标 🎯 并核查 long objective text 在短终端上仍保留完整的尾部标记 GOAL_TAIL_END_XYZ'
const EDITED = '改为新的目标 🚀 edited objective tail EDIT_TAIL_END'

class BasicAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ready' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ready' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface GoalChange {
  readonly operation: string
  readonly goal?: { readonly phase: string; readonly objective: string; readonly revision: number; readonly id: string }
}

/** The dock's single goal line, or undefined when no goal is displayed. */
function goalLine(view: string): string | undefined {
  return view.split('\n').map(line => line.trimEnd()).find(line => /(^|\s)goal\s+(●|‖|◌)\s/u.test(line))
}

function durableGoalChanges(agent: Agent): readonly GoalChange[] {
  return (agent.session.snapshotEvents() as readonly { type: string; data: unknown }[])
    .filter(event => event.type === 'goal/change')
    .map(event => event.data as GoalChange)
}

async function typeLine(app: S4D3Application, line: string): Promise<void> {
  for (const character of line) app.vt.sendInput(character)
  await app.vt.waitForRender()
  app.vt.sendInput('\r')
}

test('the official /goal create, pause, edit and clear each reach the current Dock as the durable goal/change fact', { skip: skip !== undefined, timeout: 90_000 }, async t => {
  const adapter = new BasicAdapter()
  const app = await startS4D3Application({ after: t.onTestFinished }, {
    bundles: [],
    presets: true,
    // A wide terminal so the dock line's own width budget never clips the
    // objective: the assertions below are about the FACT, not about fitting.
    columns: 160,
    config: { fullscreen: 'on' },
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: host => { host.ctx.llm.registerAdapter(['scripted'], adapter) },
  })
  const agent = await app.submitFirstPrompt('Track an objective in this session')
  assert.equal(goalLine(app.view()), undefined, 'a fresh Session shows no goal line')

  // Drive the real create on a narrow terminal, then recover the whole
  // authoritative objective by resizing the same mounted surface.
  await app.waitFor(() => agent.status === 'idle', 'the opening turn settles')
  app.vt.resize(60, 40)
  await app.vt.waitForRender()
  await typeLine(app, `/goal ${OBJECTIVE}`)
  await app.waitFor(() => goalLine(app.view())?.startsWith('goal ● 完成 FR8 目标') === true, 'the narrow Dock paints the official goal')
  const created = durableGoalChanges(agent).at(-1)
  assert.equal(created?.operation, 'create')
  assert.equal(created?.goal?.objective, OBJECTIVE)
  assert.ok(goalLine(app.view())?.endsWith('…'), 'the narrow Dock clips at the terminal sink')
  app.vt.resize(200, 40)
  await app.waitFor(() => goalLine(app.view()) === `goal ● ${OBJECTIVE}`, 'the wide Dock restores the entire goal')

  // ── pause ─────────────────────────────────────────────────────────────────
  await typeLine(app, '/goal pause')
  await app.waitFor(() => goalLine(app.view()) === `goal ‖ ${OBJECTIVE}`, 'the Dock paints the paused mark')
  const paused = durableGoalChanges(agent).at(-1)
  assert.equal(paused?.operation, 'pause', 'the official /goal pause is durable')
  assert.equal(paused?.goal?.phase, 'paused')

  // ── edit ──────────────────────────────────────────────────────────────────
  await typeLine(app, `/goal edit ${EDITED}`)
  await app.waitFor(() => goalLine(app.view()) === `goal ‖ ${EDITED}`, 'the Dock follows the edited objective')
  const edited = durableGoalChanges(agent).at(-1)
  assert.equal(edited?.operation, 'edit', 'the official /goal edit is durable')
  assert.equal(edited?.goal?.objective, EDITED)

  // ── clear ─────────────────────────────────────────────────────────────────
  // The cleared tombstone is the durable fact; the SAME frame must stop
  // painting the retired goal without waiting for an unrelated status event.
  await typeLine(app, '/goal clear')
  await app.waitFor(() => goalLine(app.view()) === undefined && app.view().includes('Goal cleared.'), 'the clear settles and retires the Dock')
  const cleared = durableGoalChanges(agent).at(-1)
  assert.equal(cleared?.operation, 'clear', 'the official /goal clear is durable')

  assert.equal(app.agent(), agent, 'every command ran on the same live Session')
})

test('a completed goal hides the Dock badge while the durable record stays', { skip: skip !== undefined, timeout: 90_000 }, async t => {
  const adapter = new BasicAdapter()
  const app = await startS4D3Application({ after: t.onTestFinished }, {
    bundles: [],
    presets: true,
    columns: 160,
    config: { fullscreen: 'on' },
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: host => { host.ctx.llm.registerAdapter(['scripted'], adapter) },
  })
  const agent = await app.submitFirstPrompt('Complete an objective')
  await app.waitFor(() => agent.status === 'idle', 'the opening turn settles')
  await typeLine(app, `/goal ${OBJECTIVE}`)
  await app.waitFor(() => goalLine(app.view()) !== undefined, 'the Dock paints the active goal')

  // The official goal service owns completion; drive it through the real
  // service the user's Session uses (no test-side session write).
  const goals = app.host.ctx.get('goals') as {
    complete(agent: Agent, ref: { readonly id: string; readonly revision: number }): unknown
  }
  const latest = durableGoalChanges(agent).at(-1)!
  goals.complete(agent, { id: latest.goal!.id, revision: latest.goal!.revision })
  await app.waitFor(() => goalLine(app.view()) === undefined, 'a completed goal hides the Dock badge')
  assert.equal(durableGoalChanges(agent).at(-1)?.goal?.phase, 'complete', 'the completion is the durable official fact')
  assert.equal(app.agent(), agent, 'the Dock kept the same Session')
})
