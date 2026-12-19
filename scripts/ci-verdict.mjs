#!/usr/bin/env node
/**
 * The FINAL verdict over one CI run: did every phase that must prove
 * something actually prove it?
 *
 * The accelerated DAG has one job — `qualified` — whose only purpose is to
 * refuse publication unless the whole graph succeeded. That job cannot use
 * GitHub's implicit `success()` requirement, because some of its needs are
 * LEGITIMATELY skipped depending on the dependency mode and the actual GitHub
 * ref, and `always()` / `!cancelled()` suppress the implicit check. So the
 * verdict is a script: it is exercised by tests, it prints a table, and it
 * fails closed.
 *
 * Three things it enforces, and none of them is expressible as "not failed":
 *
 *   - every required phase is exactly `success` — `skipped`, `cancelled` and
 *     an ABSENT phase are failures, because a phase that did not run did not
 *     prove anything;
 *   - the MODE-DEPENDENT phases have the status their mode requires: in
 *     Source Mode the pinned distribution must have been built (`success`),
 *     and the npm-only client-family gate must be `skipped`; in npm mode the
 *     distribution must be `skipped` and client-family `success`. The
 *     `split-process` Release gate (paired with `split-process-upgrade` for
 *     upgrade-input lanes unless a focused manual test-file selector is set) is
 *     required on npm release-tag pushes and on explicit npm `refs/heads/...`
 *     workflow_dispatch requests, while `split-process-core` is required on all
 *     other npm runs (strictly mutually exclusive). Source Mode requires all
 *     three to be `skipped`;
 *   - on a RELEASE TAG the release phases are required too.
 *
 * Usage:
 *   node scripts/ci-verdict.mjs qualify --mode <npm|source> --ref <github-ref> --phase <job>=<result>...
 *   node scripts/ci-verdict.mjs summary --mode <npm|source> --ref <github-ref> [--release] [--started <epoch>] \
 *     --phase <job>=<result>...
 *
 * @module @xmoon76/dsh-pi-tui/scripts/ci-verdict
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The phases every run must show as `success`.
 *
 * The names are JOB IDS, not prose: a reader can find each one in
 * `.github/workflows/ci.yml`, and a test asserts that every name here is a
 * job in that file — a renamed job must not silently drop out of the verdict.
 */
export const REQUIRED_PHASES = [
  'dsh-context',
  'mise-toolchain',
  'build',
  'typecheck',
  'product-shard',
  'candidate',
  'qualify',
  'source-checks',
  'compat-smoke',
  'official-preset-assembly',
  'runtime-boundary',
  'security-audit',
]

/** Additional phases the SUMMARY requires on top of its own run's graph. */
export const SUMMARY_EXTRA_PHASES = ['qualified']

/** Phases that exist only on a release tag. */
export const RELEASE_PHASES = ['release-context', 'release-metadata', 'publish', 'release']

/** The npm-only Split Core gate that runs on ordinary npm runs (mutually exclusive with split-process). */
export const SPLIT_PROCESS_CORE_PHASE = 'split-process-core'

/** The npm-only Split Release/manual gate whose expectation depends on the actual GitHub ref. */
export const SPLIT_PROCESS_PHASE = 'split-process'

/** The npm-only Split Upgrade Release gate (requires upgrade OLD inputs; skipped on focused manual selectors). */
export const SPLIT_PROCESS_UPGRADE_PHASE = 'split-process-upgrade'

/**
 * The npm-only Fresh Profile proof. It runs on EVERY npm-mode run (PR, branch,
 * dispatch, tag) and is a hard requirement before qualification because the
 * single-package distribution contract must be proven on each candidate.
 * Source Mode has no npm Profile to install and is the only legitimate skip.
 */
export const FRESH_PROFILE_PHASE = 'fresh-profile'

/**
 * The status each MODE-DEPENDENT job (other than split-process) must show.
 *
 * `success` and `skipped` are both "expected"; what is forbidden is the WRONG
 * one, which is what a mis-gated job looks like.
 */
export const MODE_STATUS = {
  npm: {
    'prepare-dsh-source': 'skipped',
    'client-family-compat': 'success',
    'fresh-profile': 'success',
  },
  source: {
    'prepare-dsh-source': 'success',
    'client-family-compat': 'skipped',
    'fresh-profile': 'skipped',
  },
}

const RESULT_VALUES = new Set(['success', 'failure', 'cancelled', 'skipped'])

// The characters `git check-ref-format` forbids anywhere (space and ASCII
// controls included). The prefix rules below restrict the ref to the shapes
// GitHub actually produces for this pipeline.
const INVALID_REF_CHARACTERS = /[\x00-\x20\x7f~^:?*\[\\]/u

/** Whether `ref` is a syntactically valid Git ref (not just a ref-like string). */
export function isValidGitRef(ref) {
  if (typeof ref !== 'string' || ref === '' || ref === '@' || ref.endsWith('/')) return false
  if (INVALID_REF_CHARACTERS.test(ref)) return false
  if (ref.includes('..') || ref.includes('@{') || ref.includes('//')) return false
  if (ref.endsWith('.')) return false
  return ref.split('/').every(component =>
    component !== '' && !component.startsWith('.') && !component.endsWith('.lock'))
}

/** A tag ref is the only ref on which the release-only split-process gate runs. */
export function isReleaseTagRef(ref) {
  return typeof ref === 'string' && /^refs\/tags\//u.test(ref) && isValidGitRef(ref)
}

/**
 * The refs this pipeline is defined for. A missing or malformed ref must fail
 * instead of silently becoming "an ordinary branch, so skipped is fine".
 */
function isSupportedRef(ref) {
  if (!isValidGitRef(ref)) return false
  return /^refs\/heads\//u.test(ref)
    || /^refs\/tags\//u.test(ref)
    || /^refs\/pull\/\d+\/merge$/u.test(ref)
}

/**
 * The single expectation for the split-process phase.
 *
 * - npm release-tag pushes: the real smoke MUST have run and succeeded;
 * - npm manual branch dispatch: it succeeds only when explicitly requested;
 * - other npm PR / branch refs: it MUST be skipped (unexpected run is graph drift);
 * - any Source Mode ref: skipped, because the smoke is npm-only. A manual
 *   Source Mode request is rejected by the verdict below instead of being
 *   silently reported as a legitimate skip.
 */
export function expectedSplitProcessStatus(mode, ref, { eventName = '', runSplitProcess = false } = {}) {
  if (mode !== 'npm') return 'skipped'
  if (eventName === 'workflow_dispatch') {
    return /^refs\/heads\//u.test(ref) && runSplitProcess ? 'success' : 'skipped'
  }
  if (isReleaseTagRef(ref)) return 'success'
  return 'skipped'
}

/**
 * The complementary expectation for the ordinary npm `split-process-core` phase.
 *
 * - ordinary npm PR / branch push / non-split dispatch: MUST be `success`;
 * - npm release-tag push or explicit npm branch split dispatch: MUST be `skipped`
 *   (covered inside `split-process` instead of running twice);
 * - any Source Mode ref: `skipped`.
 */
export function expectedSplitProcessCoreStatus(mode, ref, { eventName = '', runSplitProcess = false } = {}) {
  if (mode !== 'npm') return 'skipped'
  return expectedSplitProcessStatus(mode, ref, { eventName, runSplitProcess }) === 'skipped'
    ? 'success'
    : 'skipped'
}

/**
 * The expectation for the `split-process-upgrade` phase.
 *
 * - npm release-tag pushes: MUST be `success` (full upgrade matrix required);
 * - npm manual branch dispatch with `runSplitProcess` and empty selector: MUST be `success`;
 * - focused manual branch dispatch (`splitProcessTestFile` non-empty): `skipped` (no upgrade inputs built);
 * - ordinary npm runs / Source Mode: `skipped`.
 */
export function expectedSplitProcessUpgradeStatus(
  mode,
  ref,
  { eventName = '', runSplitProcess = false, splitProcessTestFile = '' } = {},
) {
  if (expectedSplitProcessStatus(mode, ref, { eventName, runSplitProcess }) !== 'success') return 'skipped'
  if (eventName === 'workflow_dispatch' && splitProcessTestFile !== '') return 'skipped'
  return 'success'
}

function fail(message) {
  throw new Error(message)
}

/**
 * Decide whether this run qualifies.
 *
 * @param {{role: 'qualify'|'summary', mode: string, ref: string, phases: Array<{name: string, result: string}>, eventName?: string, runSplitProcess?: boolean, splitProcessTestFile?: string, release?: boolean, started?: string}} options
 * @returns {{ok: boolean, failures: string[], lines: string[], elapsedSeconds: number|null}} the verdict.
 */
export function verdict({
  role,
  mode,
  ref,
  phases,
  eventName = '',
  runSplitProcess = false,
  splitProcessTestFile = '',
  release = false,
  started,
}) {
  const failures = []
  const byName = new Map()
  for (const phase of phases) byName.set(phase.name, phase.result)

  const refOk = isSupportedRef(ref)
  if (!refOk) {
    failures.push(`the GitHub ref ${JSON.stringify(ref)} is missing or not a supported ref (expected refs/heads/..., refs/tags/... or refs/pull/<n>/merge): the split-process expectation cannot be decided`)
  }

  const required = role === 'summary'
    ? [...REQUIRED_PHASES, ...SUMMARY_EXTRA_PHASES]
    : [...REQUIRED_PHASES]
  if (release) required.push(...RELEASE_PHASES)

  for (const name of required) {
    const result = byName.get(name)
    if (result === undefined) {
      failures.push(`the required phase '${name}' was not reported: an absent phase is not a pass`)
      continue
    }
    if (result !== 'success') {
      failures.push(`the required phase '${name}' is '${result}', not 'success'`)
    }
  }

  // The mode-dependent pair. A mode the pipeline does not know is itself a
  // failure: defaulting it would let an unresolved run through. `Object.hasOwn`
  // keeps prototype names (`constructor`, `toString`, `__proto__`) from being
  // mistaken for known modes.
  const modeKnown = Object.hasOwn(MODE_STATUS, mode)
  const expected = modeKnown ? MODE_STATUS[mode] : undefined
  if (!modeKnown) {
    failures.push(`the DSH mode '${mode}' is not one this verdict knows: the mode-dependent phases cannot be checked`)
  } else {
    for (const [name, wanted] of Object.entries(expected)) {
      const actual = byName.get(name)
      if (actual !== wanted) {
        failures.push(`the mode-dependent phase '${name}' is '${actual ?? '(absent)'}', but mode '${mode}' requires '${wanted}'`)
      }
    }
  }

  // split-process is required on npm release tags. Any npm-mode branch may opt
  // in through the explicit workflow_dispatch input so the exact candidate can
  // be exercised before a release tag exists; no other manual ref/mode may
  // claim that proof, and a Source Mode or tag-shaped manual request fails
  // explicitly instead of degrading into a green "skipped" run.
  if (runSplitProcess && !(eventName === 'workflow_dispatch' && refOk
    && /^refs\/heads\//u.test(ref) && mode === 'npm')) {
    failures.push('a manual split-process request is allowed only for npm workflow_dispatch on a refs/heads/... branch')
  }
  if (splitProcessTestFile !== '' && !runSplitProcess) {
    failures.push('a manual split-process test-file selector requires --run-split-process')
  }
  if (refOk && expected !== undefined) {
    const wantedCore = expectedSplitProcessCoreStatus(mode, ref, { eventName, runSplitProcess })
    const actualCore = byName.get(SPLIT_PROCESS_CORE_PHASE)
    if (actualCore !== wantedCore) {
      failures.push(`the phase '${SPLIT_PROCESS_CORE_PHASE}' is '${actualCore ?? '(absent)'}', but mode '${mode}' on '${ref}' requires '${wantedCore}'`)
    }
    const wanted = expectedSplitProcessStatus(mode, ref, { eventName, runSplitProcess })
    const actual = byName.get(SPLIT_PROCESS_PHASE)
    if (actual !== wanted) {
      failures.push(`the phase '${SPLIT_PROCESS_PHASE}' is '${actual ?? '(absent)'}', but mode '${mode}' on '${ref}' requires '${wanted}'`)
    }
    const wantedUpgrade = expectedSplitProcessUpgradeStatus(mode, ref, { eventName, runSplitProcess, splitProcessTestFile })
    const actualUpgrade = byName.get(SPLIT_PROCESS_UPGRADE_PHASE)
    if (actualUpgrade !== wantedUpgrade) {
      failures.push(`the phase '${SPLIT_PROCESS_UPGRADE_PHASE}' is '${actualUpgrade ?? '(absent)'}', but mode '${mode}' on '${ref}' requires '${wantedUpgrade}'`)
    }
  }

  // The start instant is optional. When it IS given it must be usable: the
  // shell treats an empty operand as zero, which once produced a
  // plausible-looking elapsed time for a run that never started.
  let elapsedSeconds = null
  if (started !== undefined) {
    const seconds = Number(started)
    if (started === '' || !Number.isInteger(seconds) || seconds <= 0) {
      failures.push(`the DAG start instant is unusable (got ${JSON.stringify(started)}): the elapsed time cannot be reported`)
    } else {
      elapsedSeconds = Math.floor(Date.now() / 1000) - seconds
    }
  }

  const lines = ['phase                         result']
  const modePhases = Object.hasOwn(MODE_STATUS, mode)
    ? [...Object.keys(MODE_STATUS[mode]), SPLIT_PROCESS_CORE_PHASE, SPLIT_PROCESS_PHASE, SPLIT_PROCESS_UPGRADE_PHASE]
    : []
  const shown = [...required, ...modePhases, ...phases.map(phase => phase.name)]
  const seen = new Set()
  for (const name of shown) {
    if (seen.has(name)) continue
    seen.add(name)
    lines.push(`${name.padEnd(29)} ${byName.get(name) ?? '(absent)'}`)
  }
  if (elapsedSeconds !== null) {
    lines.push('')
    lines.push(`whole pipeline                ${elapsedSeconds}s`)
  }
  return { ok: failures.length === 0, failures, lines, elapsedSeconds }
}

/** Parse `--phase <name>=<result>` pairs. */
export function parsePhases(args) {
  const phases = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '--phase') continue
    const value = args[index + 1]
    if (typeof value !== 'string') fail('--phase needs a <name>=<result> value')
    const separator = value.lastIndexOf('=')
    if (separator === -1) fail(`a phase must be written as <name>=<result>, got: ${value}`)
    const name = value.slice(0, separator)
    const result = value.slice(separator + 1)
    if (name === '') fail(`a phase must be written as <name>=<result>, got: ${value}`)
    if (!RESULT_VALUES.has(result)) {
      fail(`the phase '${name}' has the unknown result '${result}'; expected one of ${[...RESULT_VALUES].join(', ')}`)
    }
    phases.push({ name, result })
  }
  return phases
}

function main() {
  const args = process.argv.slice(2)
  const role = args[0]
  if (role !== 'qualify' && role !== 'summary') {
    console.error('usage: node scripts/ci-verdict.mjs <qualify|summary> --mode <npm|source> --ref <github-ref> [--event <event>] [--run-split-process] [--split-process-test-file <file>] [--release] [--started <epoch>] --phase <job>=<result>...')
    process.exit(2)
  }
  const valueOf = (name) => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }
  const mode = valueOf('--mode')
  if (mode === undefined) fail('--mode is required: the mode-dependent phases cannot be checked without it')
  const ref = valueOf('--ref')
  if (ref === undefined || ref === '') {
    fail('--ref is required: the split-process expectation depends on the actual GitHub ref')
  }
  if (!isSupportedRef(ref)) {
    fail(`--ref '${ref}' is not a supported GitHub ref (expected refs/heads/..., refs/tags/... or refs/pull/<n>/merge)`)
  }
  const phases = parsePhases(args)
  if (phases.length === 0) fail('--phase is required: a verdict over no phases is not a verdict')
  const decision = verdict({
    role,
    mode,
    ref,
    eventName: valueOf('--event') ?? process.env.GITHUB_EVENT_NAME ?? '',
    runSplitProcess: args.includes('--run-split-process'),
    splitProcessTestFile: valueOf('--split-process-test-file') ?? '',
    phases,
    release: args.includes('--release'),
    started: valueOf('--started'),
  })
  console.log(decision.lines.join('\n'))
  if (!decision.ok) {
    console.error(`\nthe run did NOT qualify (${decision.failures.length}):`)
    for (const failure of decision.failures) console.error(`  - ${failure}`)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`CI_VERDICT_FAILURE: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
