/**
 * The CI pipeline's OWN decisions: how a job prepares its dependencies, and
 * whether a run qualifies.
 *
 * Both are decisions that a green job list cannot make for you:
 *
 *   - a job that installs from the registry while the run claims Source Mode
 *     is testing a different dependency graph, and nothing about its own
 *     result says so;
 *   - a verdict that accepts `skipped` as success describes a pipeline where
 *     the tests, the typecheck or the qualification never happened.
 *
 * So the decisions are scripts, and these cases are the ones that must FAIL.
 *
 * @module @xmoon76/dsh-pi-tui/test/tooling/ci-pipeline.test
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { parse as parseYaml } from 'yaml'

import { depsPlan, planEnvironment, runPlan } from '../../scripts/ci-deps.mjs'
import {
  MODE_STATUS,
  RELEASE_PHASES,
  REQUIRED_PHASES,
  SPLIT_PROCESS_PHASE,
  SUMMARY_EXTRA_PHASES,
  expectedSplitProcessStatus,
  isSupportedRef,
  parsePhases,
  verdict,
} from '../../scripts/ci-verdict.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const VERDICT_SCRIPT = join(ROOT, 'scripts', 'ci-verdict.mjs')
const PR_REF = 'refs/pull/464/merge'
const RELEASE_REF = 'refs/tags/v0.5.5'

/** Every required phase at one result, plus the mode-dependent phases. */
function phasesAt(result, { mode = 'npm', ref = PR_REF, extra = {} } = {}) {
  return [
    ...REQUIRED_PHASES.map(name => ({ name, result })),
    ...(mode === 'npm'
      ? [
          { name: 'prepare-dsh-source', result: 'skipped' },
          { name: 'client-family-compat', result: 'success' },
          { name: 'fresh-profile', result: 'success' },
        ]
      : [
          { name: 'prepare-dsh-source', result: 'success' },
          { name: 'client-family-compat', result: 'skipped' },
          { name: 'fresh-profile', result: 'skipped' },
        ]),
    { name: SPLIT_PROCESS_PHASE, result: expectedSplitProcessStatus(mode, ref) },
    ...Object.entries(extra).map(([name, value]) => ({ name, result: value })),
  ]
}

/** Set the split-process result, or remove it when `result` is `absent`. */
function withSplitProcess(phases, result) {
  if (result === 'absent') return phases.filter(phase => phase.name !== SPLIT_PROCESS_PHASE)
  return phases.map(phase => phase.name === SPLIT_PROCESS_PHASE ? { ...phase, result } : phase)
}

/** Run the verdict CLI. */
function cli(args) {
  const result = spawnSync(process.execPath, [VERDICT_SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** The CLI arguments for one full phase set. */
function cliPhases(phases) {
  return phases.flatMap(phase => ['--phase', `${phase.name}=${phase.result}`])
}

// ---------------------------------------------------------------------------
// The dependency preparation.
// ---------------------------------------------------------------------------

test('npm mode installs from the registry and skips nothing', () => {
  const plan = depsPlan({ mode: 'npm', workspace: '/w' })
  assert.deepEqual(plan.commands, [['pnpm', 'install', '--frozen-lockfile']])
  assert.equal(plan.env.NPM_CONFIG_REGISTRY, 'https://registry.npmjs.org/')
  assert.equal(plan.env.TARBALL_SMOKE_SKIP_INSTALL, undefined,
    'the npm path must NOT skip the tarball install')
})

test('source mode installs the PINNED distribution, not the registry', () => {
  const plan = depsPlan({ mode: 'source', distribution: '/pack', workspace: '/w' })
  const [command, ...args] = plan.commands[0]
  assert.equal(command, 'node')
  assert.ok(args.some(argument => argument.endsWith('scripts/prepare-dsh-test-environment.mjs')), JSON.stringify(args))
  assert.deepEqual(args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2), ['--mode', 'source'])
  assert.deepEqual(args.slice(args.indexOf('--distribution'), args.indexOf('--distribution') + 2), ['--distribution', '/pack'])
  assert.ok(args.includes('test/compat/dsh-source.json'), 'the pinned configuration is part of the plan')
  assert.equal(plan.env.TARBALL_SMOKE_SKIP_INSTALL, '1',
    'the packed package must not install its own DSH peer when the distribution is already in the workspace')
})

test('source mode WITHOUT the pinned distribution FAILS', () => {
  // The place the boundary lives: a source job that would fall back to the
  // registry is testing a different dependency graph.
  assert.throws(() => depsPlan({ mode: 'source', workspace: '/w' }), /source mode requires --distribution/u)
  assert.throws(() => depsPlan({ mode: 'source', distribution: '', workspace: '/w' }), /source mode requires --distribution/u)
})

test('an UNKNOWN mode is refused rather than installed as npm', () => {
  assert.throws(() => depsPlan({ mode: 'registry', workspace: '/w' }), /not one this pipeline prepares dependencies for/u)
})

// ---------------------------------------------------------------------------
// The final verdict.
// ---------------------------------------------------------------------------

test('a fully successful npm PR run qualifies with split-process skipped', () => {
  const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases: phasesAt('success') })
  assert.deepEqual(decision.failures, [])
  assert.equal(decision.ok, true)
})

test('a fully successful npm release-tag run qualifies with split-process success', () => {
  const decision = verdict({ role: 'qualify', mode: 'npm', ref: RELEASE_REF, phases: phasesAt('success', { ref: RELEASE_REF }) })
  assert.deepEqual(decision.failures, [])
  assert.equal(decision.ok, true)
})

test('workflow_dispatch runs split-process on the selected npm branch only when explicitly requested', () => {
  const mainRef = 'refs/heads/main'
  const featureRef = 'refs/heads/fix/split-ci'
  const requested = { eventName: 'workflow_dispatch', runSplitProcess: true }
  assert.equal(expectedSplitProcessStatus('npm', mainRef, requested), 'success')
  assert.equal(expectedSplitProcessStatus('npm', featureRef, requested), 'success',
    'any npm-mode refs/heads/... branch may run the full candidate-backed proof')
  assert.equal(expectedSplitProcessStatus('npm', 'refs/heads/next', requested), 'success')
  assert.equal(expectedSplitProcessStatus('npm', featureRef, { eventName: 'workflow_dispatch' }), 'skipped')
  assert.equal(expectedSplitProcessStatus('npm', PR_REF, requested), 'skipped')
  assert.equal(expectedSplitProcessStatus('source', mainRef, requested), 'skipped')

  const passingPhases = withSplitProcess(phasesAt('success', { ref: featureRef }), 'success')
  const passing = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: featureRef,
    eventName: 'workflow_dispatch',
    runSplitProcess: true,
    phases: passingPhases,
  })
  assert.equal(passing.ok, true, passing.failures.join('; '))
  const cliPass = cli([
    'qualify', '--mode', 'npm', '--ref', featureRef, '--event', 'workflow_dispatch', '--run-split-process',
    ...cliPhases(passingPhases),
  ])
  assert.equal(cliPass.status, 0, cliPass.stderr)

  const summaryPass = cli([
    'summary', '--mode', 'npm', '--ref', featureRef, '--event', 'workflow_dispatch', '--run-split-process',
    ...cliPhases([...passingPhases, { name: 'qualified', result: 'success' }]),
  ])
  assert.equal(summaryPass.status, 0, summaryPass.stderr)

  const omitted = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: featureRef,
    eventName: 'workflow_dispatch',
    runSplitProcess: true,
    phases: withSplitProcess(phasesAt('success', { ref: featureRef }), 'skipped'),
  })
  assert.equal(omitted.ok, false, 'the requested manual proof must not silently skip')
  assert.match(omitted.failures.join('\n'), /'split-process' is 'skipped'.*requires 'success'/u)

  const forged = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: featureRef,
    eventName: 'push',
    runSplitProcess: true,
    phases: phasesAt('success', { ref: featureRef }),
  })
  assert.equal(forged.ok, false, 'the opt-in must be valid only for workflow_dispatch')
  assert.match(forged.failures.join('\n'), /manual split-process request/u)

  // A manual request that cannot be honored must FAIL instead of silently
  // degrading into the ordinary skipped status.
  for (const [name, mode, ref, eventName] of [
    ['Source Mode', 'source', featureRef, 'workflow_dispatch'],
    ['tag dispatch', 'npm', RELEASE_REF, 'workflow_dispatch'],
    ['pull-request ref', 'npm', PR_REF, 'workflow_dispatch'],
  ]) {
    const decision = verdict({
      role: 'qualify',
      mode,
      ref,
      eventName,
      runSplitProcess: true,
      phases: phasesAt('success', { mode, ref }),
    })
    assert.equal(decision.ok, false, `${name}: a manual request must be rejected, not skipped`)
    assert.match(decision.failures.join('\n'), /manual split-process request/u, name)
  }
})

test('mise-toolchain is required in both npm and source modes', () => {
  for (const mode of ['npm', 'source']) {
    const phases = phasesAt('success', { mode }).map(phase =>
      phase.name === 'mise-toolchain' ? { ...phase, result: 'skipped' } : phase)
    const decision = verdict({ role: 'qualify', mode, ref: PR_REF, phases })
    assert.equal(decision.ok, false, `${mode} mode must not qualify without the mise contract`)
    assert.match(decision.failures.join('\n'), /'mise-toolchain' is 'skipped'/u)
  }
})

test('a fully successful source run qualifies with the source mode-statuses', () => {
  const decision = verdict({ role: 'qualify', mode: 'source', ref: RELEASE_REF, phases: phasesAt('success', { mode: 'source', ref: RELEASE_REF }) })
  assert.deepEqual(decision.failures, [])
})

test('SKIPPED, FAILED and CANCELLED are not success for a required phase', () => {
  for (const result of ['skipped', 'failure', 'cancelled']) {
    const phases = phasesAt('success')
    phases[0] = { name: phases[0].name, result }
    const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases })
    assert.equal(decision.ok, false, `'${result}' must not qualify`)
    assert.match(decision.failures.join('\n'), new RegExp(`is '${result}', not 'success'`, 'u'))
  }
})

test('an ABSENT phase is a failure, not a pass', () => {
  const phases = phasesAt('success').filter(phase => phase.name !== 'aggregate')
  const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases })
  assert.equal(decision.ok, false)
  assert.match(decision.failures.join('\n'), /'aggregate' was not reported/u)
})

test('a mode-dependent phase with the WRONG status is a failure', () => {
  // The directions are different bugs and all must be caught: a source run
  // whose pinned pack was skipped has no graph to qualify against, and an npm
  // run whose client-family gate was skipped dropped a check.
  const sourceWrong = phasesAt('success', { mode: 'source', ref: PR_REF })
  sourceWrong.find(phase => phase.name === 'prepare-dsh-source').result = 'skipped'
  assert.equal(verdict({ role: 'qualify', mode: 'source', ref: PR_REF, phases: sourceWrong }).ok, false)

  const npmWrong = phasesAt('success')
  npmWrong.find(phase => phase.name === 'client-family-compat').result = 'skipped'
  const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases: npmWrong })
  assert.equal(decision.ok, false)
  assert.match(decision.failures.join('\n'), /requires 'success'/u)
})

test('split-process has exactly one expected status per mode and actual ref', () => {
  assert.equal(expectedSplitProcessStatus('npm', PR_REF), 'skipped')
  assert.equal(expectedSplitProcessStatus('npm', 'refs/heads/main'), 'skipped')
  assert.equal(expectedSplitProcessStatus('npm', 'refs/heads/next'), 'skipped')
  assert.equal(expectedSplitProcessStatus('npm', 'refs/heads/fix/split-ci',
    { eventName: 'workflow_dispatch', runSplitProcess: true }), 'success')
  assert.equal(expectedSplitProcessStatus('npm', 'refs/heads/fix/split-ci',
    { eventName: 'workflow_dispatch' }), 'skipped')
  assert.equal(expectedSplitProcessStatus('npm', RELEASE_REF, { eventName: 'push' }), 'success')
  assert.equal(expectedSplitProcessStatus('npm', 'refs/tags/next-v0.5.5-alpha.1', { eventName: 'push' }), 'success')
  assert.equal(expectedSplitProcessStatus('npm', RELEASE_REF, { eventName: 'workflow_dispatch' }), 'skipped',
    'manually dispatching a tag must not impersonate the release push')
  assert.equal(expectedSplitProcessStatus('source', PR_REF), 'skipped')
  assert.equal(expectedSplitProcessStatus('source', 'refs/tags/v0.5.5'), 'skipped')
  assert.equal(isSupportedRef(PR_REF), true)
  assert.equal(isSupportedRef('refs/heads/main'), true)
  assert.equal(isSupportedRef('refs/heads/feature/nested-name'), true)
  assert.equal(isSupportedRef(RELEASE_REF), true)
  assert.equal(isSupportedRef('refs/pull/464'), false)
  assert.equal(isSupportedRef('main'), false)
  assert.equal(isSupportedRef(''), false)
  assert.equal(isSupportedRef(undefined), false)
  // These are ref-format failures, not merely "unknown prefixes": Git itself
  // rejects them, and a forged CLI value must not become a skipped PR proof.
  for (const invalid of [
    'refs/heads/a..b',
    'refs/heads/..',
    'refs/tags/v1.lock',
    'refs/heads/@{bad',
    'refs/heads/foo.',
    'refs/heads/foo//bar',
  ]) {
    assert.equal(isSupportedRef(invalid), false, `${invalid} must be rejected`)
  }
})

test('the split-process truth table is fail-closed in both directions', () => {
  const cases = [
    // Ordinary refs: the proof MUST be skipped.
    { name: 'PR npm skipped', mode: 'npm', ref: PR_REF, split: 'skipped', ok: true },
    { name: 'main npm skipped', mode: 'npm', ref: 'refs/heads/main', split: 'skipped', ok: true },
    { name: 'next npm skipped', mode: 'npm', ref: 'refs/heads/next', split: 'skipped', ok: true },
    // Explicit manual branch dispatch: any npm-mode refs/heads/... branch may
    // request the proof, and the requested result is mandatory.
    {
      name: 'feature dispatch requested success', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', runSplitProcess: true, split: 'success', ok: true,
    },
    {
      name: 'feature dispatch requested skipped fails', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', runSplitProcess: true, split: 'skipped', ok: false,
    },
    {
      name: 'feature dispatch without input skipped', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', split: 'skipped', ok: true,
    },
    {
      name: 'main dispatch requested success', mode: 'npm', ref: 'refs/heads/main',
      eventName: 'workflow_dispatch', runSplitProcess: true, split: 'success', ok: true,
    },
    { name: 'PR npm success is drift', mode: 'npm', ref: PR_REF, split: 'success', ok: false },
    { name: 'PR npm failure', mode: 'npm', ref: PR_REF, split: 'failure', ok: false },
    { name: 'PR npm cancelled', mode: 'npm', ref: PR_REF, split: 'cancelled', ok: false },
    { name: 'PR npm absent', mode: 'npm', ref: PR_REF, split: 'absent', ok: false },
    // Release tags: the proof MUST be exactly success.
    { name: 'release tag npm success', mode: 'npm', ref: RELEASE_REF, split: 'success', ok: true },
    { name: 'prerelease tag npm success', mode: 'npm', ref: 'refs/tags/next-v0.5.5-alpha.1', split: 'success', ok: true },
    { name: 'release tag npm skipped', mode: 'npm', ref: RELEASE_REF, split: 'skipped', ok: false },
    { name: 'release tag npm failure', mode: 'npm', ref: RELEASE_REF, split: 'failure', ok: false },
    { name: 'release tag npm cancelled', mode: 'npm', ref: RELEASE_REF, split: 'cancelled', ok: false },
    { name: 'release tag npm absent', mode: 'npm', ref: RELEASE_REF, split: 'absent', ok: false },
    // Source Mode is qualified by its own lanes; it never claims the npm-only proof.
    { name: 'source PR skipped', mode: 'source', ref: PR_REF, split: 'skipped', ok: true },
    { name: 'source release tag skipped', mode: 'source', ref: RELEASE_REF, split: 'skipped', ok: true },
    { name: 'source PR success', mode: 'source', ref: PR_REF, split: 'success', ok: false },
    { name: 'source release tag success', mode: 'source', ref: RELEASE_REF, split: 'success', ok: false },
    { name: 'source release tag failure', mode: 'source', ref: RELEASE_REF, split: 'failure', ok: false },
    { name: 'source release tag cancelled', mode: 'source', ref: RELEASE_REF, split: 'cancelled', ok: false },
    { name: 'source release tag absent', mode: 'source', ref: RELEASE_REF, split: 'absent', ok: false },
  ]
  for (const entry of cases) {
    const phases = withSplitProcess(phasesAt('success', { mode: entry.mode, ref: entry.ref }), entry.split)
    const decision = verdict({
      role: 'qualify',
      mode: entry.mode,
      ref: entry.ref,
      eventName: entry.eventName,
      runSplitProcess: entry.runSplitProcess === true,
      phases,
    })
    assert.equal(decision.ok, entry.ok, `${entry.name}: ${decision.failures.join('; ')}`)
  }
})

test('the optional ecosystem phase never changes the hard-gate verdict', () => {
  // The external pi2dsh probe is informational. Whatever the workflow's
  // continue-on-error projection reports for it — success, failure, skipped or
  // no report at all — the qualification verdict must rest on the hard phases.
  for (const result of ['success', 'failure', 'skipped', undefined]) {
    for (const role of ['qualify', 'summary']) {
      const phases = [
        ...phasesAt('success'),
        ...(result === undefined ? [] : [{ name: 'ecosystem-compat', result }]),
        ...(role === 'summary' ? [{ name: 'qualified', result: 'success' }] : []),
      ]
      const decision = verdict({ role, mode: 'npm', ref: PR_REF, phases })
      assert.equal(decision.ok, true, `${role} with ecosystem=${String(result)}: ${decision.failures.join('; ')}`)
      assert.doesNotMatch(decision.lines.join('\n'), /external pi2dsh compatibility/u,
        'the pipeline summary must not carry a second ecosystem truth')
    }
  }

  // A real hard phase failure still refuses qualification; the optional phase
  // must not mask it.
  const hardFailure = phasesAt('success').map(phase => phase.name === 'build' ? { ...phase, result: 'failure' } : phase)
  const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases: hardFailure })
  assert.equal(decision.ok, false)
  assert.match(decision.failures.join('\n'), /'build' is 'failure'/u)
})

test('the optional ecosystem job is independent, visible and non-blocking', () => {
  const graph = workflow()
  const job = graph.jobs['ecosystem-compat']
  assert.deepEqual(needsOf(job).sort(), ['candidate', 'dsh-context'],
    'the requested probe consumes the candidate independently of formal qualification')
  const manualInput = (graph.on ?? graph['on'])?.workflow_dispatch?.inputs?.run_pi2dsh_compat
  assert.equal(manualInput?.type, 'boolean')
  assert.equal(manualInput.default, false)
  assert.equal(manualInput.required, false)
  assert.match(graph.concurrency.group, /inputs\.run_pi2dsh_compat.*-pi2dsh-manual/u,
    'an explicit external compatibility run is isolated from ordinary pushes')
  assert.equal(job['continue-on-error'], true, 'the job failure stays visible but never fails the workflow')
  assert.equal(job.outputs, undefined, 'there is no disposition transport and therefore no second ecosystem truth')

  const smokeStep = (job.steps ?? []).find(step => typeof step.run === 'string' && step.run.includes('pi2dsh-compat-smoke.mjs'))
  assert.ok(smokeStep, 'the job must run the pi2dsh compatibility smoke')
  assert.match(smokeStep.run, /node scripts\/pi2dsh-compat-smoke\.mjs "\$\{TARBALLS\[0\]\}"/u,
    'the smoke runs the one provisional tarball with no historical flags')
  for (const forbidden of ['--allow-stale-tui-peer', '--skip-unsupported-dsh-peer-on-pr', '--disposition-file', 'DSH_MODE', '|| true']) {
    assert.equal(smokeStep.run.includes(forbidden), false, `the smoke step must not contain ${forbidden}`)
  }
  assert.equal(smokeStep['continue-on-error'], undefined, 'the real smoke step must not swallow its failure')
  assert.equal(smokeStep.if, undefined, 'the real smoke step must run unconditionally inside the job')
  assert.match(smokeStep.env.EXPECTED_SHA256, /needs\.candidate\.outputs\.sha256/u,
    'the probe must re-prove the candidate bytes it downloaded')
  assert.match(smokeStep.env.EXPECTED_TARBALL, /needs\.candidate\.outputs\.tarball/u,
    'the probe must re-prove the candidate filename it downloaded')
  assert.match(smokeStep.run, /sha256sum/u, 'the probe must compare the downloaded digest')
  assert.match(smokeStep.run, /basename/u, 'the probe must compare the downloaded filename')
  assert.equal((job.steps ?? []).some(step => step['continue-on-error'] === true), false,
    'continue-on-error belongs to the JOB, never to a step')

  for (const name of ['qualified', 'publish', 'summary']) {
    assert.equal(needsOf(workspaceJob(name)).includes('ecosystem-compat'), false,
      `${name} must not wait for the optional external probe`)
  }
  for (const name of ['qualified', 'summary']) {
    const verdictStep = graph.jobs[name].steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs'))
    assert.doesNotMatch(verdictStep.run, /ecosystem-compat|ecosystem-disposition/u,
      `${name} must not carry a second ecosystem truth`)
  }
  assert.ok(REQUIRED_PHASES.includes('official-preset-assembly'),
    'the official preset gate stays a hard required phase')
})

test('a missing or malformed GITHUB_REF is a failure, never an implicit PR skip', () => {
  for (const ref of [
    undefined,
    '',
    'main',
    'refs/pull/123',
    'refs/heads/',
    'refs/pull/x/merge',
    'refs/heads/a..b',
    'refs/heads/..',
    'refs/tags/v1.lock',
    'refs/heads/@{bad',
  ]) {
    const decision = verdict({ role: 'qualify', mode: 'npm', ref, phases: phasesAt('success') })
    assert.equal(decision.ok, false, `ref=${JSON.stringify(ref)} must fail`)
    assert.match(decision.failures.join('\n'), /missing or not a supported ref/u)
  }

  const args = cliPhases(phasesAt('success'))
  const missing = cli(['qualify', '--mode', 'npm', ...args])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /--ref is required/u)

  const empty = cli(['qualify', '--mode', 'npm', '--ref', '', ...args])
  assert.equal(empty.status, 1)
  assert.match(empty.stderr, /--ref is required/u)

  const invalid = cli(['qualify', '--mode', 'npm', '--ref', 'main', ...args])
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /not a supported GitHub ref/u)

  const malformed = cli(['qualify', '--mode', 'npm', '--ref', 'refs/heads/a..b', ...args])
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /not a supported GitHub ref/u)

  const summaryArgs = cliPhases(phasesAt('success', { extra: { qualified: 'success' } }))
  const summaryMissing = cli(['summary', '--mode', 'npm', ...summaryArgs])
  assert.equal(summaryMissing.status, 1)
  assert.match(summaryMissing.stderr, /--ref is required/u)
})

test('an UNKNOWN mode cannot be qualified, including object-prototype names', () => {
  for (const mode of ['hybrid', 'constructor', 'toString', '__proto__']) {
    const decision = verdict({ role: 'qualify', mode, ref: PR_REF, phases: phasesAt('success') })
    assert.equal(decision.ok, false, `mode=${mode} must fail`)
    assert.match(decision.failures.join('\n'), /not one this verdict knows/u)
  }
  const cliResult = cli(['qualify', '--mode', 'constructor', '--ref', PR_REF, ...cliPhases(phasesAt('success'))])
  assert.equal(cliResult.status, 1)
  assert.match(cliResult.stderr, /not one this verdict knows/u)
})

test('the release phases are required only on a release tag', () => {
  const withoutRelease = verdict({ role: 'qualify', mode: 'npm', ref: RELEASE_REF, phases: phasesAt('success', { ref: RELEASE_REF }) })
  assert.equal(withoutRelease.ok, true, 'a PR does not run the release jobs')

  const withRelease = verdict({ role: 'qualify', mode: 'npm', ref: RELEASE_REF, phases: phasesAt('success', { ref: RELEASE_REF }), release: true })
  assert.equal(withRelease.ok, false)
  for (const phase of RELEASE_PHASES) {
    assert.match(withRelease.failures.join('\n'), new RegExp(`'${phase}' was not reported`, 'u'))
  }

  const complete = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: RELEASE_REF,
    release: true,
    phases: phasesAt('success', { ref: RELEASE_REF, extra: Object.fromEntries(RELEASE_PHASES.map(name => [name, 'success'])) }),
  })
  assert.equal(complete.ok, true)
})

test('the SUMMARY additionally requires the qualified artifact', () => {
  const summary = verdict({ role: 'summary', mode: 'npm', ref: PR_REF, phases: phasesAt('success') })
  assert.equal(summary.ok, false)
  assert.match(summary.failures.join('\n'), /'qualified' was not reported/u)
  const withQualified = verdict({ role: 'summary', mode: 'npm', ref: PR_REF, phases: phasesAt('success', { extra: { qualified: 'success' } }) })
  assert.equal(withQualified.ok, true)
  assert.deepEqual(SUMMARY_EXTRA_PHASES, ['qualified'])
})

test('an unusable start instant is a diagnosis, not an elapsed time', () => {
  // The shell treats an empty operand as zero, which once produced a
  // plausible-looking elapsed time for a run that never started.
  for (const started of ['', '0', 'yesterday']) {
    const decision = verdict({ role: 'summary', mode: 'npm', ref: PR_REF, phases: phasesAt('success', { extra: { qualified: 'success' } }), started })
    assert.equal(decision.ok, false, `started=${JSON.stringify(started)} must fail`)
    assert.match(decision.failures.join('\n'), /start instant is unusable/u)
  }
  const now = Math.floor(Date.now() / 1000) - 10
  const decision = verdict({ role: 'summary', mode: 'npm', ref: PR_REF, phases: phasesAt('success', { extra: { qualified: 'success' } }), started: String(now) })
  assert.equal(decision.ok, true)
  assert.ok(decision.elapsedSeconds !== null && decision.elapsedSeconds >= 10)
})

test('the phase parser refuses an unknown result instead of treating it as not-failed', () => {
  assert.deepEqual(parsePhases(['--phase', 'build=success']), [{ name: 'build', result: 'success' }])
  assert.throws(() => parsePhases(['--phase', 'build=']), /unknown result/u)
  assert.throws(() => parsePhases(['--phase', 'build']), /<name>=<result>/u)
})

test('the CLI exits non-zero on a failed phase and zero on a full success', () => {
  const args = cliPhases(phasesAt('success'))
  const ok = cli(['qualify', '--mode', 'npm', '--ref', PR_REF, ...args])
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /phase\s+result/u)

  const failed = args.map(entry => (entry === 'build=success' ? 'build=failure' : entry))
  const bad = cli(['qualify', '--mode', 'npm', '--ref', PR_REF, ...failed])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /did NOT qualify/u)
})

// ---------------------------------------------------------------------------
// The verdict's phase names ARE the workflow's job ids.
//
// A renamed job must not silently drop out of the verdict: the list is
// checked against the parsed workflow, not against a comment.
// ---------------------------------------------------------------------------

test('every phase the verdict names is a job in ci.yml, and every blocking job is named', () => {
  const workflow = parseYaml(readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'))
  const jobs = new Set(Object.keys(workflow.jobs))
  for (const name of [...REQUIRED_PHASES, ...SUMMARY_EXTRA_PHASES, ...RELEASE_PHASES,
    ...Object.values(MODE_STATUS).flatMap(status => Object.keys(status)),
    SPLIT_PROCESS_PHASE]) {
    assert.ok(jobs.has(name), `the verdict requires '${name}', which is not a job in ci.yml`)
  }
  // And the reverse direction: a job that gates publication must be in the
  // verdict. `publish`/`release` are tag-only and are covered by
  // RELEASE_PHASES; everything else that `qualified` waits for must be named.
  const qualifiedNeeds = Array.isArray(workflow.jobs.qualified.needs) ? workflow.jobs.qualified.needs : [workflow.jobs.qualified.needs]
  for (const need of qualifiedNeeds) {
    assert.ok(
      REQUIRED_PHASES.includes(need) || need === SPLIT_PROCESS_PHASE || Object.values(MODE_STATUS).some(status => need in status),
      `'qualified' waits for '${need}', but the verdict does not require it`,
    )
  }
})

// ---------------------------------------------------------------------------
// The workflow's STRUCTURE, as a contract.
//
// These are static gates over `ci.yml`. They replace nothing: the run itself
// proves the behaviour. What they protect is the SHAPE of the graph, which a
// green run cannot report on — a missing `needs` edge or an unchecked status
// is invisible until the day the skipped job silently publishes something.
// ---------------------------------------------------------------------------

/** The parsed workflow. */
function workflow() {
  return parseYaml(readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'))
}

/** One job of the parsed workflow. */
function workspaceJob(name) {
  return workflow().jobs[name]
}

/** A job's needs, normalised to an array. */
function needsOf(job) {
  return Array.isArray(job.needs) ? job.needs : [job.needs].filter(Boolean)
}

test('the accelerated jobs have exactly one build and artifact producer', () => {
  const jobs = workflow().jobs
  for (const name of ['build', 'typecheck', 'product-shard', 'aggregate', 'candidate', 'qualify', 'split-process', 'qualified']) {
    assert.ok(name in jobs, `the accelerated DAG is missing '${name}'`)
  }
  // One build, one pack. A second `pnpm build` anywhere else means a consumer
  // rebuilds instead of proving the build it received; a second physical pack
  // would create a second artifact identity.
  const builders = Object.entries(jobs)
    .filter(([, job]) => (job.steps ?? []).some(step => typeof step.run === 'string' && /^\s*pnpm (clean && pnpm clean:fork && pnpm )?build$/mu.test(step.run)))
  assert.deepEqual(builders.map(([name]) => name), ['build'])
  const packers = Object.entries(jobs)
    .filter(([, job]) => (job.steps ?? []).some(step => typeof step.run === 'string' && /^\s*pnpm pack:artifact$/mu.test(step.run)))
  assert.deepEqual(packers.map(([name]) => name), ['candidate'])
})

test('every downstream consumer downloads a real candidate artifact and re-proves it', () => {
  // `provisional` is what the post-qualification gates read; the optional
  // ecosystem probe runs before qualification and reads the `candidate`
  // artifact (the exact same tarball bytes that qualify later republishes).
  // The final `dsh-pi-tui-tarball` is the only publishable one.
  const jobs = workflow().jobs
  for (const name of ['compat-smoke', 'official-preset-assembly', 'runtime-boundary']) {
    const steps = jobs[name].steps
    const download = steps.find(step => step.uses === 'actions/download-artifact@v8' && step.with?.path === 'tarball')
    assert.equal(download?.with?.name, 'dsh-pi-tui-provisional', `${name} must consume the provisional artifact`)
  }
  const ecosystem = jobs['ecosystem-compat'].steps
  const ecosystemDownload = ecosystem.find(step => step.uses === 'actions/download-artifact@v8' && step.with?.path === 'tarball')
  assert.equal(ecosystemDownload?.with?.name, 'dsh-pi-tui-candidate',
    'the optional probe runs before qualification, so it consumes the candidate producer')
  // And the publish path reads ONLY the qualified artifact.
  for (const name of ['publish', 'release']) {
    const steps = jobs[name].steps
    const download = steps.find(step => step.uses === 'actions/download-artifact@v8' && /tarball|release-assets/u.test(step.with?.path ?? ''))
    assert.equal(download.with.name, 'dsh-pi-tui-tarball', `${name} must consume the FINAL artifact`)
  }
})

test('the qualified job uploads the artifact the publish path reads', () => {
  const jobs = workflow().jobs
  const upload = jobs.qualified.steps.find(step => step.uses === 'actions/upload-artifact@v7')
  assert.equal(upload.with.name, 'dsh-pi-tui-tarball')
  assert.match(upload.with.path, /\$\{\{ env\.QUALIFIED_TARBALL \}\}/u,
    'the artifact must be uploaded from its own path, keeping the package basename')
  // No rebuild inside the final gate: it re-proves and uploads bytes only.
  assert.equal((jobs.qualified.steps ?? []).some(step => typeof step.run === 'string' && /pnpm (pack|build)\b/u.test(step.run)), false)
})

test('the fresh-profile job consumes the event-selected DSH matrix and preserves release qualification', () => {
  const jobs = workflow().jobs
  const job = jobs['fresh-profile']
  assert.ok(job, 'the fresh-profile job must exist in ci.yml')
  assert.equal(jobs['dsh-context'].outputs.fresh_profile_matrix, '${{ steps.context.outputs.fresh_profile_matrix }}')
  assert.equal(job.strategy.matrix, '${{ fromJSON(needs.dsh-context.outputs.fresh_profile_matrix) }}',
    'the Fresh gate must consume the matrix resolved from the current compatibility row')
  const manualInput = (workflow().on ?? workflow()['on'])?.workflow_dispatch?.inputs?.run_macos_fresh_profile
  assert.equal(manualInput?.type, 'boolean')
  assert.equal(manualInput.default, false)
  assert.equal(manualInput.required, false)
  const contextStep = jobs['dsh-context'].steps.find(step => step.id === 'context')
  assert.equal(contextStep.env.RUN_MACOS_FRESH_PROFILE, '${{ inputs.run_macos_fresh_profile }}')
  assert.match(workflow().concurrency.group, /inputs\.run_macos_fresh_profile.*-macos-manual/u,
    'manual macOS qualification must have a different concurrency group from ordinary pushes')
  assert.equal(job['continue-on-error'], undefined,
    'a cancelled/failed Fresh platform can never be treated as green')
  assert.match(job.if, /needs\.dsh-context\.result == 'success'/u)
  assert.match(job.if, /needs\.candidate\.result == 'success'/u)
  assert.match(job.if, /needs\.dsh-context\.outputs\.mode == 'npm'/u,
    'the npm-only gate must state its mode; Source Mode is an explicit skipped case')
  const download = job.steps.find(step => step.uses === 'actions/download-artifact@v8' && step.with?.path === 'candidate')
  assert.equal(download?.with?.name, 'dsh-pi-tui-candidate',
    'the Fresh gate must install the raw CI candidate artifact')
  const run = job.steps.find(step => typeof step.run === 'string' && step.run.includes('pnpm smoke:fresh-profile'))
  assert.ok(run, 'the job must run the fresh-profile smoke against the candidate')
  assert.match(run.run, /pnpm smoke:fresh-profile -- "\$CANDIDATE" --dsh "\$DSH_TARGET"/u)
  const prove = job.steps.find(step => typeof step.name === 'string' && step.name.startsWith('Resolve and prove the candidate'))
  assert.match(prove.run, /needs\.candidate\.outputs\.sha256/u)
  assert.match(prove.run, /needs\.candidate\.outputs\.tarball/u)
  assert.match(prove.run, /echo "CANDIDATE=\$GITHUB_WORKSPACE\/\$\{TARBALLS\[0\]\}"/u,
    'the Fresh gate receives an absolute candidate path, never a cwd-relative artifact path')
  const reprove = job.steps.find(step => typeof step.name === 'string' && step.name.startsWith('Re-prove the candidate'))
  assert.match(reprove.run, /createHash\('sha256'\)/u, 'the candidate bytes must be re-proved after the gate')
  const failureUpload = job.steps.find(step => step.uses === 'actions/upload-artifact@v7')
  assert.equal(failureUpload.if, 'failure()')
  assert.equal(failureUpload.with.name, 'fresh-profile-failure-${{ matrix.os }}-${{ matrix.dsh }}')
  const qualifiedNeeds = needsOf(jobs.qualified)
  assert.ok(qualifiedNeeds.includes('fresh-profile'), 'qualified must wait for the fresh-profile gate')
  const qualifiedVerdict = jobs.qualified.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs qualify'))
  assert.match(qualifiedVerdict.run, /--phase "fresh-profile=\$\{\{ needs\['fresh-profile'\]\.result \}\}"/u)
  const summaryVerdict = jobs.summary.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs summary'))
  assert.match(summaryVerdict.run, /--phase "fresh-profile=\$\{\{ needs\['fresh-profile'\]\.result \}\}"/u)
  assert.ok(needsOf(jobs.publish).includes('fresh-profile'), 'publish must explicitly depend on fresh-profile')
  assert.match(jobs.publish.if, /needs\.fresh-profile\.result == 'success'/u,
    'publish must fail closed when the fresh-profile gate failed or was skipped')
})

test('the fresh-profile phase is fail-closed for every npm result except success', () => {
  const at = result => phasesAt('success').map(phase => phase.name === 'fresh-profile' ? { ...phase, result } : phase)
  for (const result of ['failure', 'cancelled', 'skipped', 'absent']) {
    const phases = result === 'absent'
      ? phasesAt('success').filter(phase => phase.name !== 'fresh-profile')
      : at(result)
    const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases })
    assert.equal(decision.ok, false, `npm fresh-profile ${result} must not qualify`)
    assert.match(decision.failures.join('\n'), /fresh-profile/u)
  }
  const source = verdict({ role: 'qualify', mode: 'source', ref: PR_REF, phases: phasesAt('success', { mode: 'source' }) })
  assert.equal(source.ok, true, 'Source Mode skips the npm-only fresh gate')
  assert.equal(MODE_STATUS.source['fresh-profile'], 'skipped')
})

test('the shard job passes BOTH the partition and the resolved concurrency', () => {
  const job = workflow().jobs['product-shard']
  const run = job.steps.find(step => typeof step.run === 'string' && step.run.includes('run-test-lane.mjs')).run
  assert.match(run, /--shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ needs\.dsh-context\.outputs\.shard_total \}\}/u)
  assert.match(run, /--test-concurrency=\$\{\{ needs\.dsh-context\.outputs\.test_concurrency \}\}/u,
    'the claimed concurrency must reach the runner, or the run reports a level nobody applied')
  assert.match(run, /runner-spec\.mjs/u, 'the applied parameters must be recorded for the aggregate')
  assert.deepEqual(job.strategy['max-parallel'], '${{ fromJSON(needs.dsh-context.outputs.max_parallel) }}')
  assert.deepEqual(job.strategy.matrix.shard, '${{ fromJSON(needs.dsh-context.outputs.shards) }}')
})

test('every job that can be SKIPPED by mode states the mode it needs', () => {
  // `always()` suppresses the implicit success requirement. The reporting jobs
  // are the ones whose STEPS re-check the graph, so they are exempt here — and
  // all three are asserted to delegate to a script below.
  const reporting = new Set(['aggregate', 'summary', 'qualified'])
  const jobs = workflow().jobs
  for (const [name, job] of Object.entries(jobs)) {
    if (typeof job.if !== 'string') continue
    if (!/always\(\)|!cancelled\(\)/u.test(job.if)) continue
    if (!reporting.has(name)) {
      for (const need of needsOf(job)) {
        const checked = job.if.includes(`needs.${need}.result`) || job.if.includes(`needs['${need}'].result`)
        assert.ok(checked, `${name} has an always()/!cancelled() condition but does not check '${need}'`)
      }
    }
  }
  // The aggregate reports on the MATRIX it received: a green aggregate must
  // never hide a failed or skipped shard matrix. It no longer branches on the
  // dependency mode — the proof is structural and mode-independent.
  const aggregateRun = jobs.aggregate.steps.find(step => typeof step.run === 'string' && step.run.includes('SHARD_RESULT')).run
  assert.match(aggregateRun, /if \[ "\$SHARD_RESULT" != "success" \]/u,
    'the aggregate must refuse a shard matrix that did not succeed')
  assert.match(jobs.summary.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict')).run,
    /ci-verdict\.mjs summary/u)
  // The qualification job runs on a failed graph too, so its whole check is
  // the script — not the job-level condition.
  assert.match(jobs.qualified.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict')).run,
    /ci-verdict\.mjs qualify/u)
})

test('the mode-dependent jobs stay in the qualification verdict with their EXACT status', () => {
  // Source needs the pinned distribution built; npm needs the npm-only
  // client-family gate. split-process is its own ref-dependent expectation.
  // Accepting "not failed" would let a source run qualify with no dependency
  // graph, and an npm run qualify with a dropped check.
  //
  // The policy lives in `ci-verdict` (the qualified job must RUN on failure
  // instead of being skipped by a job-level condition), and the job still
  // waits for every one of these jobs.
  assert.deepEqual(MODE_STATUS.npm, {
    'prepare-dsh-source': 'skipped',
    'client-family-compat': 'success',
    'fresh-profile': 'success',
  })
  assert.deepEqual(MODE_STATUS.source, {
    'prepare-dsh-source': 'success',
    'client-family-compat': 'skipped',
    'fresh-profile': 'skipped',
  })
  assert.equal(expectedSplitProcessStatus('npm', RELEASE_REF), 'success')
  assert.equal(expectedSplitProcessStatus('npm', PR_REF), 'skipped')
  assert.equal(expectedSplitProcessStatus('source', RELEASE_REF), 'skipped')
  const expectedPhases = [...REQUIRED_PHASES, ...Object.keys(MODE_STATUS.npm), SPLIT_PROCESS_PHASE]
  const job = workflow().jobs.qualified
  assert.deepEqual(
    new Set(needsOf(job)),
    new Set(expectedPhases),
    'the qualified job must still wait for every verdict phase, including every mode-dependent job',
  )
  const verdictStep = job.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs qualify'))
  assert.ok(verdictStep, 'the qualified job must delegate its verdict to ci-verdict')
  const listed = [...verdictStep.run.matchAll(/--phase "([^"=]+)=/gu)].map(match => match[1])
  assert.deepEqual(
    new Set(listed),
    new Set(expectedPhases),
    'the verdict must be given every phase the script requires, including every mode-dependent job',
  )
  assert.match(verdictStep.run, /--mode "\$DSH_MODE"/u)
  assert.match(verdictStep.run, /--ref "\$GITHUB_REF"/u,
    'the verdict must receive the actual GitHub ref, not a default')
  assert.match(verdictStep.env.DSH_MODE, /outputs\.mode/u,
    'the verdict must receive the mode the run resolved, not a default')

  const summaryStep = workflow().jobs.summary.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs summary'))
  assert.match(summaryStep.run, /--ref "\$GITHUB_REF"/u,
    'the summary verdict must use the same actual-ref expectation')
})

test('the qualified job RUNS on a failed graph, and the verdict gates before any download or upload', () => {
  const job = workflow().jobs.qualified
  assert.match(job.if, /always\(\)/u,
    'a skipped qualification both hides the missing proof and cannot be re-run by "Re-run failed jobs"')
  assert.doesNotMatch(job.if, /needs\./u,
    'a needs-status gate would skip the job before the verdict can fail it')

  const steps = job.steps
  const verdictIndex = steps.findIndex(step => typeof step.run === 'string' && /ci-verdict\.mjs qualify/u.test(step.run))
  const downloadIndex = steps.findIndex(step => step.uses === 'actions/download-artifact@v8' && step.with?.name === 'dsh-pi-tui-provisional')
  const uploadIndex = steps.findIndex(step => step.uses === 'actions/upload-artifact@v7' && step.with?.name === 'dsh-pi-tui-tarball')
  assert.ok(verdictIndex >= 0, 'the qualification verdict must exist')
  // The verdict is the FIRST executable step: checkout/setup only prepare the
  // runner, and nothing may read, digest or upload a candidate before the
  // proof exists.
  const runSteps = steps.filter(step => typeof step.run === 'string')
  assert.equal(runSteps[0], steps[verdictIndex],
    'the verdict must be the first scripted step of the qualification job')
  assert.ok(downloadIndex > verdictIndex,
    'a failed verdict must stop the job before it looks for a candidate that does not exist')
  assert.ok(uploadIndex > downloadIndex,
    'the publishable artifact must only be uploaded after the candidate was downloaded and re-proved')

  // GitHub runs a step after a failure only when its `if` says so. The verdict
  // is a real gate only if nothing after it is unconditional-by-condition.
  for (const step of steps) {
    assert.equal(step['continue-on-error'], undefined, `${step.name}: no qualification step may continue on error`)
  }
  for (const step of steps.slice(verdictIndex + 1)) {
    assert.equal(step.if, undefined, `${step.name}: no step may be scheduled to run after a failed verdict`)
  }
})

test('the official preset job uploads its failure-only evidence without changing the required phase', () => {
  const job = workflow().jobs['official-preset-assembly']
  assert.ok(REQUIRED_PHASES.includes('official-preset-assembly'))
  assert.equal(job.env.OFFICIAL_PRESETS_FAILURE_EVIDENCE, undefined,
    'runner context is unavailable in job-level env; inject it on the smoke step')
  const runIndex = job.steps.findIndex(step => step.name === 'Run official preset assembly smoke')
  const run = job.steps[runIndex]
  assert.equal(run.env.OFFICIAL_PRESETS_FAILURE_EVIDENCE,
    '${{ runner.temp }}/dsh-pi-tui-official-preset-failure/failure.json')
  const uploadIndex = job.steps.findIndex(step => step.name === 'Upload sanitized official preset failure evidence')
  const upload = job.steps[uploadIndex]
  assert.equal(uploadIndex, runIndex + 1, 'failure evidence uploads immediately after the required smoke')
  assert.equal(upload.if, 'always()')
  assert.equal(upload.uses, 'actions/upload-artifact@v7')
  assert.equal(upload.with.name, 'official-preset-failure')
  assert.equal(upload.with.path, '${{ runner.temp }}/dsh-pi-tui-official-preset-failure/failure.json')
  assert.equal(upload.with['if-no-files-found'], 'ignore', 'successful runs create no placeholder artifact')
  assert.equal(upload.with.overwrite, true)
  assert.equal(upload.with['retention-days'], 7)
})

test('every artifact upload REPLACES its name so a partial re-run can recover', () => {
  // "Re-run failed jobs" re-executes a producer while the successful jobs keep
  // the artifact they already uploaded. A same-name upload without `overwrite`
  // fails on the name (or leaves the old artifact for a consumer to read), so
  // every producer must replace its own artifact.
  const uploads = []
  for (const [jobName, job] of Object.entries(workflow().jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses === 'actions/upload-artifact@v7') uploads.push({ jobName, step })
    }
  }
  assert.ok(uploads.length >= 10, 'every artifact producer in the workflow must be covered')
  for (const { jobName, step } of uploads) {
    assert.equal(step.with?.overwrite, true,
      `${jobName}/${step.with?.name ?? '(unnamed)'} must overwrite a same-name artifact on a re-run`)
  }

  // The shard artifact is identified by its SLOT, never by the attempt: an
  // attempt or run suffix would leave the previous artifact in place and give
  // the aggregate two directories for one shard.
  const shardUpload = workflow().jobs['product-shard'].steps.find(step => step.uses === 'actions/upload-artifact@v7')
  assert.equal(shardUpload.with.name, 'product-shard-${{ matrix.shard }}-node24')
  assert.doesNotMatch(shardUpload.with.name, /attempt/u,
    'an attempt in the artifact name would defeat the stable download pattern')
  assert.equal(shardUpload.if, 'always()', 'a failed shard must still upload its diagnosis')
  assert.equal(shardUpload.with['if-no-files-found'], 'warn',
    'a failed shard with no files must not turn its upload step into a different failure')
})

test('a SUCCESSFUL shard must produce complete diagnostics before uploading', () => {
  // `if-no-files-found: warn` on the always() upload cannot distinguish "this
  // shard succeeded and wrote evidence" from "this shard succeeded and wrote
  // nothing". A success-path check is the gate that stops a stale same-name
  // artifact from standing in for a shard that never recorded its run.
  const steps = workflow().jobs['product-shard'].steps
  const runIndex = steps.findIndex(step => typeof step.run === 'string' && step.run.includes('run-test-lane.mjs'))
  const checkIndex = steps.findIndex(step => typeof step.run === 'string' && step.run.includes('diagnostics/cases.jsonl'))
  const uploadIndex = steps.findIndex(step => step.uses === 'actions/upload-artifact@v7')
  assert.ok(runIndex >= 0, 'the shard run step must exist')
  assert.ok(checkIndex >= 0, 'the success path must check the shard diagnostics')
  assert.ok(uploadIndex >= 0, 'the shard upload step must exist')
  assert.ok(runIndex < checkIndex && checkIndex < uploadIndex,
    'the completeness check must sit between the run and the upload')
  const check = steps[checkIndex]
  assert.equal(check.if, 'success()',
    'the completeness check is a success-path gate; a failed shard still uploads its partial diagnosis')
  for (const file of ['cases.jsonl', 'runner-spec.json', 'effective-params.json']) {
    assert.ok(check.run.includes(file), `the success path must require ${file}`)
  }
})

test('the accelerated DAG keeps Split tag-required and offers an explicit branch manual run', () => {
  const graph = workflow()
  const jobs = graph.jobs
  const tagGated = Object.entries(jobs)
    .filter(([, job]) => typeof job.if === 'string' && job.if.includes("refs/tags/"))
    .map(([name]) => name)
    .sort()
  assert.deepEqual(tagGated, ['publish', 'release', 'release-context', 'release-metadata', 'release-packed-check', 'split-process'])
  for (const name of tagGated) {
    if (name === 'publish' || name === 'release') {
      assert.match(jobs[name].if, /needs\.qualified\.result == 'success'/u, `${name} must still require qualification`)
    }
  }
  const split = jobs['split-process']
  assert.match(split.if, /startsWith\(github\.ref, 'refs\/tags\/'\)/u,
    'every npm release tag must run the Split proof')
  assert.match(split.if, /github\.event_name == 'workflow_dispatch'/u,
    'manual runs may qualify Split without treating every branch push as a proof')
  assert.match(split.if, /startsWith\(github\.ref, 'refs\/heads\/'\)/u,
    'the manual Split proof is allowed on any npm-mode refs/heads/... branch')
  assert.doesNotMatch(split.if, /github\.ref == 'refs\/heads\/main'/u,
    'the manual Split proof must not stay restricted to main')
  assert.match(split.if, /inputs\.run_split_process/u,
    'manual Split qualification must require the explicit workflow input')
  assert.match(split.if, /outputs\.mode == 'npm'/u, 'the Split proof is npm-only')
  assert.match(split.if, /always\(\)/u, 'always() must survive the skipped source-pack dependency')
  assert.equal(split['timeout-minutes'], 60, 'the Split qualification keeps its 60-minute budget')
  assert.equal(split.env.SPLIT_PROCESS_TEST_FILE, '${{ inputs.split_process_test_file }}',
    'the file selector reaches the job through the environment, never through the shell source')
  assert.equal(split.env.PLAYWRIGHT_VERSION, '1.65.1', 'the Browser qualification tool is the pinned Playwright')

  const manual = (graph.on ?? graph['on'])?.workflow_dispatch
  assert.equal(manual?.inputs?.run_split_process?.type, 'boolean')
  assert.equal(manual.inputs.run_split_process.default, false)
  assert.equal(manual.inputs.run_split_process.required, false)
  assert.equal(manual?.inputs?.split_process_test_file?.type, 'string')
  assert.equal(manual.inputs.split_process_test_file.default, '')
  assert.equal(manual.inputs.split_process_test_file.required, false)
  assert.equal(manual.inputs.split_process_case, undefined, 'the retired case-id selector has no alias')

  // The native Vitest Release path: one admission step derives the project and
  // the Browser need from the validated file; the candidate is downloaded to
  // the job-private root outside the checkout, frozen, and re-proved; the ONE
  // execution step runs the native CLI. Only the safe failure record is
  // uploaded, never a raw report directory.
  const steps = split.steps
  const admissionIndex = steps.findIndex(step => step.id === 'split_inputs')
  const browserIndex = steps.findIndex(step => step.name === 'Install the isolated Playwright Chromium qualification tools')
  const downloadIndex = steps.findIndex(step => step.uses === 'actions/download-artifact@v8')
  const identityIndex = steps.findIndex(step => step.id === 'candidate_identity')
  const runIndex = steps.findIndex(step => step.id === 'split_qualification')
  const uploadIndex = steps.findIndex(step => step.name === 'Upload the safe Split qualification failure record')
  const reproveIndex = steps.findIndex(step => step.name === 'Re-prove the candidate was not replaced during qualification')
  assert.ok(admissionIndex >= 0 && browserIndex > admissionIndex && downloadIndex > browserIndex
    && identityIndex > downloadIndex && runIndex > identityIndex && uploadIndex > runIndex && reproveIndex > uploadIndex,
    'admission precedes every download, install and run; the re-proof follows the run')
  assert.equal(steps[downloadIndex].with.name, 'dsh-pi-tui-candidate')
  assert.match(steps[downloadIndex].with.path, /steps\.split_inputs\.outputs\.root/u,
    'the candidate is downloaded outside the checkout')
  assert.equal(steps[browserIndex].if, "${{ steps.split_inputs.outputs.needs_browser == 'true' }}",
    'a non-Browser manual file installs no Browser')
  assert.equal(steps[uploadIndex].with.name, 'split-process-failure')
  assert.match(steps[uploadIndex].with.path, /steps\.split_inputs\.outputs\.root \}\}\/reports\/failure\.json$/u,
    'only the safe failure record is uploaded, never the report directory')
  assert.equal(steps[uploadIndex].with['if-no-files-found'], 'ignore')
  assert.equal(steps[uploadIndex].with.overwrite, true)
  assert.equal(steps[uploadIndex].with['retention-days'], 7)
  assert.equal(steps.filter(step => step.uses === 'actions/upload-artifact@v7').length, 1,
    'the retired Browser evidence upload left no second artifact')
  assert.equal(steps[reproveIndex].if, "${{ always() && steps.candidate_identity.outcome == 'success' }}",
    'the candidate is re-proved even when the run itself failed')
  const run = steps[runIndex].run
  assert.match(run, /pnpm exec vitest list --config vitest\.split\.config\.ts --project "\$project"/u,
    'the native discovery proves the selected file before anything runs')
  assert.match(run, /--passWithNoTests=false --allowOnly=false/u, 'an empty or .only-only run never passes')
  assert.doesNotMatch(run, /smoke:split-process|--case |--suite /u, 'the retired runner has no route left')
  assert.equal(steps[runIndex].env.VALIDATED_PROJECT, '${{ steps.split_inputs.outputs.project }}',
    'the execution step consumes the admitted project, not the raw selector')
  for (const forbidden of ['SPLIT_PROCESS_REQUIRE_WEB_BROWSER', 'SPLIT_PROCESS_REQUIRE_WEB_PRODUCT', 'M5_WEB_PRODUCT_EVIDENCE', 'SPLIT_PROCESS_FAILURE_EVIDENCE']) {
    assert.equal(JSON.stringify(split).includes(forbidden), false, `the retired ${forbidden} env has no writer left`)
  }

  for (const name of ['release-context', 'release-metadata', 'release-packed-check', 'publish', 'release']) {
    assert.match(jobs[name].if, /github\.event_name == 'push'/u,
      `${name} must not run when a tag ref is manually dispatched`)
  }

  const qualifyStep = jobs.qualified.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs qualify'))
  const summaryStep = jobs.summary.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs summary'))
  for (const step of [qualifyStep, summaryStep]) {
    assert.ok(step, 'both CI verdicts must exist')
    assert.match(step.run, /--event "\$GITHUB_EVENT_NAME"/u, 'verdict must receive the GitHub event')
    assert.match(step.run, /SPLIT_PROCESS_ARGS.*--run-split-process/su, 'verdict must receive the manual Split opt-in')
    assert.equal(step.env.SPLIT_PROCESS_TEST_FILE, '${{ inputs.split_process_test_file }}',
      'the verdict consumer receives the selector through the environment')
    assert.match(step.run, /if \[ -n "\$\{SPLIT_PROCESS_TEST_FILE:-\}" \]; then SPLIT_PROCESS_ARGS\+=\(--split-process-file-requested\); fi/u,
      'a non-empty selector is itself a request, and the raw string never reaches the verdict')
    assert.doesNotMatch(step.run, /"\$SPLIT_PROCESS_TEST_FILE"|"\$\{SPLIT_PROCESS_TEST_FILE\}"/u,
      'the unverified selector is never passed as an argument')
  }

  for (const [name, job] of Object.entries(jobs)) {
    const condition = typeof job.if === 'string' ? job.if : ''
    assert.doesNotMatch(condition, /github\.event_name == 'pull_request'/u, `${name} is gated to PR events`)
  }
})

test('a non-empty Split file selector is a request the verdict must honour or refuse', () => {
  // A dispatch that names a file but leaves the boolean off must not read as a
  // legitimate skipped proof: the verdict receives only the boolean
  // "a file was requested" fact, never the unverified string.
  const featureRef = 'refs/heads/fix/split-ci'
  const requested = { eventName: 'workflow_dispatch', splitProcessFileRequested: true }
  assert.equal(expectedSplitProcessStatus('npm', featureRef, requested), 'skipped',
    'the file alone never turns the Split job on; the verdict rejects the request instead')

  const unchecked = verdict({
    role: 'qualify', mode: 'npm', ref: featureRef, ...requested,
    phases: withSplitProcess(phasesAt('success', { ref: featureRef }), 'skipped'),
  })
  assert.equal(unchecked.ok, false, 'a file selector without the boolean must be refused, not skipped through')
  assert.match(unchecked.failures.join('\n'), /manual split-process request/u)

  const both = verdict({
    role: 'qualify', mode: 'npm', ref: featureRef,
    eventName: 'workflow_dispatch', runSplitProcess: true, splitProcessFileRequested: true,
    phases: withSplitProcess(phasesAt('success', { ref: featureRef }), 'success'),
  })
  assert.equal(both.ok, true, both.failures.join('; '))
  assert.equal(both.lines.length > 0, true)

  for (const [name, mode, ref, eventName] of [
    ['Source Mode', 'source', featureRef, 'workflow_dispatch'],
    ['tag dispatch', 'npm', RELEASE_REF, 'workflow_dispatch'],
    ['pull-request ref', 'npm', PR_REF, 'workflow_dispatch'],
    ['branch push', 'npm', featureRef, 'push'],
  ]) {
    const decision = verdict({
      role: 'qualify', mode, ref, eventName, splitProcessFileRequested: true,
      phases: phasesAt('success', { mode, ref }),
    })
    assert.equal(decision.ok, false, `${name}: a file request must be rejected, not skipped`)
    assert.match(decision.failures.join('\n'), /manual split-process request/u, name)
  }

  const args = cliPhases(withSplitProcess(phasesAt('success', { ref: featureRef }), 'success'))
  const cliRefused = cli(['qualify', '--mode', 'npm', '--ref', featureRef, '--event', 'workflow_dispatch', '--split-process-file-requested', ...args])
  assert.equal(cliRefused.status, 1, 'the CLI refuses a file request whose job was skipped')
  assert.match(cliRefused.stderr, /manual split-process request/u)
  const cliAccepted = cli(['qualify', '--mode', 'npm', '--ref', featureRef, '--event', 'workflow_dispatch',
    '--run-split-process', '--split-process-file-requested', ...args])
  assert.equal(cliAccepted.status, 0, cliAccepted.stderr)
  const summaryAccepted = cli(['summary', '--mode', 'npm', '--ref', featureRef, '--event', 'workflow_dispatch',
    '--run-split-process', '--split-process-file-requested', ...cliPhases([...withSplitProcess(phasesAt('success', { ref: featureRef }), 'success'), { name: 'qualified', result: 'success' }])])
  assert.equal(summaryAccepted.status, 0, summaryAccepted.stderr)
})

test('the install RUNS with the planned environment, not merely reporting it', () => {
  // `GITHUB_ENV` is the environment of the LATER steps. Writing the plan's
  // variables there does nothing for the install this script is about to run,
  // so `pnpm install` used to inherit whatever registry the runner had —
  // while every later step read the public one. Asserting `depsPlan().env`
  // alone cannot see that: this case drives a REAL child process and checks
  // what it observed.
  const npm = depsPlan({ mode: 'npm', workspace: '/w' })
  const probe = (plan) => ({
    ...plan,
    commands: [[process.execPath, '-e', 'process.stdout.write(String(process.env.NPM_CONFIG_REGISTRY) + "|" + String(process.env.TARBALL_SMOKE_SKIP_INSTALL))']],
  })
  // The BASE environment is controlled, not inherited: a CI job that already
  // exported a registry (the same workflow does) must not change what this
  // asserts. What is under test is the plan's effect on the child.
  const result = runPlan(probe(npm), { stdio: ['ignore', 'pipe', 'pipe'], base: {} })
  assert.equal(result.status, 0, String(result.stderr))
  assert.equal(String(result.stdout), 'https://registry.npmjs.org/|undefined',
    'the npm install must see the registry pin, and must NOT see the source-only install skip')

  // The same root cause reaches the Source Mode preparation: its exported
  // variables must be in the child's environment too.
  const source = depsPlan({ mode: 'source', distribution: '/pack', workspace: '/w' })
  const sourced = runPlan(probe(source), { stdio: ['ignore', 'pipe', 'pipe'], base: {} })
  assert.equal(sourced.status, 0, String(sourced.stderr))
  assert.equal(String(sourced.stdout), 'undefined|1')
})

test('the inherited environment is preserved, and the plan wins on a conflict', () => {
  // The child still needs PATH, HOME, GITHUB_* and the rest of the job
  // environment; the plan only overrides the variables it decides.
  const plan = depsPlan({ mode: 'npm', workspace: '/w' })
  const environment = planEnvironment(plan, { PATH: '/usr/bin', NPM_CONFIG_REGISTRY: 'http://mirror.invalid/' })
  assert.equal(environment.PATH, '/usr/bin')
  assert.equal(environment.NPM_CONFIG_REGISTRY, 'https://registry.npmjs.org/',
    'a runner-level mirror must not survive the plan')
})

test('the aggregate gates on STRUCTURE and a skip POLICY, never on a count', () => {
  // A hand-maintained total is a MEASUREMENT device, not a delivery gate: it
  // has to be edited by every commit that adds a test, so an ordinary PR
  // fails the build for doing the right thing (that is exactly how PR #385
  // was blocked). A skip REASON policy is a different thing — it is a
  // qualification boundary, independent of any count, and it is what stops a
  // case from quietly skipping itself for a reason nobody agreed to.
  const step = workflow().jobs.aggregate.steps.find(entry => typeof entry.run === 'string' && entry.run.includes('verify-shards'))
  assert.ok(step, 'the aggregate must run the shard proof')
  assert.doesNotMatch(step.run, /DSH_EXPECTED_CASES|DSH_EXPECTED_SKIPPED|DSH_BASELINE_SOURCE|measurement-/u,
    'no committed count or baseline may gate the delivery pipeline')
  for (const suffix of ['expected-cases.txt', 'expected-skipped.txt', 'baseline-source.txt']) {
    assert.equal(existsSync(join(ROOT, 'scripts', `measurement-${suffix}`)), false,
      `the measurement artefact measurement-${suffix} must not be committed`)
    assert.equal(existsSync(join(ROOT, 'scripts', `measurement-source-${suffix}`)), false)
  }
  // The policy IS passed, and the file it names is committed.
  assert.equal(step.env.DSH_ACCEPTED_SKIPS_FILE, 'scripts/ci-accepted-skips.txt')
  assert.ok(existsSync(join(ROOT, 'scripts', 'ci-accepted-skips.txt')), 'the accepted-skip policy must be committed')
  // The identity and the claimed concurrency are what the proof rests on.
  assert.match(step.env.DSH_EXPECTED_RUN_ID, /github\.run_id/u)
  assert.match(step.env.DSH_EXPECTED_RUN_ATTEMPT, /github\.run_attempt/u)
  assert.match(step.env.DSH_EXPECTED_CONCURRENCY, /outputs\.test_concurrency/u)
})
