import assert from 'node:assert/strict'
import { test } from 'vitest'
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
import {
  installProgressUpdatesSection,
  installResponseStyleSection,
  liveDisplayTurnPolicy,
  type SystemPromptLike,
} from '../../src/app/agent/prompt-sections.ts'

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
  const turn = liveDisplayTurnPolicy(display)
  const disposeProgress = installProgressUpdatesSection(registry.systemPrompt, turn, () => progressUpdatesState)
  const disposeResponse = installResponseStyleSection(registry.systemPrompt, turn, () => responseStyleState)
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
