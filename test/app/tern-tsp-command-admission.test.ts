/** Visible command-result ownership; retained for the remaining Surface composition. */

import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyCommandLine, type CommandLineClassification } from '../../src/domain/command/policy.ts'
import { TSP_B2A_RESULT_NOTICE_COMMANDS, TSP_SUPPORTED_TUI_BUILTINS, titleRefusalNoticeOwner, titleSuccessNoticeVisible, tspBuiltinAvailability, tspSelectedTuiBuiltinAvailability } from '../../src/app/command/tsp-capability.ts'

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

// ── RFL-001: the card-ownership policy the refusal sink consults ────────────

test('each mount has exactly ONE visible owner for a /title refusal', () => {
  // PiTui over Direct keeps its long-standing in-handler notice beside the card.
  assert.equal(titleRefusalNoticeOwner({ pituiPresentation: true, backendKind: 'direct' }), 'handler')
  // TSP over Direct: the command-result card carries the same text.
  assert.equal(titleRefusalNoticeOwner({ pituiPresentation: false, backendKind: 'direct' }), 'result-card')
  // The card-less Client command registry: the submission settlement publishes it.
  assert.equal(titleRefusalNoticeOwner({ pituiPresentation: false, backendKind: 'remote' }), 'submission-settlement')
  assert.equal(titleRefusalNoticeOwner({ pituiPresentation: true, backendKind: 'remote' }), 'submission-settlement')
})

test('a confirmed title write publishes its own notice only on the card-less TSP path', () => {
  // The base handler never announced success; the only mount that needs the line
  // is TSP over the Client command registry (no card, no PiTui presentation).
  assert.equal(titleSuccessNoticeVisible({ pituiPresentation: false, backendKind: 'remote' }), true)
  assert.equal(titleSuccessNoticeVisible({ pituiPresentation: false, backendKind: 'direct' }), false)
  assert.equal(titleSuccessNoticeVisible({ pituiPresentation: true, backendKind: 'remote' }), false)
  assert.equal(titleSuccessNoticeVisible({ pituiPresentation: true, backendKind: 'direct' }), false)
})

test('bare /skill gets the existing error-notice owner without becoming a TSP-supported builtin', () => {
  // UX PR1: a bare `/skill` returns a fixed usage error on the card-less
  // Remote PiTui route. The EXISTING error-only result-notice sink owns that
  // text; membership is notice visibility only, never capability admission.
  assert.equal(TSP_B2A_RESULT_NOTICE_COMMANDS.has('skill'), true,
    'the bare /skill usage error needs one visible owner on the card-less route')
  assert.equal(TSP_SUPPORTED_TUI_BUILTINS.has('skill'), false,
    'the TSP renderer gains no native /skill builtin')
  assert.deepEqual(tspSelectedTuiBuiltinAvailability('skill', {}, ''), { kind: 'unsupported' },
    'the TSP capability predicate keeps /skill unsupported')
})

test('the card-less result-notice scope covers admitted builtins, the Browser family, /logout and the manual reload', () => {
  // The scope is derived from the ONE admission set (not a second routing list);
  // the conditionally admitted Browser family is included because it has no
  // command card on the card-less transport.
  // M4 PR4: `/reload-client` is NOT TSP-admitted (its native process reload
  // stays unsupported there), but on the card-less PiTui split Client the
  // Remote Client command registry appends no result card, so its fixed
  // refusals need THIS one visible owner. Membership is notice ownership only.
  assert.deepEqual([...TSP_B2A_RESULT_NOTICE_COMMANDS].sort(),
    [...TSP_SUPPORTED_TUI_BUILTINS, 'sessions', 'resume', 'search', 'logout', 'reload-client', 'queue', 'skill'].sort())
  assert.ok(!TSP_SUPPORTED_TUI_BUILTINS.has('reload-client'),
    'the TSP renderer gains no native reload command')
  assert.deepEqual(tspBuiltinAvailability(classify({ tuiCommand: true }), 'reload-client', {}, ''),
    { kind: 'unsupported' },
    'the TSP renderer keeps its existing post-classification reload refusal')
  for (const name of ['new', 'fork', 'title', 'rename', 'copy', 'yolo', 'sessions', 'resume', 'search', 'logout']) {
    assert.ok(TSP_B2A_RESULT_NOTICE_COMMANDS.has(name), `/${name} needs an owner on the card-less route`)
  }
  // The attachment intake's SYNCHRONOUS refusal (a bare command, a malformed
  // argument, an unavailable draft composer) returns `CommandResult.error`
  // before any intake starts. On a renderer without a command card this
  // result notice is the ONLY visible owner of that refusal, so the two names
  // must stay in the scope. The scope never publishes a success result, which
  // is why the intake's asynchronous success message can still come from the
  // composer alone.
  for (const name of ['attach', 'image']) {
    assert.ok(TSP_SUPPORTED_TUI_BUILTINS.has(name), `/${name} is admitted on the TSP renderer`)
    assert.ok(TSP_B2A_RESULT_NOTICE_COMMANDS.has(name),
      `/${name} keeps its synchronous error visible on the card-less route`)
  }
  assert.ok(!TSP_B2A_RESULT_NOTICE_COMMANDS.has('preset'), 'sibling commands keep their own refusal notices')
  assert.ok(!TSP_B2A_RESULT_NOTICE_COMMANDS.has('model'))
})
