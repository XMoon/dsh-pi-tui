/**
 * PR3-B B2 / PR4-B2-A command-admission unit tests.
 *
 * The predicate is the module under test here; its PRODUCTION consumer (the
 * `SubmissionController` admission) is exercised end-to-end on the real runner
 * in `tern-tsp-runner-interactive.test.ts` and `tern-tsp-direct-admission.vitest.ts`
 * with Unknown-slash and Host-same-name controls. This file deliberately does NOT re-implement the
 * consumer's family guard: a helper that supplies the guard production lacks
 * would be green while production misroutes (the B2 review's F1).
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-command-admission.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { classifyCommandLine, type CommandLineClassification } from '../../src/domain/command/policy.ts'
import { TSP_B2A_RESULT_NOTICE_COMMANDS, TSP_SUPPORTED_TUI_BUILTINS, titleRefusalNoticeOwner, titleSuccessNoticeVisible, tspBuiltinAvailability, tspSelectedTuiBuiltinAvailability, type TspBuiltinPickers } from '../../src/app/command/tsp-capability.ts'

/** Classify one line through the REAL classifier with explicit fact wiring. */
function classify(facts: {
  hostClaim?: { claimed: boolean; attachments?: boolean }
  tuiCommand?: boolean
  extensionCommand?: boolean
  skillInvocation?: boolean
}): CommandLineClassification {
  return classifyCommandLine({
    hostOriginClaim: facts.hostClaim === undefined
      ? undefined
      : facts.hostClaim.claimed
        ? { claimed: true, attachments: facts.hostClaim.attachments === true }
        : { claimed: false },
    tuiCommand: facts.tuiCommand === true,
    extensionCommand: facts.extensionCommand === true,
    skillInvocation: facts.skillInvocation === true,
  })
}

/** The predicate call with the default (no presenters, bare) input shape. */
function bare(classification: CommandLineClassification, name: string, pickers: TspBuiltinPickers = {}) {
  return tspBuiltinAvailability(classification, name, pickers, '')
}

test('title feedback has exactly one selected owner per mounted composition', () => {
  for (const [pituiPresentation, backendKind, refusalOwner, successNotice] of [
    [true, 'direct', 'handler', false],
    [false, 'direct', 'result-card', false],
    [true, 'remote', 'submission-settlement', false],
    [false, 'remote', 'submission-settlement', true],
  ] as const) {
    const facts = { pituiPresentation, backendKind }
    assert.equal(titleRefusalNoticeOwner(facts), refusalOwner)
    assert.equal(titleSuccessNoticeVisible(facts), successNotice)
  }
})

test('card-less error ownership includes the explicit extra routes without admitting unsupported builtins', () => {
  // Sibling commands own their own refusal presentation; an extra name here
  // can duplicate it, while an omitted owner can swallow a returned error.
  assert.deepEqual([...TSP_B2A_RESULT_NOTICE_COMMANDS].sort(),
    [...TSP_SUPPORTED_TUI_BUILTINS, 'sessions', 'resume', 'search', 'logout', 'reload-client', 'queue', 'skill'].sort())
  for (const name of ['skill', 'reload-client']) {
    assert.deepEqual(bare(classify({ tuiCommand: true }), name), { kind: 'unsupported' })
  }
})

// ── The unconditional set: the exit pair + the PR4-B2-A business builtins ───

test('the TSP builtin capability unconditionally admits the exit pair and the B2-A business builtins', () => {
  assert.deepEqual([...TSP_SUPPORTED_TUI_BUILTINS].sort(),
    ['attach', 'copy', 'exit', 'fork', 'image', 'new', 'quit', 'rename', 'title', 'yolo'])
  for (const name of ['exit', 'quit', 'new', 'fork', 'title', 'rename', 'copy', 'yolo']) {
    assert.deepEqual(bare(classify({ tuiCommand: true }), name), { kind: 'available' },
      `/${name} is available on the TSP renderer`)
  }
  for (const name of [
    'settings', 'status', 'tasks', 'model', 'preset', 'acp', 'footer', 'focus', 'display',
    'export', 'transcript', 'rewind', 'plugins', 'keybindings', 'login',
  ]) {
    assert.deepEqual(bare(classify({ tuiCommand: true }), name), { kind: 'unsupported' },
      `/${name} needs PiTui UI and is refused on the TSP renderer`)
  }
})

test('the Client-local attachment intake is available on the TSP renderer with its argument', () => {
  const tui = classify({ tuiCommand: true })
  // The REAL argued line: the handler reads the path from `rawInput`.
  assert.deepEqual(tspBuiltinAvailability(tui, 'image', {}, '<path>'), { kind: 'available' },
    '/image <path> stages into the mounted composer, so it is admitted')
  assert.deepEqual(tspBuiltinAvailability(tui, 'attach', {}, '<path>'), { kind: 'available' },
    '/attach <path> stages into the mounted composer, so it is admitted')
  // The PiTui-only chrome beside them stays refused — including the delivered
  // files browser (PR2 adds no TSP-native command or page).
  for (const name of ['view-image', 'export', 'transcript', 'deliverables']) {
    assert.deepEqual(tspBuiltinAvailability(tui, name, {}, '<path>'), { kind: 'unsupported' },
      `/${name} still needs a PiTui surface and is never admitted by the intake decision`)
  }
})

// ── The ONE input-shaped member: /logout ────────────────────────────────────

test('/logout is admitted ONLY in its explicit-target form', () => {
  const tui = classify({ tuiCommand: true })
  // Bare and whitespace-only forms need the credential picker: refused.
  assert.deepEqual(tspBuiltinAvailability(tui, 'logout', {}, ''), { kind: 'unsupported' })
  assert.deepEqual(tspBuiltinAvailability(tui, 'logout', {}, '   '), { kind: 'unsupported' })
  assert.deepEqual(tspBuiltinAvailability(tui, 'logout', {}, '\t\n'), { kind: 'unsupported' })
  // Any non-blank argument is admitted: the TARGET is the original handler's
  // own `resolveCredentialArg` business check, never this predicate's.
  for (const rawInput of ['some-target', ' deepseek-official ', 'nonsense', '"quoted target"']) {
    assert.deepEqual(tspBuiltinAvailability(tui, 'logout', {}, rawInput), { kind: 'available' },
      `bare /logout refused, argued ${JSON.stringify(rawInput)} admitted`)
  }
})



// ── The FAMILY is part of the result (the F1 fix) ───────────────────────────

test('native Session Browser commands require the mounted capability', () => {
  const tui = classify({ tuiCommand: true })
  for (const name of ['sessions', 'resume', 'search']) {
    assert.deepEqual(bare(tui, name), { kind: 'unsupported' }, `/${name} is refused without the Browser`)
    assert.deepEqual(bare(tui, name, { sessionBrowser: true }), { kind: 'available' },
      `/${name} is admitted only when the Browser presenter is installed`)
  }
})

test('the native ACP quick control requires its mounted native picker', () => {
  const tui = classify({ tuiCommand: true })
  assert.deepEqual(bare(tui, 'acp'), { kind: 'unsupported' },
    '/acp is refused before the handler on a pane without its native presenter')
  assert.deepEqual(bare(tui, 'acp', { acpPicker: true }), { kind: 'available' },
    '/acp is admitted only when the native listener picker is mounted')
  // No sibling presenter is an ACP substitute; the ACP capability admits ONLY
  // /acp; and the family decision is unchanged.
  for (const substitute of [
    { modelPicker: true }, { presetPicker: true }, { sessionBrowser: true }, { taskCenter: true }, { queueManager: true },
  ]) {
    assert.deepEqual(bare(tui, 'acp', substitute), { kind: 'unsupported' },
      'a sibling presenter is never an ACP substitute')
  }
  assert.deepEqual(bare(tui, 'model', { acpPicker: true }), { kind: 'unsupported' },
    'the ACP capability never admits another native picker command')
  assert.deepEqual(bare(tui, 'preset', { acpPicker: true }), { kind: 'unsupported' })
  // The SAME decision function screens slash COMPLETION candidates (a candidate
  // carries no argument, and /acp never depends on one).
  assert.deepEqual(tspSelectedTuiBuiltinAvailability('acp', { acpPicker: true }, ''), { kind: 'available' })
  assert.deepEqual(tspSelectedTuiBuiltinAvailability('acp', {}, ''), { kind: 'unsupported' })

})



// ── B3-A3: the ONE Task Center family (/tasks + its /subagents alias) ───────

test('G01/G02: /tasks is admitted ONLY when the display seam really declares the Task Center', () => {
  const tui = classify({ tuiCommand: true })
  // G01 — the mounted renderer negotiated the Hub + Reader capability.
  assert.deepEqual(bare(tui, 'tasks', { taskCenter: true }), { kind: 'available' })
  // G02 — false/undefined refuse it, and no OTHER picker stands in.
  assert.deepEqual(bare(tui, 'tasks', { taskCenter: false }), { kind: 'unsupported' })
  assert.deepEqual(bare(tui, 'tasks', {}), { kind: 'unsupported' })
  for (const substitute of [
    { modelPicker: true }, { presetPicker: true }, { sessionBrowser: true },
    { modelPicker: true, presetPicker: true, sessionBrowser: true },
  ]) {
    assert.deepEqual(bare(tui, 'tasks', substitute), { kind: 'unsupported' },
      'a sibling presenter is never a Task Center substitute')
  }
})

test('the registered /subagents alias follows the SAME admission as /tasks', () => {
  const tui = classify({ tuiCommand: true })
  assert.deepEqual(bare(tui, 'subagents', { taskCenter: true }), { kind: 'available' })
  assert.deepEqual(bare(tui, 'subagents', { taskCenter: false }), { kind: 'unsupported' })
  assert.deepEqual(bare(tui, 'subagents', {}), { kind: 'unsupported' })
  // The alias is the SAME business entry: an argument never changes the verdict.
  for (const rawInput of ['', 'unrelated', 'agent:child-1']) {
    assert.deepEqual(tspBuiltinAvailability(tui, 'subagents', { taskCenter: true }, rawInput),
      { kind: 'available' }, 'the alias never gains or loses the capability by its argument shape')
  }
})





// ── The FAMILY is part of the result (the F1 fix) ───────────────────────────

test('one family boundary precedes every capability decision', () => {
  const pickers = { sessionBrowser: true, acpPicker: true, taskCenter: true, modelPicker: true, presetPicker: true, queueManager: true }
  for (const facts of [
    { hostClaim: { claimed: true, attachments: false }, tuiCommand: true },
    { hostClaim: { claimed: false }, tuiCommand: true },
    { extensionCommand: true },
    { skillInvocation: true },
    {},
  ]) {
    const line = classify(facts)
    assert.deepEqual(tspBuiltinAvailability(line, 'logout', pickers, 'target'), { kind: 'not-a-tui-builtin' })
  }
  const tui = classify({ tuiCommand: true })
  for (const [name, capability] of [
    ['model', 'modelPicker'], ['preset', 'presetPicker'], ['queue', 'queueManager'],
  ] as const) {
    assert.deepEqual(bare(tui, name), { kind: 'unsupported' })
    assert.deepEqual(bare(tui, name, { [capability]: true }), { kind: 'available' })
    assert.deepEqual(bare(tui, name, { taskCenter: true }), { kind: 'unsupported' })
  }
})



test('the B2-A builtins stay available for the TUI family whatever the argument shape is', () => {
  // A genuine Host winner would have been classified `host-command` (tested
  // above); within the TUI family the LINE argument never changes the
  // unconditional members.
  for (const name of ['new', 'fork', 'title', 'rename', 'copy', 'yolo']) {
    assert.deepEqual(tspBuiltinAvailability(classify({ tuiCommand: true }), name, {}, 'an argument'),
      { kind: 'available' }, `/${name} keeps its unconditional admission with an argument`)
  }
})
