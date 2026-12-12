import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { disposeContext, fakeSession, installVirtualProcessTerminal, makeHarness, mountRunner, sessionEvents } from '../support/runner-harness.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { waitForFrame } from '../support/frame-wait.ts'
import { composeAgent } from '../../src/index.ts'
import { FOCUS_MODE_PROMPT } from '../../src/domain/communication/focus.ts'
import type { DisplayState } from '../../src/domain/display/preset.ts'
import {
  DEFAULT_PROGRESS_UPDATES,
  DEFAULT_RESPONSE_STYLE,
  PROGRESS_UPDATES_SECTION_NAME,
  RESPONSE_STYLE_SECTION_NAME,
  parseProgressUpdates,
  parseResponseStyle,
  type ProgressUpdatesState,
  type ResponseStyleState,
} from '../../src/domain/communication/policy.ts'
import { installProgressUpdatesPrompt, installResponseStylePrompt, type SystemPromptLike } from '../../src/app/direct/system-prompt.ts'

function promptRegistry() {
  const sections = new Map<string, Parameters<SystemPromptLike['section']>[0]>()
  const systemPrompt: SystemPromptLike = {
    section(section) {
      assert.equal(sections.has(section.name), false, 'sections register once')
      sections.set(section.name, section)
      return () => { sections.delete(section.name) }
    },
  }
  const text = (name: string): string => {
    const section = sections.get(name)!
    return typeof section.text === 'function' ? section.text({}) : section.text
  }
  return { sections, systemPrompt, text }
}

function communicationRegistry(display: DisplayState = { preset: 'full' }) {
  const registry = promptRegistry()
  const progressUpdatesState: ProgressUpdatesState = { mode: DEFAULT_PROGRESS_UPDATES }
  const responseStyleState: ResponseStyleState = { style: DEFAULT_RESPONSE_STYLE }
  const disposeProgress = installProgressUpdatesPrompt(registry.systemPrompt, display, progressUpdatesState)
  const disposeResponse = installResponseStylePrompt(registry.systemPrompt, responseStyleState)
  return {
    registry,
    display,
    progressUpdatesState,
    responseStyleState,
    gitAttributionState: { mode: 'off' },
    progress: () => registry.text(PROGRESS_UPDATES_SECTION_NAME),
    response: () => registry.text(RESPONSE_STYLE_SECTION_NAME),
    dispose: () => { disposeProgress(); disposeResponse() },
  }
}

/**
 * M6 PR-C C2: the production policy is FROZEN per Turn — the section text
 * exists only inside an eligible Turn, and the Focus bit is frozen at
 * `turn/start`. The production-runner phases emit the OFFICIAL Session
 * boundaries around their assertions instead of fabricating an always-active
 * Turn.
 */
function turnBoundaries(ctx: Context, session: unknown): { start(): void; end(): void } {
  let turn = 0
  return {
    start: () => {
      turn += 1
      ctx.emit('session/event', session as never, {
        type: 'turn/start', seq: turn, time: Date.now(),
        data: { turn },
      } as never)
    },
    end: () => {
      ctx.emit('session/event', session as never, {
        type: 'turn/end', seq: turn, time: Date.now(),
        data: { turn, reason: { kind: 'completed' } },
      } as never)
    },
  }
}

test('parsers accept only the exact values and default missing/invalid settings', () => {
  assert.equal(DEFAULT_PROGRESS_UPDATES, 'milestones')
  assert.equal(DEFAULT_RESPONSE_STYLE, 'default')
  for (const mode of ['off', 'milestones', 'frequent']) assert.equal(parseProgressUpdates(mode), mode)
  for (const value of [undefined, null, '', 'checkpoint', 'Milestones', 1, {}]) assert.equal(parseProgressUpdates(value), 'milestones')
  for (const style of ['default', 'concise', 'explanatory']) assert.equal(parseResponseStyle(style), style)
  for (const value of [undefined, null, '', 'none', 'Default', 1, {}]) assert.equal(parseResponseStyle(value), 'default')
})

test('Milestones owns phase boundaries, not newly established findings', () => {
  const t = communicationRegistry()
  assert.match(t.progress(), /# Progress updates: Milestones/)
  assert.match(t.progress(), /Do not report a partial finding merely because it was just discovered/)
  assert.match(t.progress(), /coherent phase/)
  assert.match(t.progress(), /substantial phase has completed/)
  assert.match(t.progress(), /direction materially changes/)
  assert.match(t.progress(), /required user input/)
  assert.match(t.progress(), /continue working instead of reporting that partial conclusion/)
  assert.match(t.progress(), /do not add a mandatory preamble before the first tool call/)
  // The old Checkpoint rule — "an important finding is established" —
  // authorized a checkpoint for a partial finding while the same
  // investigation continues. Milestones must never reintroduce it.
  assert.doesNotMatch(t.progress(), /important finding/)
  assert.doesNotMatch(t.progress(), /as findings emerge|findings become established/)
  t.dispose()
})

test('Frequent deliberately allows the active updates Milestones suppresses', () => {
  const t = communicationRegistry()
  t.progressUpdatesState.mode = 'frequent'
  assert.match(t.progress(), /# Progress updates: Frequent/)
  assert.match(t.progress(), /longer or multi-step/)
  assert.match(t.progress(), /meaningful findings become established/)
  assert.match(t.progress(), /what was established/)
  assert.match(t.progress(), /what you are doing next/)
  assert.match(t.progress(), /Group related actions/)
  // Frequency stays semantic — no mechanical cadence rule.
  assert.doesNotMatch(t.progress(), /every \d|timer|token count/)
  t.dispose()
})

test('Off actively suppresses progress narration instead of an empty section', () => {
  const t = communicationRegistry()
  t.progressUpdatesState.mode = 'off'
  assert.match(t.progress(), /# Progress updates: Off/)
  assert.match(t.progress(), /Do not provide progress narration while working/)
  assert.match(t.progress(), /required user input or a blocker/)
  t.dispose()
})

test('Concise owns visible-answer density, never work-progress cadence', () => {
  const t = communicationRegistry()
  t.responseStyleState.style = 'concise'
  const concise = t.response()
  assert.match(concise, /# Response style: Concise/)
  assert.match(concise, /compact and result-first/)
  assert.match(concise, /Avoid unnecessary preambles, restating the request/)
  assert.match(concise, /information needed for correctness, decisions, blockers, and user action/)
  assert.match(concise, /fuller detail when the user explicitly asks for it/)
  // The axes must not drift together again.
  assert.doesNotMatch(concise, /during work|progress update|milestone|tool call/)
  t.dispose()
})

test('Explanatory owns rationale depth, never work-progress cadence', () => {
  const t = communicationRegistry()
  t.responseStyleState.style = 'explanatory'
  const explanatory = t.response()
  assert.match(explanatory, /# Response style: Explanatory/)
  assert.match(explanatory, /rationale, architecture, non-obvious behavior, and tradeoffs/)
  assert.match(explanatory, /explain why it was not chosen/)
  assert.match(explanatory, /explanations of why, constraints, and decisions/)
  assert.doesNotMatch(explanatory, /during work|progress update|milestone|tool call/)
  t.dispose()
})

test('Default response style adds no answer-style guidance', () => {
  const t = communicationRegistry()
  assert.equal(t.response(), '')
  t.dispose()
})

test('Focus prompt states the surface fact without owning cadence or style preferences', () => {
  assert.match(FOCUS_MODE_PROMPT, /Progress-only intermediate assistant messages cannot reach the user on this surface, so continue working instead of generating them/)
  assert.match(FOCUS_MODE_PROMPT, /Intermediate assistant text is not visible/)
  assert.match(FOCUS_MODE_PROMPT, /Make the question self-contained/)
  assert.match(FOCUS_MODE_PROMPT, /Continue useful work while independent background work runs/)
  assert.match(FOCUS_MODE_PROMPT, /required background result is unresolved/)
  // Focus owns surface visibility only — no cadence or style vocabulary.
  assert.doesNotMatch(FOCUS_MODE_PROMPT, /milestone|frequent|concise|explanatory|response style/)
})

for (const withRoster of [false, true]) {
  test(`composition reads persisted settings on first assembly (roster=${withRoster})`, async () => {
      const registry = promptRegistry()
      let mounted = false
      const presets = {
        resolve: async () => ({ id: 'standard' }),
        mount: async () => { mounted = true },
      }
      const ctx = { get: () => withRoster ? presets : undefined }
      const agentCtx = {
        get: () => {
          assert.equal(mounted, withRoster, 'prompt installs after preset mount')
          return registry.systemPrompt
        },
        on: () => () => {},
      }
      const display: DisplayState = { preset: 'focus' }
      const progressUpdatesState: ProgressUpdatesState = { mode: parseProgressUpdates('frequent') }
      const responseStyleState: ResponseStyleState = { style: parseResponseStyle('explanatory') }
      const agent = {} as never
      let installedAgent: unknown
      const composition = await composeAgent(ctx as never, (_ctx, received) => { installedAgent = received }, undefined, display, undefined, progressUpdatesState, responseStyleState)
      await composition.setup(agentCtx as never, agent)
      assert.equal(installedAgent, agent)
      assert.equal(registry.text('tui:progress-updates'), '', 'Focus suppresses the progress section')
      assert.match(registry.text('tui:response-style'), /# Response style: Explanatory/)
      assert.equal(registry.text('tui:focus-mode'), FOCUS_MODE_PROMPT)
      // The plan §12 scenario: full -> frequent/explanatory, into Focus, back out.
      display.preset = 'full'
      assert.match(registry.text('tui:progress-updates'), /# Progress updates: Frequent/)
      for (const mode of ['milestones', 'off'] as const) {
        progressUpdatesState.mode = mode
        assert.equal(display.preset, 'full')
        assert.match(registry.text('tui:progress-updates'), new RegExp(`# Progress updates: ${mode === 'off' ? 'Off' : 'Milestones'}`))
        assert.match(registry.text('tui:response-style'), /# Response style: Explanatory/)
      }
      progressUpdatesState.mode = 'frequent'
      for (const preset of ['compact', 'focus', 'full'] as const) {
        display.preset = preset
        assert.equal(progressUpdatesState.mode, 'frequent', 'display changes never mutate the saved cadence')
        assert.equal(registry.text('tui:focus-mode'), preset === 'focus' ? FOCUS_MODE_PROMPT : '')
        if (preset === 'focus') assert.equal(registry.text('tui:progress-updates'), '')
        else assert.match(registry.text('tui:progress-updates'), /# Progress updates: Frequent/)
      }
      assert.equal(registry.sections.size, 3)
    })
}

test('plain composeAgent callers without communication states install no communication sections', async () => {
  const registry = promptRegistry()
  const ctx = { get: () => undefined }
  const agentCtx = { get: () => registry.systemPrompt, on: () => () => {} }
  const composition = await composeAgent(ctx as never, () => {}, undefined, { preset: 'full' })
  await composition.setup(agentCtx as never, {} as never)
  assert.equal(registry.sections.has('tui:progress-updates'), false)
  assert.equal(registry.sections.has('tui:response-style'), false)
  assert.ok(registry.sections.has('tui:focus-mode'), 'the Focus section still installs')
})

test('persisted settings, both workspace commits and Focus reach the same live prompt providers', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-pi-tui-r1-prompt-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(120, 40)
  life.defer(installVirtualProcessTerminal(vt))
  const session = fakeSession({
    id: 'c2-r1-prompt-session',
    header: { id: 'c2-r1-prompt-session', cwd: home, createdAt: 1_700_000_000_000, version: SESSION_FORMAT_VERSION },
    events: sessionEvents('c2-r1 prompt chain'),
  })
  const harness = makeHarness(home, session)
  const registry = promptRegistry()
  const agents = harness.agents as {
    resume(options: { setup?: (ctx: Context, agent: never) => unknown }): Promise<unknown>
  }
  const resume = agents.resume.bind(agents)
  const resumeSpy = vi.spyOn(agents, 'resume').mockImplementation((options: Parameters<typeof resume>[0]) => resume({
    ...options,
    setup: (ctx, agent) => {
      const get = vi.spyOn(ctx, 'get').mockImplementation(((name: string) => name === 'systemPrompt' ? registry.systemPrompt : undefined) as never)
      life.defer(() => { get.mockRestore() })
      return options.setup?.(ctx, agent)
    },
  }))
  life.defer(() => { resumeSpy.mockRestore() })
  // Both axes start from nondefault persisted choices.
  const doc: Record<string, unknown> = { progressUpdates: 'off', responseStyle: 'explanatory', customExtension: { keep: true } }
  const ctx = new Context()
  life.defer(() => disposeContext(ctx))
  let refs: Record<string, { get(): unknown }>
  let revision = 1
  ctx.provide('settings', {
    describe: () => [{ ns: 'pi-tui-preferences', value: Object.fromEntries(Object.entries(refs)
      .filter(([field, ref]) => field !== 'sessionId' && field !== 'startupStatusOutput' && typeof ref?.get === 'function')
      .map(([field, ref]) => [field, ref.get()])), user: { ...doc }, revision }],
    mutate: async (_ns: string, ops: readonly { op: string; path: readonly string[]; value?: unknown }[], expectedRevision: number) => {
      assert.equal(expectedRevision, revision)
      for (const op of ops) {
        if (op.op === 'set') doc[op.path[0]!] = op.value
        else delete doc[op.path[0]!]
      }
      revision += 1
    },
  } as never)
  const fiber = await mountRunner(ctx, home, harness, { sessionId: session.id }, {
    sessionId: session.id,
    progressUpdates: 'off',
    responseStyle: 'explanatory',
  }, undefined, undefined, config => {
    refs = config as typeof refs
    // Model the Loader publishing committed overrides to the SAME volatile
    // refs read by DirectTuiSettings, not an unrelated document mirror.
    for (const field of ['progressUpdates', 'responseStyle', 'displayPreset']) {
      const initial = refs[field]!.get()
      refs[field] = { get: () => Object.hasOwn(doc, field) ? doc[field] : initial }
    }
  })
  life.defer(() => fiber.dispose())
  const turns = turnBoundaries(ctx, session)
  turns.start()
  assert.match(registry.text('tui:response-style'), /# Response style: Explanatory/)
  assert.match(registry.text('tui:progress-updates'), /# Progress updates: Off/)

  // Drive the NEW workspace: Conversation -> Progress updates -> Response style,
  // confirming BOTH axes so each has its own joined proof (a shared-state
  // regression on one axis must fail on its own, not be masked by the other).
  const commands = harness.commands as { handler(name: string): (input: { rawInput: string }) => unknown }
  await commands.handler('settings')({ rawInput: '' })
  await vt.waitForRender()
  await selectSettingsCategory(vt, 'Conversation')
  vt.sendInput('\r') // L0 -> L1
  await vt.waitForRender()
  for (let step = 0; step < 3; step += 1) {
    vt.sendInput('\x1b[B') // -> Progress updates
    await vt.waitForRender()
  }
  vt.sendInput('\r') // open the choice
  await vt.waitForRender()
  for (let step = 0; step < 2; step += 1) {
    vt.sendInput('\x1b[B') // off -> milestones -> frequent
    await vt.waitForRender()
  }
  vt.sendInput('\r') // Confirm
  await waitForFrame(
    () => vt.getViewport().join('\n'),
    frame => /Status\s+Verified/u.test(frame),
    () => vt.waitForRender(),
    'the workspace commit never persisted its progress cadence',
  )
  assert.match(registry.text('tui:progress-updates'), /# Progress updates: Frequent/,
    'the ALREADY REGISTERED progress provider reads the workspace commit')
  assert.equal(doc.progressUpdates, 'frequent')
  assert.match(registry.text('tui:response-style'), /# Response style: Explanatory/,
    'the response axis retains its persisted choice')
  assert.equal(registry.sections.size, 4, 'no section was re-registered by the cadence commit')

  // The SECOND axis, confirmed from the same real workspace. After the settlement
  // the panel is at L2, so Esc returns to the Rows level first and only then does
  // Down move to the next row.
  vt.sendInput('\x1b') // settled Detail -> Rows
  await vt.waitForRender()
  vt.sendInput('\x1b[B') // Progress updates -> Response style
  await vt.waitForRender()
  vt.sendInput('\r') // open the choice
  await vt.waitForRender()
  vt.sendInput('\x1b[A') // explanatory -> concise
  await vt.waitForRender()
  vt.sendInput('\r') // Confirm
  // Wait on the AUTHORITATIVE signal — the committed DOCUMENT value — not a
  // timer. The section text follows the live state synchronously, so the
  // persisted value settling is the event that proves the whole commit finished.
  await waitForFrame(
    () => vt.getViewport().join('\n'),
    frame => /Status\s+Verified/u.test(frame),
    () => vt.waitForRender(),
    'the workspace commit never persisted its response style',
  )
  assert.match(registry.text('tui:response-style'), /# Response style: Concise/,
    'the ALREADY REGISTERED response-style provider reads the workspace commit')
  assert.equal(doc.responseStyle, 'concise', 'and the same commit persisted')
  assert.equal(doc.displayPreset, undefined, 'unrelated writes never pin the display preset')
  assert.deepEqual(doc.customExtension, { keep: true })
  assert.match(registry.text('tui:progress-updates'), /# Progress updates: Frequent/,
    'the progress axis keeps the cadence that was committed first')
  assert.equal(registry.sections.size, 4, 'no section was re-registered by either commit')

  // Focus suppresses the EFFECTIVE progress narration without touching either
  // committed preference — the suppression the workspace contract promises.
  // The Focus bit is FROZEN at turn/start, so the preset switch closes the
  // current Turn and the Focus assertions run inside a fresh one.
  turns.end()
  for (let step = 0; step < 3; step += 1) {
    vt.sendInput('\x1b')
    await vt.waitForRender()
  }
  await commands.handler('display')({ rawInput: 'focus' })
  await waitForFrame(() => String(doc.displayPreset), value => value === 'focus', () => vt.waitForRender())
  turns.start()
  await waitForFrame(
    () => registry.text('tui:progress-updates'),
    text => text === '',
    () => vt.waitForRender(),
    'Focus never emptied the effective progress section',
  )
  assert.match(registry.text('tui:response-style'), /# Response style: Concise/,
    'the committed response style survives Focus')
  // Focus is a PRESENTATION state: the live cadence the workspace committed is
  // untouched, so leaving Focus must restore its exact text.
  turns.end()
  await commands.handler('display')({ rawInput: 'full' })
  await waitForFrame(() => String(doc.displayPreset), value => value === 'full', () => vt.waitForRender())
  turns.start()
  await waitForFrame(
    () => registry.text('tui:progress-updates'),
    text => /# Progress updates: Frequent/u.test(text),
    () => vt.waitForRender(),
    'leaving Focus never restored the committed cadence',
  )
  assert.equal(registry.sections.size, 4, 'Focus never re-registered a section')
  assert.equal(doc.progressUpdates, 'frequent')
  assert.equal(doc.responseStyle, 'concise')
  turns.end()
})
