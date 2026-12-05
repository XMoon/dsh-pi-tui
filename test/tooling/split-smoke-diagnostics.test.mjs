/**
 * Split input qualification and failure classification guard for the packed
 * Split qualification, the Vitest Upgrade scenes and the shared support.
 *
 * Every packaged input must declare the ONE exact DSH runtime this checkout
 * pins: the production Client reexec preflight refuses a mismatched target, so
 * an invalid pairing would otherwise surface as a product-looking timeout. The
 * Upgrade suite runs through its own Vitest project; its shared
 * support/classification helpers are guarded here.
 *
 * The synthetic tarballs here contain ONLY `package/package.json`. They exist to
 * prove the pin guard's classification; they are never a qualification run.
 *
 * @module @xmoon76/dsh-pi-tui/test/tooling/split-smoke-diagnostics.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { npmDshVersion } from '../../scripts/lib/dsh-distribution.mjs'
import {
  classifyHandoffRejection,
  classifyReloadNoticeLine,
  classifyReloadNotices,
  isLaneSourceFile,
  LANE_ERROR_CODES,
  LANE_SOURCE_FILES,
  laneAssertionSite,
  SplitSmokeAssertionError,
  requireExactSmokeDshPin,
  SplitSmokeInputError,
  SplitSmokeWaitError,
} from '../../scripts/lib/split-smoke-diagnostics.mjs'
import { assertIdentityKept } from '../../scripts/lib/split-upgrade-support.mjs'
import { waitForHostSessionEventAfter } from '../../scripts/lib/split-smoke-sessions.mjs'
import { waitForC1WorkEvent } from '../../scripts/lib/split-smoke-fixtures.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_NAME = '@xmoon76/dsh-pi-tui'
const DSH_AGENT = '@deepseek-ai/dsh-agent'
const TARGET_PIN = npmDshVersion()
/** Another published runtime: a real exact pin that is deliberately not the target. */
const OTHER_PIN = '0.2.1-rc.4'

function manifestOf(version, pin) {
  const manifest = { name: PACKAGE_NAME, version, devDependencies: {} }
  if (pin !== undefined) manifest.devDependencies[DSH_AGENT] = pin
  return manifest
}

test('the exact-pin guard accepts only the lane target pin for every role', () => {
  for (const role of ['candidate', 'old', 'new']) {
    assert.equal(requireExactSmokeDshPin(role, manifestOf('1.2.3', TARGET_PIN), TARGET_PIN), TARGET_PIN)
  }
  // No range and no "compatible enough" reading: a caret/tilde/range form (or a
  // non-string) is not an exact pin, whatever the runtime would resolve.
  for (const pin of ['^0.2.1-rc.5', '>=0.2.1-rc.2', '', '   ', null, undefined, 42]) {
    assert.throws(
      () => requireExactSmokeDshPin('old', manifestOf('1.2.3', pin), TARGET_PIN),
      error => error.code === 'INPUT_DSH_PIN_MISSING_OR_INVALID' && error.role === 'old',
    )
  }
  // A well-formed pin of ANOTHER runtime is a mismatch, never a missing pin: the
  // two classifications stay distinct so the report can name the real reason.
  assert.throws(
    () => requireExactSmokeDshPin('old', manifestOf('1.2.3', '0.2.1'), TARGET_PIN),
    error => error.code === 'INPUT_DSH_PIN_MISMATCH' && error.artifactPin === '0.2.1',
  )
  assert.throws(() => requireExactSmokeDshPin('ancient', manifestOf('1.2.3', TARGET_PIN), TARGET_PIN), TypeError)
  assert.throws(() => requireExactSmokeDshPin('old', manifestOf('1.2.3', TARGET_PIN), '>=0.2.1'), TypeError)
})

test('a differently pinned artifact is an INPUT_UNQUALIFIED mismatch, never a product claim', () => {
  for (const role of ['candidate', 'old', 'new']) {
    let caught
    try {
      requireExactSmokeDshPin(role, manifestOf('1.2.3', OTHER_PIN), TARGET_PIN)
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof SplitSmokeInputError, 'the mismatch must be the dedicated input error')
    assert.equal(caught.code, 'INPUT_DSH_PIN_MISMATCH')
    assert.equal(caught.role, role)
    assert.equal(caught.artifactPin, OTHER_PIN)
    assert.equal(caught.targetDshVersion, TARGET_PIN)
    assert.match(caught.message, /INPUT_UNQUALIFIED/u)
    assert.match(caught.message, /INVALID_TEST_PAIRING/u)
    assert.match(caught.message, /not a product regression/u)
    assert.ok(caught.message.includes(OTHER_PIN) && caught.message.includes(TARGET_PIN),
      'the message must state both exact versions so the operator can rebuild the right artifact')
  }
})

test('the guard never echoes an arbitrary manifest value', () => {
  const sentinel = 'COOKIE_SENTINEL https://secret.invalid/x ./evil-target.sh'
  for (const pin of [sentinel, `${sentinel}\n`, 42]) {
    const thrown = (() => {
      try {
        requireExactSmokeDshPin('old', manifestOf('1.2.3', pin), TARGET_PIN)
      } catch (error) {
        return error
      }
      assert.fail(`an invalid pin must be refused: ${String(pin)}`)
    })()
    assert.equal(thrown.code, 'INPUT_DSH_PIN_MISSING_OR_INVALID')
    assert.doesNotMatch(thrown.message, /COOKIE_SENTINEL|secret\.invalid|evil-target/u)
  }
})

test('the reload notice and rejection classifiers only ever return fixed enums', () => {
  // A painted notice row is recognised only in the product's fixed shape.
  assert.equal(classifyReloadNoticeLine('✗ Client reload skipped: this Client already runs the installed build.'), 'ALREADY_CURRENT')
  assert.equal(classifyReloadNoticeLine('ℹ Client reload blocked: remove or submit the staged attachments first.'), 'ATTACHMENTS')
  assert.equal(classifyReloadNoticeLine('✗ Client reload failed: the installed replacement Client is unavailable or incompatible.'), 'TARGET_INVALID')
  // Anything else — including the same words inside user text — is NOT a notice.
  for (const line of [
    '❯ Client reload skipped: this Client already runs the installed build.',
    '✗ please run Client reload skipped: this Client already runs the installed build.',
    '✗ Client reload skipped: this Client already runs the installed build, plus COOKIE_SENTINEL',
    'https://secret.invalid/mux?token=TOKEN_SENTINEL',
    '',
  ]) {
    assert.equal(classifyReloadNoticeLine(line), undefined, `${line} must not classify`)
  }
  assert.deepEqual(
    classifyReloadNotices([
      '',
      '✗ Client reload skipped: this Client already runs the installed build.',
      '❯ Client reload skipped: this Client already runs the installed build.',
      '✗ Client reload skipped: this Client already runs the installed build.',
    ]),
    ['ALREADY_CURRENT'],
    'only fixed notice rows count, and each type is named once',
  )
  // The internal rejection field maps to a diagnostic enum and never echoes.
  assert.equal(classifyHandoffRejection('local client reexec: the target package is pinned to a different DSH runtime'),
    'TARGET_INVALID_DSH_PIN_MISMATCH')
  assert.equal(classifyHandoffRejection('local client reexec: the installed Client already runs this build'), 'ALREADY_CURRENT')
  assert.equal(classifyHandoffRejection('some arbitrary failure containing COOKIE_SENTINEL'), 'TARGET_INVALID_UNCLASSIFIED')
  assert.equal(classifyHandoffRejection(undefined), 'TARGET_INVALID_UNCLASSIFIED')
})

test('every code the surviving waiters raise is a declared lane code', () => {
  // `SplitSmokeWaitError` drops an undeclared code, so a surviving waiter that
  // raises a code missing from the closed list would lose its diagnosis. The
  // list is read from the real sources, not copied into this test.
  const sources = ['split-smoke-processes.mjs', 'split-smoke-sessions.mjs', 'split-smoke-fixtures.mjs']
  for (const name of sources) {
    const text = readFileSync(join(ROOT, 'scripts', 'lib', name), 'utf8')
    for (const match of text.matchAll(/code: '([A-Z_]+)'/gu)) {
      assert.ok(LANE_ERROR_CODES.includes(match[1]), `${name} raises undeclared code ${match[1]}`)
    }
  }
  assert.ok(LANE_ERROR_CODES.includes('INPUT_DSH_PIN_MISMATCH') && LANE_ERROR_CODES.includes('INPUT_DSH_PIN_MISSING_OR_INVALID'),
    'the pin guard codes stay in the closed list')
})

/** This test file as the trusted source set, so the locator mechanism is observable here. */
const SELF_SOURCE = new Set(['split-smoke-diagnostics.test.mjs'])

/** Shaped exactly like a lane's assert helper chain. */
function laneAssert(condition, message, sources) {
  if (!condition) throw new SplitSmokeAssertionError(message, { sources })
}

test('the locator trusts only the lane sources and fails closed otherwise', () => {
  const attempt = (sources) => {
    try {
      laneAssert(false, 'a plain check', sources)
    } catch (caught) {
      return caught
    }
    return assert.fail('the assertion must fail')
  }
  // Default trust set = the surviving support modules that raise their OWN
  // locatable assertions; this test file is NOT one of them.
  assert.equal(attempt(undefined).assertion, undefined,
    'a frame outside the trusted lane sources must not become a locator')
  // The boundary that matters is trusted lane sources vs everything else; this
  // is not a frozen roster snapshot, so adding a lane source does not require
  // editing the test.
  for (const trusted of ['split-upgrade-support.mjs', 'split-smoke-processes.mjs',
    'split-smoke-fixtures.mjs', 'split-smoke-profile.mjs', 'split-process-web-observation.mjs']) {
    assert.equal(isLaneSourceFile(trusted), true, `${trusted} must stay trusted`)
  }
  for (const untrusted of ['foreign-driver.mjs', 'split-smoke-sessions.mjs',
    'split-smoke-diagnostics.test.mjs', 'web-helpers.mjs', 'split-process-smoke.mjs']) {
    assert.equal(isLaneSourceFile(untrusted), false, `${untrusted} must not be trusted`)
  }
  // The default trust set is data, not a Set a caller can widen.
  assert.ok(Object.isFrozen(LANE_SOURCE_FILES), 'the exported list must be frozen')
  assert.equal(typeof LANE_SOURCE_FILES.add, 'undefined', 'there must be no mutator to widen the trust set')
  // Every real trusted source is trusted by its own basename.
  for (const lane of LANE_SOURCE_FILES) {
    assert.ok(isLaneSourceFile(basename(lane)))
  }
  // An empty trust set and a trust set naming something else both fail closed.
  assert.equal(attempt(new Set()).assertion, undefined)
  assert.equal(attempt(new Set(['some-other-script.mjs'])).assertion, undefined)
  // Called straight from a trusted file, the REAL caller line wins — and it is
  // the helper functions' own lines that never become the site.
  const direct = laneAssertionSite(undefined, SELF_SOURCE)
  assert.match(String(direct), /^split-smoke-diagnostics\.test\.mjs:\d+$/u,
    'a direct call from a trusted file resolves to the caller')
  const text = readFileSync(new URL(import.meta.url), 'utf8')
  const helperLines = [...text.matchAll(/^function laneAssert(?:Equal)?\(/gmu)]
    .map(match => text.slice(0, match.index).split('\n').length)
  assert.ok(!helperLines.includes(Number(String(direct).split(':')[1])),
    'a helper frame must never be reported as the assertion site')
})

test('a forged or unusable frame never becomes a locator', () => {
  // The locator is derived from the REAL stack, so a forged `at …` line in the
  // message must not influence it.
  const forged = (() => {
    try {
      laneAssert(false, 'at assert (split-upgrade-support.mjs:999:1)', SELF_SOURCE)
    } catch (caught) {
      return caught
    }
    return assert.fail('the assertion must fail')
  })()
  assert.match(String(forged.assertion), /^split-smoke-diagnostics\.test\.mjs:\d+$/u,
    'the site comes from the stack, never from the message')
  assert.ok(!String(forged.assertion).includes(':999:'), 'a message-supplied line must not be adopted')
})

test('a real upgrade support identity assertion publishes a trusted site without its payload', () => {
  let error
  try {
    assertIdentityKept({ scopeId: 'actual' }, { scopeId: 'expected' }, 'UPGRADE_HELPER_SENTINEL')
  } catch (caught) {
    error = caught
  }
  assert.equal(error?.category, 'ASSERTION_FAILED')
  assert.match(String(error.assertion), /^split-upgrade-support\.mjs:\d+$/u)
  // The class itself carries only the category and the locator; the sentinel
  // stays in the message, which the locator never reads.
  assert.equal(JSON.stringify({ category: error.category, assertion: error.assertion }).includes('UPGRADE_HELPER_SENTINEL'), false,
    'the category/locator pair never carries the payload')
})

test('the fixture and session waits classify their timeout instead of INFRA_FAILURE', async (t) => {
  // An empty work root: the wait can only time out, which is the point.
  const life = testLifecycle(t)
  const empty = life.tempDir('split-smoke-wait-')
  const started = Date.now()
  let workProof
  try {
    await waitForC1WorkEvent(empty, () => false, 'a fixture proof', 120)
    assert.fail('the fixture wait must fail')
  } catch (caught) {
    workProof = caught
  }
  assert.ok(workProof instanceof SplitSmokeWaitError)
  assert.equal(workProof.category, 'WAIT_TIMEOUT')
  assert.equal(workProof.code, 'WORK_PROOF_WAIT_TIMEOUT')
  assert.equal(workProof.waitLabel, 'a fixture proof')
  assert.ok(workProof.elapsedMs >= 120, `the timeout reports the real elapsed time, got ${String(workProof.elapsedMs)}`)
  assert.ok(workProof.elapsedMs < 5_000, 'and not an unrelated budget')
  const sessionStarted = Date.now()
  let session
  try {
    await waitForHostSessionEventAfter(empty, 'session-x', 0, () => false, 'a Session event', 120)
    assert.fail('the session wait must fail')
  } catch (caught) {
    session = caught
  }
  assert.ok(session instanceof SplitSmokeWaitError)
  assert.equal(session.category, 'WAIT_TIMEOUT')
  assert.equal(session.code, 'SESSION_EVENT_WAIT_TIMEOUT')
  assert.equal(session.waitLabel, 'a Session event')
  const sessionElapsed = Date.now() - sessionStarted
  assert.ok(sessionElapsed >= 120 && sessionElapsed < 5_000)
})
