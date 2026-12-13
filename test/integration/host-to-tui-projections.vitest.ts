/**
 * S4-D3 B09/B10/B11 — the OFFICIAL rc.2 projection/workflow results in the
 * MOUNTED PiTui application (D3-5).
 *
 * `PRODUCTION PREREQUISITES REPRODUCED`: the published rc.2 Optional bundle
 * packages + dsh-base family, the official profile/patch reader and `boot()`
 * Loader, the real Agent/Session/title/Skill/workflow/tool services, the
 * production TUI runner mounted on the SAME Context, and the existing title,
 * `/skill` and transcript/Activity consumers.
 * `TEST STAND-INS`: the temporary profile/installation/home roots, a scripted
 * deterministic LLM transport and the VirtualTerminal.
 * `DELIBERATELY ABSENT`: the user's real DSH_HOME/credentials, network
 * installs, a physical terminal/GUI and any TUI screen row this fixture does
 * not mount.
 * @module @xmoon76/dsh-pi-tui/host-to-tui-projections.test
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'vitest'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { readSurfaceCatalog } from '../../src/runtime/direct/surface-catalog.ts'
import {
  skippedInstallationReason,
  type OptionalBundleId,
} from '../support/optional-bundle-fixture.ts'
import { startS4D3Application, type S4D3Application } from '../support/application-fixture.ts'

const B09 = '@deepseek-ai/dsh-experimental-session-titles-bundle' satisfies OptionalBundleId
const B10 = '@deepseek-ai/dsh-experimental-badge-skill-bundle' satisfies OptionalBundleId
const B11 = '@deepseek-ai/dsh-experimental-ralph-bundle' satisfies OptionalBundleId

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

interface ToolScript {
  readonly kind: 'tool'
  readonly name: string
  readonly arguments: string
  readonly callId: string
}
type Script = ToolScript | { readonly kind: 'text'; readonly text: string }

class ScriptedAdapter extends LlmAdapter {
  readonly scripts: Script[] = []
  readonly titleResponses: string[] = []
  readonly titleRequests: string[] = []
  readonly roundScripts: Script[] = []
  readonly roundRequests: string[] = []
  titleHeld = false
  holdTitle: Promise<void> | undefined
  releaseTitle: (() => void) | undefined
  holdRound: Promise<void> | undefined
  releaseRound: (() => void) | undefined
  roundHeld = false

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    const system = options.system ?? ''
    const messages = JSON.stringify(options.messages)
    if (system.includes('Create a concise title')) {
      this.titleRequests.push(messages)
      const response = this.titleResponses.shift() ?? 'Generated Title'
      if (this.holdTitle !== undefined) {
        const hold = this.holdTitle
        this.holdTitle = undefined
        this.titleHeld = true
        try {
          await Promise.race([
          hold,
          new Promise<never>((_resolve, reject) => {
            const signal = options.signal
            if (signal === undefined) return
            if (signal.aborted) reject(new Error('title aborted'))
            else signal.addEventListener('abort', () => reject(new Error('title aborted')), { once: true })
          }),
          ])
        } finally {
          this.titleHeld = false
        }
      }
      options.signal?.throwIfAborted()
      yield* textChunks(response)
      return
    }
    // The CHILD prompt carries the immutable objective; the parent system
    // prompt only mentions the tool description ("Ralph round"), so that
    // phrase alone cannot distinguish the two calls.
    const isRound = messages.includes('Immutable objective:')
    if (isRound) this.roundRequests.push(messages)
    if (isRound && this.holdRound !== undefined) {
      const hold = this.holdRound
      this.holdRound = undefined
      this.roundHeld = true
      try {
        await Promise.race([
          hold,
          new Promise<never>((_resolve, reject) => {
            const signal = options.signal
            if (signal === undefined) return
            if (signal.aborted) reject(new Error('round aborted'))
            else signal.addEventListener('abort', () => reject(new Error('round aborted')), { once: true })
          }),
        ])
      } finally {
        // The abort path throws out of the generator: the observable hold flag
        // must clear on BOTH resolutions (teardown-safe).
        this.roundHeld = false
      }
      options.signal?.throwIfAborted()
    }
    const script = (isRound ? this.roundScripts : this.scripts).shift()
    if (script === undefined) {
      yield* textChunks('done')
      return
    }
    if (script.kind === 'text') {
      yield* textChunks(script.text)
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: script.callId as never,
      name: script.name,
      argumentsDelta: script.arguments,
    }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: script.callId as never, name: script.name, arguments: script.arguments },
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

function followup(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Submit through the PRODUCTION editor path (a `/new` session is bound to the
 *  editor's writer; a direct `agent.followup` bypasses that surface). */
async function submitPrompt(app: S4D3Application, text: string): Promise<void> {
  for (const character of text) app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes(`❯ ${text}`), 'the typed prompt is painted')
  app.vt.sendInput('\r')
}

function headerLine(app: S4D3Application): string {
  return app.view().split('\n')[0] ?? ''
}

/** Capture the production OSC 0 title sink (`process.stdout` + isTTY), the
 *  exact path `setTerminalTitle` uses. */
function captureOscTitles(t: { after(fn: () => void): void }): string[] {
  const writes: string[] = []
  const stdout = process.stdout as { isTTY?: boolean }
  const previousIsTTY = stdout.isTTY
  const previousWrite = process.stdout.write
  stdout.isTTY = true
  process.stdout.write = ((chunk: unknown) => { writes.push(String(chunk)); return true }) as typeof process.stdout.write
  t.after(() => {
    process.stdout.write = previousWrite
    stdout.isTTY = previousIsTTY
  })
  return writes
}

test('the real all-prompts title reaches the mounted TUI title/OSC, manual wins and a late A never paints B', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([B09])
  if (skip) t.skip(skip)
  const adapter = new ScriptedAdapter()
  const app = await startS4D3Application({ after: t.onTestFinished }, {
    bundles: [B09],
    presets: true,
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: host => { host.ctx.llm.registerAdapter(['scripted'], adapter) },
  })
  const titles = captureOscTitles({ after: t.onTestFinished })
  const titleService = app.host.ctx.get('sessionTitle') as {
    get(session: unknown): { title: string; source: { kind: string; provider?: string } } | undefined
  }

  adapter.scripts.push({ kind: 'text', text: 'Alpha work started.' })
  adapter.titleResponses.push('Alpha Project')
  const first = await app.submitFirstPrompt('Design the alpha project')
  await first.whenIdle()
  await app.waitFor(() => headerLine(app).includes('Alpha Project'), 'the generated title on the TUI header')
  assert.equal(titleService.get(first.session)?.source.provider, 'session-title-all-prompts-llm')
  assert.ok(titles.some(title => title.includes('\u001b]0;dsh · Alpha Project\u0007')),
    `the OSC 0 title projection is written: ${JSON.stringify(titles)}`)

  adapter.titleResponses.push('Beta Project')
  adapter.scripts.push({ kind: 'text', text: 'Beta work started.' })
  await submitPrompt(app, 'Change the project topic to beta')
  await app.waitFor(() => headerLine(app).includes('Beta Project'), 'the new provider title after a topic change')
  assert.equal(titleService.get(first.session)?.source.provider, 'session-title-all-prompts-llm')

  // Manual `/title` keeps the official user-source precedence across turns.
  for (const character of '/title Manual Title') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('❯ /title Manual Title'), 'the typed title command')
  app.vt.sendInput('\r')
  await app.waitFor(() => headerLine(app).includes('Manual Title'), 'the manual title on the TUI header')
  adapter.scripts.push({ kind: 'text', text: 'Acknowledged.' })
  followup(first, 'A follow-up acknowledgement')
  await app.waitFor(() => app.view().includes('Acknowledged.'), 'the later turn is painted')
  await first.whenIdle()
  assert.ok(headerLine(app).includes('Manual Title'), 'manual precedence after a later turn')
  assert.equal(titleService.get(first.session)?.source.kind, 'user')

  // LATE TITLE ISOLATION: a NEW session A2 starts a held automatic title
  // request; a later `/new` session B settles its own title before A2 releases.
  // B's painted title must not change.
  for (const character of '/new') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('❯ /new'), 'the typed new-session command')
  app.vt.sendInput('\r')
  await app.waitFor(() => app.agent() !== undefined && String(app.agent()!.session.id) !== String(first.session.id),
    'the production /new transition for A2')
  const held = app.requireAgent()
  const heldId = String(held.session.id)
  assert.notEqual(heldId, String(first.session.id), 'the first /new really created a separate session')
  adapter.titleResponses.length = 0
  adapter.titleResponses.push('Held Alpha Title')
  adapter.holdTitle = new Promise<void>(resolve => { adapter.releaseTitle = resolve })
  // A failed assertion must never strand the held title LLM stream; the
  // release is idempotent and runs on the success path too.
  t.onTestFinished(() => { adapter.releaseTitle?.() })
  adapter.scripts.push({ kind: 'text', text: 'Held alpha start.' })
  await submitPrompt(app, 'Hold this title request')
  await app.waitFor(() => app.view().includes('Held alpha start.'), 'the held session turn')
  await app.waitFor(() => adapter.titleHeld && adapter.titleRequests.some(messages => messages.includes('Hold this title request')),
    'the held title request')
  for (const character of '/new') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('❯ /new'), 'the typed replacement-session command')
  app.vt.sendInput('\r')
  await app.waitFor(() => app.agent() !== undefined && String(app.agent()!.session.id) !== heldId,
    'the second /new transition (different from the HELD session)')
  const replacement = app.requireAgent()
  assert.notEqual(String(replacement.session.id), heldId, 'B is not the held A2 session')
  assert.notEqual(String(replacement.session.id), String(first.session.id), 'B is a third, separate session')
  adapter.scripts.push({ kind: 'text', text: 'Beta work started.' })
  adapter.titleResponses.length = 0
  adapter.titleResponses.push('Replacement Title')
  await submitPrompt(app, 'Design the replacement')
  await app.waitFor(() => app.view().includes('Beta work started.'), 'the replacement session turn')
  await app.waitFor(() => headerLine(app).includes('Replacement Title'), "the replacement session's title")
  await app.waitFor(() => titleService.get(replacement.session)?.title === 'Replacement Title',
    "the replacement session's settled title")
  assert.notEqual(String(replacement.session.id), heldId)
  adapter.releaseTitle?.()
  await app.waitFor(() => !adapter.titleHeld, 'the old title request leaves its held stream')
  await held.whenIdle()
  await app.vt.waitForRender()
  assert.ok(headerLine(app).includes('Replacement Title'), 'the old session late title never paints the current session')
  assert.ok(!headerLine(app).includes('Held Alpha Title'))

  // OFF + restart: the official manager deselects B09 and a fresh boot falls
  // back to the base first-prompt provider; the old UI title is not cached.
  const disabled = await app.host.pluginManager.setBundleEnabled(B09, false) as { application: string }
  assert.equal(disabled.application, 'restart-required')
  const restarted = await app.restart(host => { host.ctx.llm.registerAdapter(['scripted'], adapter) })
  adapter.scripts.push({ kind: 'text', text: 'Base provider turn.' })
  adapter.titleResponses.length = 0
  adapter.titleResponses.push('Base Provider Title')
  const after = await restarted.submitFirstPrompt('Design the base provider session')
  await after.whenIdle()
  await restarted.waitFor(() => headerLine(restarted).includes('Base Provider Title'), 'the base provider title after restart')
  assert.ok(!headerLine(restarted).includes('Replacement Title'), 'the restarted TUI keeps no old title cache')
  const restartedTitle = restarted.host.ctx.get('sessionTitle') as {
    get(session: unknown): { title: string; source: { provider?: string } } | undefined
  }
  await restarted.waitFor(() => restartedTitle.get(after.session)?.title === 'Base Provider Title', 'the restarted title service')
  assert.notEqual(restartedTitle.get(after.session)?.source.provider, 'session-title-all-prompts-llm',
    'the disabled bundle no longer provides the all-prompts title route')
})

// ── B10 Badge Skill ────────────────────────────────────────────────────────

const BADGE_PREFIX = '/dsh-badg'

async function discoverBadge(app: S4D3Application): Promise<void> {
  for (const character of BADGE_PREFIX) app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes(BADGE_PREFIX), 'the typed skill prefix')
}

test('the real badge Skill provider reaches the /skill surface in a skills-capable preset', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([B10])
  if (skip) t.skip(skip)
  const adapter = new ScriptedAdapter()
  const app = await startS4D3Application({ after: t.onTestFinished }, {
    bundles: [B10],
    presets: true,
    presetId: 'standard',
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: host => { host.ctx.llm.registerAdapter(['scripted'], adapter) },
  })
  adapter.scripts.push({ kind: 'text', text: 'Standard session ready.' })
  const agent = await app.submitFirstPrompt('Start the standard session')
  await agent.whenIdle()
  assert.equal(app.host.hasTool('skill', agent), true, 'standard exposes the preset-scoped skill tool')
  await discoverBadge(app)
  await app.waitFor(() => app.view().includes('dsh-badge'), 'the real badge skill in slash completion')
  app.vt.sendInput('\x1b') // close completion; clear the prefix before the explicit invocation
  for (const _character of BADGE_PREFIX) app.vt.sendInput('\x7f')
  await app.waitFor(() => !app.view().includes(BADGE_PREFIX), 'the old skill prefix is cleared')

  // The Host skill body is loadable and the provider name is the real one
  // (never a Web 1017 model badge or a fabricated model tool).
  const skills = app.host.ctx.get('skills') as {
    get(name: string): Promise<{ content: string } | undefined>
    list(options?: { cwd?: string }): Promise<readonly { name: string; provider: string }[]>
  }
  const catalog = await skills.list({ cwd: join(app.host.root, 'work') })
  assert.equal(catalog.find(skill => skill.name === 'dsh-badge')?.provider, 'dsh-badge')
  assert.ok(((await skills.get('dsh-badge'))?.content.length ?? 0) > 0)

  // REAL USER PATH: `/skill dsh-badge` loads the official skill into the
  // CURRENT Session; the command card and the rendered Context injection are
  // both visible, and the durable event is the skill-invocation user message.
  for (const character of '/skill dsh-badge') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('❯ /skill dsh-badge'), 'the typed skill command')
  app.vt.sendInput('\r')
  await agent.whenIdle()
  await app.waitFor(() => (agent.session.snapshotEvents() as readonly { readonly type?: string; readonly data?: unknown }[])
    .some(event => event.type === 'user/message'
      && (event.data as { source?: { kind?: string; name?: string } }).source?.kind === 'skill-invocation'
      && (event.data as { source?: { name?: string } }).source?.name === 'dsh-badge'), 'the committed skill invocation')
  const skillEvent = (agent.session.snapshotEvents() as readonly { readonly type?: string; readonly data?: unknown }[])
    .find(event => event.type === 'user/message'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'skill-invocation')
  assert.ok(skillEvent !== undefined, 'the skill load is a durable user/message in the current Session')
  const skillData = skillEvent!.data as { source?: { name?: string; form?: string }; content?: readonly { text?: string }[] }
  assert.equal(skillData.source?.name, 'dsh-badge')
  assert.equal(skillData.source?.form, 'instructions')
  const skillText = (skillData.content ?? []).map(block => block.text ?? '').join('')
  assert.match(skillText, /<skill_content name="dsh-badge">/u)
  assert.match(skillText, /powered by dsh/u)

  // Disable + restart removes the provider and the `/skill` entry.
  const disabled = await app.host.pluginManager.setBundleEnabled(B10, false) as { application: string }
  assert.equal(disabled.application, 'restart-required')
  const restarted = await app.restart(host => { host.ctx.llm.registerAdapter(['scripted'], adapter) })
  adapter.scripts.push({ kind: 'text', text: 'Restarted session.' })
  const after = await restarted.submitFirstPrompt('Start after the restart')
  await after.whenIdle()
  await discoverBadge(restarted)
  // Check the actual catalog after restart, not an arbitrary interval before
  // completion might have populated its candidates.
  const catalogAfter = await readSurfaceCatalog(after as never, new AbortController().signal, restarted.host.ctx as never)
  assert.ok(!catalogAfter.skills.some(skill => skill.name === 'dsh-badge'))
  await restarted.vt.waitForRender()
  assert.doesNotMatch(restarted.view(), /dsh-badge/u, 'the disabled bundle no longer contributes the skill')
})

test('the minimal preset never gains a model skill tool (the human /skill surface stays provider-backed)', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([B10])
  if (skip) t.skip(skip)
  const adapter = new ScriptedAdapter()
  const app = await startS4D3Application({ after: t.onTestFinished }, {
    bundles: [B10],
    presets: true,
    presetId: 'minimal',
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: host => { host.ctx.llm.registerAdapter(['scripted'], adapter) },
  })
  adapter.scripts.push({ kind: 'text', text: 'Minimal session ready.' })
  const agent = await app.submitFirstPrompt('Start the minimal session')
  await agent.whenIdle()
  assert.equal(app.host.hasTool('skill', agent), false, 'minimal declares no model skill tool')
  assert.equal(app.host.hasTool('skill', undefined), false, 'B10 is a provider, not a global model tool')
  // Human slash completion is independent of the model's tool roster.
  await discoverBadge(app)
  await app.waitFor(() => app.view().includes('dsh-badge'), 'the provider-backed human skill completion')
  // PTC is independently supported: use its actual scoped preset and human catalog.
  const ptc = await app.host.createAgent('optional-badge-ptc' as never, { cwd: join(app.host.root, 'work') })
  const presets = app.host.ctx.get('agentPresets') as { select(agent: unknown, preset: string): Promise<unknown> }
  await presets.select(ptc, 'ptc')
  assert.equal(app.host.hasTool('skill', ptc), true)
  const catalog = await readSurfaceCatalog(ptc as never, new AbortController().signal, app.host.ctx as never)
  assert.ok(catalog.skills.some(skill => skill.name === 'dsh-badge'))
})

// ── B11 Ralph ──────────────────────────────────────────────────────────────

/** The exact durable tool result of one call id (never prompt text). */
function toolResultOf(agent: Agent, callId: string): string | undefined {
  for (const event of agent.session.snapshotEvents() as readonly { readonly type?: string; data?: unknown }[]) {
    if (event.type !== 'tool/result') continue
    const message = (event.data as { message?: { toolCallId?: unknown; content?: readonly { text?: string }[] } }).message
    if (String(message?.toolCallId) !== callId) continue
    return (message?.content ?? []).map(block => block.text ?? '').join('')
  }
  return undefined
}

function ralphReport(summary: string): Script {
  const report = JSON.stringify({
    status: 'complete',
    summary,
    evidence: ['the fresh child produced a structured report'],
    nextSteps: [],
    blocker: '',
  })
  return {
    kind: 'tool',
    name: 'structured_output',
    callId: `s4d3-b11-structured-${summary.replace(/\W+/gu, '-')}`,
    arguments: report,
  }
}

test('a real bounded Ralph round reaches the transcript/Activity UI as a foreground tool without a Job', { timeout: 180_000 }, async t => {
  const skip = skippedInstallationReason([B11])
  if (skip) t.skip(skip)
  const adapter = new ScriptedAdapter()
  const app = await startS4D3Application({ after: t.onTestFinished }, {
    bundles: [B11],
    presets: true,
    config: { displayPreset: 'full' },
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: host => { host.ctx.llm.registerAdapter(['scripted'], adapter) },
  })
  const workflowEvents: string[] = []
  app.host.ctx.on('workflow/start' as never, (() => { workflowEvents.push('start') }) as never)
  app.host.ctx.on('workflow/end' as never, (() => { workflowEvents.push('end') }) as never)

  adapter.roundScripts.push(ralphReport('one bounded round completed'))
  adapter.holdRound = new Promise<void>(resolve => { adapter.releaseRound = resolve })
  t.onTestFinished(() => { adapter.releaseRound?.() })
  adapter.scripts.push(
    { kind: 'tool', name: 'ralph', callId: 's4d3-b11-run', arguments: JSON.stringify({ objective: 'Report one completed round', maxRounds: 1 }) },
    { kind: 'text', text: 'Ralph completed.' },
  )
  const agent = await app.submitFirstPrompt('Run one bounded Ralph iteration')
  await app.waitFor(() => adapter.roundRequests.length === 1 && adapter.roundHeld, 'the positive child round is held')
  // The existing Activity surface during the real foreground run: the Tool
  // card is running and the generic Working activity is painted, both bound
  // to this exact ralph invocation.
  assert.match(app.view(), /ralph · Report one completed round \[running\]/u)
  assert.match(app.view(), /Working\.\.\./u)
  adapter.releaseRound?.()
  await agent.whenIdle()
  await app.waitFor(() => app.view().includes('ralph'), 'the real ralph Tool card')
  await app.waitFor(() => /Ralph worker reported completion after 1 round/iu.test(app.view()), 'the real ralph result')
  assert.match(app.view(), /ralph · Report one completed round \[ok\]/u, 'the same Tool/Activity card settles ok')
  assert.doesNotMatch(app.view(), /Working\.\.\./u, 'the Working activity settles with the run')
  app.vt.sendInput('\x0f')
  await app.waitFor(() => app.view().includes('one bounded round completed'), 'the expanded structured report')
  assert.deepEqual(workflowEvents, ['start', 'end'], 'the official workflow activity pair settled exactly once')
  assert.equal(adapter.roundRequests.length, 1, 'maxRounds:1 executed exactly one bounded child round')
  // Foreground fact, not a fabricated Job row.
  const jobs = app.host.ctx.get('jobs') as { list(caller?: unknown): readonly unknown[] } | undefined
  assert.equal(jobs?.list(agent.session.id).length ?? 0, 0, 'ralph is a foreground tool and creates no Job')

  // CANCELLED RUN: the in-flight child is abandoned through the real run
  // abort; the transcript shows an error result, workflow/end settles once,
  // and no orphan Agent survives.
  adapter.holdRound = new Promise<void>(resolve => { adapter.releaseRound = resolve })
  // A failed assertion must not strand the held child; the release is
  // idempotent and the abort race below also settles it.
  t.onTestFinished(() => { adapter.releaseRound?.() })
  adapter.scripts.push(
    { kind: 'tool', name: 'ralph', callId: 's4d3-b11-cancel', arguments: JSON.stringify({ objective: 'Hold then cancel', maxRounds: 1 }) },
    { kind: 'text', text: 'Cancelled run settled.' },
  )
  await submitPrompt(app, 'Run a cancellable Ralph iteration')
  await app.waitFor(() => adapter.roundRequests.length === 2 && adapter.roundHeld,
    'the child round is actually held before the cancel')
  app.vt.sendInput('\x1b') // the mounted runner's real single-Esc cancel
  await app.waitFor(() => !adapter.roundHeld, 'the abort releases the held child stream')
  adapter.releaseRound?.()
  await app.waitFor(() => workflowEvents.filter(event => event === 'end').length === 2,
    'the cancelled run settles its workflow/end exactly once')
  const cancelled = toolResultOf(agent, 's4d3-b11-cancel')
  assert.ok(cancelled !== undefined, 'the exact ralph call settles as a tool result')
  assert.match(cancelled!.replace(/\s+/gu, ' '), /cancel|abort/iu,
    'the abort/cancel error belongs to the ralph TOOL RESULT, not the user prompt')
  await app.waitFor(() => /ralph · Hold then cancel \[error\]/u.test(app.view()),
    'the exact ralph Tool card paints its error status')
  assert.match(app.view(), /Interrupted/u, 'the generic Activity surface paints the interruption')
  assert.match(app.view(), /cancelled by user/u)
  // Honest boundary: ralph emits runtime workflow/start,end events, NOT the
  // durable `tool-workflow/*` run rows the Workflow run card consumes.
  assert.equal((agent.session.snapshotEvents() as readonly { readonly type?: string }[])
    .some(event => event.type === 'tool-workflow/run-start'), false,
  'ralph has no durable Workflow run card; its Activity is the generic Tool/Working/Interrupted surface')
  assert.ok(!app.view().includes('Cancelled run settled.'),
    'the aborted turn never runs the following model script')
  await agent.whenIdle()
  await app.waitFor(() => app.host.ctx.agents.list().length === 1, 'no orphan child Agent after the cancelled run')
  assert.deepEqual(workflowEvents, ['start', 'end', 'start', 'end'], 'each real workflow has exactly one terminal event')
  assert.ok(!app.view().includes('[job]'), 'no phantom Job row is painted for Ralph')
})
