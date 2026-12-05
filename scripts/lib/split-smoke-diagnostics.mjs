#!/usr/bin/env node
/**
 * Shared input qualification and failure classification for the packed Split
 * qualification: the Vitest Process/Upgrade scenes, the Fresh smoke, the CUA
 * lane and the Supervisor's Web observation.
 *
 * Every packaged input must declare the ONE exact DSH runtime this checkout
 * pins (`npmDshVersion()`). The production Client reexec preflight enforces
 * the identical rule at runtime; a lane that starts with a differently pinned
 * artifact would fail on its NEGATIVE expectation and report a timeout. This
 * module makes that pairing mistake a fast, explicitly classified INPUT
 * problem instead of a product-looking failure.
 *
 * The remaining exports are fixed vocabularies: the closed reload-notice
 * classification, the bounded error classes whose codes/labels are validated
 * enums, and the assertion locator restricted to trusted lane sources. Nothing
 * here decides PASS or reads a product service.
 *
 * @module split-smoke-diagnostics
 */

import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DSH_AGENT_PACKAGE } from './dsh-distribution.mjs'
/**
 * The exact-pin grammar of `dsh-distribution.mjs` `npmDshVersion()`. The two
 * spellings must stay identical: one lane-wide authority decides what "an exact
 * DSH version" means, and the guard must not be stricter or looser than the
 * value it compares against.
 */
const EXACT_DSH_PIN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

const INPUT_ROLES = new Set(['candidate', 'old', 'new'])
/** The fixed `/reload-client` notice classifications (never raw viewport text). */
/** The fixed error categories a classified failure may carry. */
export const FAILURE_CATEGORIES = Object.freeze([
  'INPUT_UNQUALIFIED',
  'UNEXPECTED_RELOAD_REFUSAL',
  'WAIT_TIMEOUT',
  'PROCESS_EXITED',
  'ASSERTION_FAILED',
  'INFRA_FAILURE',
])

/** The fixed `/reload-client` notice classifications (never raw viewport text). */
export const RELOAD_NOTICE_TYPES = Object.freeze([
  'ALREADY_CURRENT',
  'ATTACHMENTS',
  'DRAFT_TEXT',
  'SUBMISSION',
  'INTERACTION',
  'TRANSITION',
  'TARGET_INVALID',
  'TARGET_INVALID_DSH_PIN_MISMATCH',
  'TARGET_INVALID_UNCLASSIFIED',
  'UNAVAILABLE',
  'NOT_READY',
  'STOPPING',
])

/**
 * The ONE fixed notice text of every `/reload-client` decision, exactly as the
 * product paints it (`CLIENT_RELOAD_REFUSAL_NOTICES` in
 * `src/tui/commands/utility.ts`). This is the allowlist a painted row must match
 * COMPLETELY to be classified: an unknown row is never a notice, so user text
 * can never be mistaken for a refusal. A product notice change must land here
 * too, and the real lane fails loudly when the two diverge.
 */
const RELOAD_NOTICE_BY_TEXT = new Map([
  ['Client reload is available only in the split Client.', 'UNAVAILABLE'],
  ['Client reload is unavailable until the current Client is connected and ready.', 'NOT_READY'],
  ['Client reload blocked: finish or clear the editor draft first.', 'DRAFT_TEXT'],
  ['Client reload blocked: remove or submit the staged attachments first.', 'ATTACHMENTS'],
  ['Client reload blocked: wait for the pending submission to settle.', 'SUBMISSION'],
  ['Client reload blocked: finish the current Question or Approval first.', 'INTERACTION'],
  ['Client reload blocked: wait for the current session operation to settle.', 'TRANSITION'],
  ['Client reload skipped: this Client already runs the installed build.', 'ALREADY_CURRENT'],
  ['Client reload failed: the installed replacement Client is unavailable or incompatible.', 'TARGET_INVALID'],
  ['Client reload is unavailable because this Client is stopping.', 'STOPPING'],
])

/** The product notice row shape: the `✗`/`ℹ` mark, then `Client reload `. */
const RELOAD_NOTICE_LINE = /^\s*(?:✗|ℹ) Client reload (?:skipped|blocked|failed|is available|is unavailable)/u
/**
 * The CLOSED set of stable codes the lanes may ever report as a `reason`.
 *
 * `error.code` is not trustworthy text: a parser, a filesystem call or a foreign
 * library can set it to anything. Only a code declared here is ever projected;
 * an unknown one leaves the report at the category, so a stray `code` field can
 * neither reach the default report nor change its classification. The tooling
 * guard test proves every code literal the lanes use appears in this set.
 */
export const LANE_ERROR_CODES = Object.freeze([
  'INPUT_DSH_PIN_MISSING_OR_INVALID',
  'INPUT_DSH_PIN_MISMATCH',
  'RECORD_READ_FAILED',
  'RECORD_WAIT_TIMEOUT',
  'PROCESS_EXITED_BEFORE_RECORD',
  'PROCESS_EXIT_TIMEOUT',
  'PROCESS_EXITED_BEFORE_FRAME',
  'FRAME_WAIT_TIMEOUT',
  'PROCESS_EXITED_BEFORE_COMPOSER',
  'COMPOSER_WAIT_TIMEOUT',
  'COMPOSER_CLEAR_TIMEOUT',
  'WORK_PROOF_WAIT_TIMEOUT',
  'SESSION_EVENT_WAIT_TIMEOUT',
  'HOST_SESSION_HEADER_TIMEOUT',
  'SEAT_RELEASE_TIMEOUT',
])

/** A POSIX errno NAME (`EACCES`, `ENOENT`, …) is a fixed vocabulary. */
const ERRNO_NAME = /^E[A-Z]{2,12}$/u

function laneCodeOrUndefined(value) {
  return LANE_ERROR_CODES.includes(value) ? value : undefined
}

function errnoOrUndefined(value) {
  return typeof value === 'string' && ERRNO_NAME.test(value) ? value : undefined
}

/** The only diagnostic detail a write failure may ever print: its errno name. */
function writeFailureLine(error) {
  const code = errnoOrUndefined(error?.code)
  return code === undefined ? 'DIAGNOSTIC_WRITE_FAILURE' : `DIAGNOSTIC_WRITE_FAILURE: ${code}`
}
const MAX_NAME_CHARS = 80
const MAX_LABEL_CHARS = 120
/** The raw failure text kept in the report: generous, bounded, UTF-8 intact. */
/** Bounded painted rows a frame-wait failure may carry (never the ANSI scrollback). */
const MAX_FRAME_TAIL_ROWS = 24
const MAX_FRAME_TAIL_WIDTH = 120

/** Keep only printable ASCII inside a fixed length: no ANSI, no newlines, no dump. */
function bounded(value, limit) {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/[^\x20-\x7e]/gu, '').slice(0, limit)
  return clean === '' ? undefined : clean
}

/**
 * Keep a real error text (message/stack) readable: UTF-8 and newlines survive,
 * and only an absurd payload is cut. The root cause must never disappear
 * because of the bound.
 */
function boundedText(value, limit) {
  if (typeof value !== 'string' || value === '') return undefined
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n…[truncated ${String(value.length - limit)} chars]`
}
export function boundedName(value) {
  return bounded(value, MAX_NAME_CHARS)
}

function exactPinOrUndefined(value) {
  return typeof value === 'string' && EXACT_DSH_PIN.test(value) ? value : undefined
}

function sha256OrUndefined(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) ? value : undefined
}

function reloadNoticeTypeOrUndefined(value) {
  return RELOAD_NOTICE_TYPES.includes(value) ? value : undefined
}
/** An input artifact this lane is not allowed to run with (never a product defect). */
export class SplitSmokeInputError extends Error {
  constructor(code, message, facts = {}) {
    super(message)
    this.name = 'SplitSmokeInputError'
    this.category = 'INPUT_UNQUALIFIED'
    this.code = code
    this.role = facts.role
    this.targetDshVersion = facts.targetDshVersion
    this.artifactPin = facts.artifactPin
    /** Optional already-validated identity of the refused artifact. */
    this.artifact = facts.artifact
  }
}

/**
 * One classified lane failure raised by the shared waiters. It carries ONLY
 * fixed labels, numbers and already-validated enums, so stderr and the report
 * never need raw terminal bytes, captured stderr text or record contents.
 */
export class SplitSmokeWaitError extends Error {
  constructor(category, facts = {}) {
    const expected = reloadNoticeTypeOrUndefined(facts.expected)
    const observed = reloadNoticeTypeOrUndefined(facts.observed)
    const label = bounded(facts.waitLabel, MAX_LABEL_CHARS)
    const role = boundedName(facts.processRole)
    super([
      `${category}: ${role ?? 'lane'}`,
      label,
      Number.isInteger(facts.elapsedMs) ? `after ${String(facts.elapsedMs)}ms` : undefined,
      expected === undefined ? undefined : `expected ${expected}`,
      observed === undefined ? undefined : `observed ${observed}`,
    ].filter(part => part !== undefined).join(': '))
    this.name = 'SplitSmokeWaitError'
    this.category = FAILURE_CATEGORIES.includes(category) ? category : 'INFRA_FAILURE'
    this.code = laneCodeOrUndefined(facts.code)
    this.waitLabel = label
    this.processRole = role
    this.elapsedMs = Number.isInteger(facts.elapsedMs) ? facts.elapsedMs : undefined
    this.expected = expected
    this.observed = observed
    /** The throwing waiter's own view of its process (already-exited targets are
     *  not in the lane's live list; this projection is bounded at report time). */
    this.processSummary = facts.process
    /** Every process this wait observed, for a failure that outlived the set. */
    this.processSummaries = Array.isArray(facts.processes) ? facts.processes : undefined
    /** The bounded last painted rows at the timeout (screens are the fact a
     *  FRAME_WAIT failure is about; the failure report must carry them). */
    this.frameTail = Array.isArray(facts.frameTail)
      ? facts.frameTail.slice(-MAX_FRAME_TAIL_ROWS).map(line => boundedText(String(line), MAX_FRAME_TAIL_WIDTH)).filter(line => line !== undefined)
      : undefined
  }
}

/**
 * Classify one painted viewport row as a `/reload-client` notice, or refuse to.
 *
 * Only a row whose START carries the product notice shape and whose whole text
 * equals one known notice is classified; anything else returns `undefined`. A
 * prompt that repeats the same words, or any other painted row, can therefore
 * never be mistaken for a refusal.
 */
export function classifyReloadNoticeLine(line) {
  if (typeof line !== 'string' || !RELOAD_NOTICE_LINE.test(line)) return undefined
  return RELOAD_NOTICE_BY_TEXT.get(line.trimStart().slice(2).trim())
}

/** Every reload notice currently visible in one viewport (fixed enums only). */
export function classifyReloadNotices(viewportLines) {
  const types = []
  for (const line of Array.isArray(viewportLines) ? viewportLines : []) {
    const type = classifyReloadNoticeLine(line)
    if (type !== undefined && !types.includes(type)) types.push(type)
  }
  return types
}

/**
 * Diagnostic classification of the Client's internal `handoff-request-rejected`
 * `error` field. That field is NOT a public enum: it may only ever say "this
 * wait can no longer succeed", and the original text is never copied anywhere.
 */
export function classifyHandoffRejection(error) {
  if (typeof error !== 'string') return 'TARGET_INVALID_UNCLASSIFIED'
  if (error.includes('target package is pinned to a different DSH runtime')) return 'TARGET_INVALID_DSH_PIN_MISMATCH'
  if (error.includes('installed Client already runs this build')) return 'ALREADY_CURRENT'
  return 'TARGET_INVALID_UNCLASSIFIED'
}

/** The painted notice type of one known notice text (lane expected-value input). */
export function reloadNoticeTypeForText(text) {
  const type = RELOAD_NOTICE_BY_TEXT.get(bounded(text, 200) ?? '')
  if (type === undefined) throw new TypeError('split smoke: unknown /reload-client notice text')
  return type
}

/**
 * Require that one already-validated tarball manifest declares the exact DSH
 * runtime pin this lane runs. Returns the validated pin.
 *
 * Deliberately NO range matching and NO "compatible enough" inference: only
 * string equality with the lane's `npmDshVersion()` target qualifies.
 */
export function requireExactSmokeDshPin(role, manifest, targetDshVersion, facts = {}) {
  if (!INPUT_ROLES.has(role)) throw new TypeError(`split smoke pin guard: unknown role ${String(role)}`)
  if (exactPinOrUndefined(targetDshVersion) === undefined) {
    throw new TypeError('split smoke pin guard: the lane target must be an exact DSH version')
  }
  const pin = manifest?.devDependencies?.[DSH_AGENT_PACKAGE]
  if (exactPinOrUndefined(pin) === undefined) {
    // Never echo the illegal value: a manifest field is arbitrary input.
    throw new SplitSmokeInputError(
      'INPUT_DSH_PIN_MISSING_OR_INVALID',
      `INPUT_UNQUALIFIED: INPUT_DSH_PIN_MISSING_OR_INVALID (INVALID_TEST_PAIRING, not a product regression): `
        + `the ${role} split-smoke artifact declares no exact ${DSH_AGENT_PACKAGE} devDependency pin, `
        + `but this lane runs ${targetDshVersion}; rebuild the ${role} qualification artifact against DSH ${targetDshVersion}`,
      { role, targetDshVersion, artifact: facts.artifact },
    )
  }
  if (pin !== targetDshVersion) {
    throw new SplitSmokeInputError(
      'INPUT_DSH_PIN_MISMATCH',
      `INPUT_UNQUALIFIED: INPUT_DSH_PIN_MISMATCH (INVALID_TEST_PAIRING, not a product regression): `
        + `the ${role} split-smoke artifact pins ${DSH_AGENT_PACKAGE} ${pin}, but this lane runs ${targetDshVersion}; `
        + `rebuild the ${role} qualification artifact against DSH ${targetDshVersion}`,
      { role, targetDshVersion, artifactPin: pin, artifact: facts.artifact },
    )
  }
  return pin
}

/** The whitelisted artifact identity a lane may report from one tarball manifest. */
export function smokeArtifactIdentity(role, manifest, checksum) {
  return {
    role: boundedName(role),
    name: boundedName(manifest?.name),
    version: boundedName(manifest?.version),
    sha256: sha256OrUndefined(checksum),
    pin: exactPinOrUndefined(manifest?.devDependencies?.[DSH_AGENT_PACKAGE]),
  }
}
/**
 * A lane assertion that can be LOCATED without quoting it in the machine
 * summary.
 *
 * `ASSERTION_FAILED` used to be an ordinary `Error`, so a failed check became a
 * bare category and nothing else. This carries the one locator the summary
 * publishes — the calling file's BASENAME and its line number — derived from
 * the real stack and filtered against the lane's own
 * assert helpers, so it names the check site rather than a helper frame. The
 * message itself is printed by the default failure output and retained in the
 * report's `error`; `KEEP` only preserves the private scene.
 */
const ASSERT_HELPER_FRAMES = /^(?:assert|SplitSmokeAssertionError)$/u

/**
 * The ONLY files whose stack frames may become an `assertion` locator.
 *
 * The shape check alone would trust any `.mjs` frame, including a helper, a
 * vendored module or a forged path a caller managed to get onto the stack. The
 * locator is meant to point at the lane's own assertion, so the basename must be
 * one of the lanes this module serves; every other frame is skipped and, when
 * nothing trusted remains, the field is simply omitted (fail closed).
 */
const LANE_SOURCE_LIST = Object.freeze([
  // The extracted support modules that raise their own SplitSmokeAssertionError.
  // `split-smoke-sessions.mjs` is deliberately absent: it only classifies waits.
  'split-upgrade-support.mjs',
  'split-smoke-processes.mjs',
  'split-smoke-fixtures.mjs',
  'split-smoke-profile.mjs',
  'split-process-web-observation.mjs',
])
/** The trust set as a live Set, kept private so no caller can widen it. */
const LANE_SOURCES = new Set(LANE_SOURCE_LIST)

/** The lane scripts whose assertion frames may become a locator (read-only). */
export const LANE_SOURCE_FILES = Object.freeze(LANE_SOURCE_LIST)

/** Whether `basename` belongs to the default trusted lane sources. */
export function isLaneSourceFile(basename) {
  return LANE_SOURCES.has(basename)
}
/**
 * One V8 frame. The callee is captured as the text before the LAST ` (`: a
 * function stored on a registry entry is rendered with its alias —
 * `Object.runDetachedTurnInteractions [as run] (...)` — and an alias suffix,
 * including its brackets, is still the same callee.
 */
const STACK_FRAME = /^at (?:async )?(?:(?<fn>.*?) \()?(?<path>[^\s()]+):(?<line>\d+):\d+\)?$/u
const SAFE_BASENAME = /^[A-Za-z0-9._-]{1,64}\.mjs$/u
/** The published assertion-site shape; the source check is separate. */
const ASSERTION_SITE = /^[A-Za-z0-9._-]{1,64}\.mjs:[1-9][0-9]{0,6}$/u

export class SplitSmokeAssertionError extends Error {
  constructor(message, facts = {}) {
    super(`ASSERTION_FAILED: ${message}`)
    this.name = 'SplitSmokeAssertionError'
    this.category = 'ASSERTION_FAILED'
    this.assertion = laneAssertionSite(this.constructor, facts.sources)
    this.checkpoint = facts.checkpoint
  }
}

/**
 * The caller's `<basename>:<line>` for a failure thrown from a lane assert
 * helper, restricted to a trusted source set (`sources`, defaulting to the lane
 * scripts). `holder` hides the error constructor's own frame.
 */
export function laneAssertionSite(holder, sources) {
  const trusted = sources ?? LANE_SOURCES
  const site = new Error()
  if (holder !== undefined) Error.captureStackTrace?.(site, holder)
  const frames = String(site.stack ?? '').split('\n').slice(1)
  for (const frame of frames) {
    const m = STACK_FRAME.exec(frame.trim())
    if (m === null) continue
    const groups = m.groups ?? {}
    // `[as alias]` is V8's rendering of an aliased callee, not a function name.
    // Without stripping it the helper test below would compare `assert]`.
    const fn = (groups.fn ?? '').trim().replace(/\s*\[as [^\]]*\]$/u, '').split(/\s+/).at(-1) ?? ''
    if (ASSERT_HELPER_FRAMES.test(fn)) continue
    const file = String(groups.path ?? groups.bare ?? '').split('/').pop()
    const line = Number(groups.line)
    if (!SAFE_BASENAME.test(file) || !trusted.has(file)) continue
    if (!Number.isInteger(line) || line <= 0) continue
    return `${file}:${line}`
  }
  return undefined
}

/**
 * Write the private `0600` report file.
 *
 * The target is REPLACED, never rewritten in place: `writeFileSync({mode})`
 * does not tighten the mode of an inode that already exists, and an existing
 * symlink would be followed into whatever it points at. Writing an exclusive
 * sibling and renaming it gives the reader one complete file with the private
 * mode on a fresh inode. A diagnostic write never replaces the real failure.
 */
export function writePrivateReport(path, value) {
  const tempPath = `${path}.${String(process.pid)}.tmp`
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, path)
    return true
  } catch (error) {
    try { rmSync(tempPath, { force: true }) } catch { /* the original failure still owns the exit */ }
    process.stderr.write(`${writeFailureLine(error)}\n`)
    return false
  }
}
