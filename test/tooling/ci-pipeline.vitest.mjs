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
 * @module @xmoon76/dsh-pi-tui/test/tooling/ci-pipeline.vitest
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { parse as parseYaml } from 'yaml'

import { depsPlan, runPlan } from '../../scripts/ci-deps.mjs'
import { requireSplitResults } from '../../scripts/ci-split-results.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  MODE_STATUS,
  RELEASE_PHASES,
  REQUIRED_PHASES,
  SPLIT_PROCESS_CORE_PHASE,
  SPLIT_PROCESS_PHASE,
  SPLIT_PROCESS_UPGRADE_PHASE,
  SUMMARY_EXTRA_PHASES,
  expectedSplitProcessCoreStatus,
  expectedSplitProcessStatus,
  expectedSplitProcessUpgradeStatus,
  parsePhases,
  verdict,
} from '../../scripts/ci-verdict.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const VERDICT_SCRIPT = join(ROOT, 'scripts', 'ci-verdict.mjs')
const PR_REF = 'refs/pull/464/merge'
const RELEASE_REF = 'refs/tags/v0.5.5'

/** Every required phase at one result, plus the mode-dependent phases. */
function phasesAt(result, { mode = 'npm', ref = PR_REF, eventName = '', runSplitProcess = false, splitProcessTestFile = '', extra = {} } = {}) {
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
    { name: SPLIT_PROCESS_CORE_PHASE, result: expectedSplitProcessCoreStatus(mode, ref, { eventName, runSplitProcess }) },
    { name: SPLIT_PROCESS_PHASE, result: expectedSplitProcessStatus(mode, ref, { eventName, runSplitProcess }) },
    { name: SPLIT_PROCESS_UPGRADE_PHASE, result: expectedSplitProcessUpgradeStatus(mode, ref, { eventName, runSplitProcess, splitProcessTestFile }) },
    ...Object.entries(extra).map(([name, value]) => ({ name, result: value })),
  ]
}

/** Set one named phase result, or remove it when `result` is `absent`. */
function withPhase(phases, name, result) {
  if (result === 'absent') return phases.filter(phase => phase.name !== name)
  return phases.map(phase => phase.name === name ? { ...phase, result } : phase)
}

/** Set the split-process result, or remove it when `result` is `absent`. */
function withSplitProcess(phases, result) {
  return withPhase(phases, SPLIT_PROCESS_PHASE, result)
}

/** Set the split-process-core result, or remove it when `result` is `absent`. */
function withSplitProcessCore(phases, result) {
  return withPhase(phases, SPLIT_PROCESS_CORE_PHASE, result)
}

/** Set the split-process-upgrade result, or remove it when `result` is `absent`. */
function withSplitProcessUpgrade(phases, result) {
  return withPhase(phases, SPLIT_PROCESS_UPGRADE_PHASE, result)
}

/** Run the verdict CLI. */
function cli(args) {
  const result = spawnSync(process.execPath, [VERDICT_SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 10_000 })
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

test('Split native results require real selected success and reject unapproved full-run skips', () => {
  const project = 'split-process-business'
  const file = 'test/integration/split-process/business/host-bootstrap.vitest.ts'
  const result = (cases, name = file) => ({
    success: true,
    testResults: [{ name: resolve(process.cwd(), name),
      assertionResults: cases.map(([fullName, status]) => ({ fullName, status })) }],
  })
  const passed = ['a real positive case', 'passed']
  const control = ['rejects unproven native public process observations', 'skipped']
  const full = { project, platform: 'linux' }
  assert.doesNotThrow(() => requireSplitResults(result([passed, control]), full))
  assert.throws(() => requireSplitResults(result([passed, ['unexpected skip', 'skipped']]), full), /Unqualified Split case/u)
  assert.throws(() => requireSplitResults(result([passed, ['unexpected todo', 'todo']]), full), /Unqualified Split case/u)
  assert.throws(() => requireSplitResults(result([passed, control], 'other.vitest.ts'), full), /Unqualified Split case/u)
  assert.throws(() => requireSplitResults(result([passed, control]), { ...full, platform: 'darwin' }), /Unqualified Split case/u)
  assert.throws(() => requireSplitResults(result([control]), full), /No actual Split test passed/u)
  // The optional lane intentionally skips its shared-port default qualification.
  const optionalProject = 'split-process-optional'
  const optionalFile = 'test/integration/split-process/optional/independent-daemon-port.vitest.ts'
  const optionalDefaultPort = ['default Host port prefers 3081, falls back while a real blocker holds it, and retries after release', 'skipped']
  assert.doesNotThrow(() => requireSplitResults(result([passed, optionalDefaultPort], optionalFile), {
    project: optionalProject, platform: 'linux',
  }))
  assert.throws(() => requireSplitResults(result([passed, optionalDefaultPort], optionalFile), {
    project: optionalProject, platform: 'darwin',
  }), /Unqualified Split case/u)
  assert.throws(() => requireSplitResults(result([passed, optionalDefaultPort], 'other.vitest.ts'), {
    project: optionalProject, platform: 'linux',
  }), /Unqualified Split case/u)
  // Core enforces 0 skipped on Linux and permits only the Linux-only zombie case on Darwin.
  const coreProject = 'split-process-core'
  const coreSeatFile = 'test/integration/split-process/core/host-seat.vitest.ts'
  const darwinSeatSkip = ['treats a same-birth Linux zombie as dead and never as a signal target', 'skipped']
  assert.doesNotThrow(() => requireSplitResults(result([passed, darwinSeatSkip], coreSeatFile), {
    project: coreProject, platform: 'darwin',
  }))
  assert.throws(() => requireSplitResults(result([passed, darwinSeatSkip], coreSeatFile), {
    project: coreProject, platform: 'linux',
  }), /Unqualified Split case/u)
  // Browser enforces 0 skipped on Linux now that the Darwin mirror case is retired.
  const browserFile = 'test/integration/split-process/browser/web-session-cooperation.vitest.ts'
  const retiredDarwinBrowser = ['tui business process kill keeps the browser page and the durable session', 'skipped']
  assert.throws(() => requireSplitResults(result([passed, retiredDarwinBrowser], browserFile), {
    project: 'split-process-browser', platform: 'linux',
  }), /Unqualified Split case/u)
  // A whole manual file is not a full Release run.
  assert.doesNotThrow(() => requireSplitResults(result([passed, control]), { project, file }))
  assert.doesNotThrow(() => requireSplitResults(result([passed, control]), { project, file, titles: [passed[0]] }))
  assert.throws(() => requireSplitResults(result([passed, control]), { project, file, titles: [control[0]] }), /Selected Split case did not pass/u)
  assert.throws(() => requireSplitResults(result([passed, ['another case', 'passed']]), {
    project, file, titles: [passed[0]],
  }), /Unexpected executed Split case/u)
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

test('workflow_dispatch runs split-process on the selected npm branch only when explicitly requested', () => {
  const featureRef = 'refs/heads/fix/split-ci'
  const passingPhases = phasesAt('success', { ref: featureRef, eventName: 'workflow_dispatch', runSplitProcess: true })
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
    phases: withSplitProcess(passingPhases, 'skipped'),
  })
  assert.equal(omitted.ok, false, 'the requested manual proof must not silently skip')
  assert.match(omitted.failures.join('\n'), /'split-process' is 'skipped'.*requires 'success'/u)

  const duplicateCore = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: featureRef,
    eventName: 'workflow_dispatch',
    runSplitProcess: true,
    phases: withSplitProcessCore(passingPhases, 'success'),
  })
  assert.equal(duplicateCore.ok, false, 'split-process-core and split-process must be mutually exclusive')
  assert.match(duplicateCore.failures.join('\n'), /'split-process-core' is 'success'.*requires 'skipped'/u)

  const missingUpgrade = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: featureRef,
    eventName: 'workflow_dispatch',
    runSplitProcess: true,
    phases: withSplitProcessUpgrade(passingPhases, 'skipped'),
  })
  assert.equal(missingUpgrade.ok, false, 'full manual split dispatch must require split-process-upgrade')
  assert.match(missingUpgrade.failures.join('\n'), /'split-process-upgrade' is 'skipped'.*requires 'success'/u)

  const focusedPhases = phasesAt('success', {
    ref: featureRef,
    eventName: 'workflow_dispatch',
    runSplitProcess: true,
    splitProcessTestFile: 'core',
  })
  const focusedPass = cli([
    'qualify', '--mode', 'npm', '--ref', featureRef, '--event', 'workflow_dispatch',
    '--run-split-process', '--split-process-test-file', 'core',
    ...cliPhases(focusedPhases),
  ])
  assert.equal(focusedPass.status, 0, focusedPass.stderr)

  const straySelector = verdict({
    role: 'qualify',
    mode: 'npm',
    ref: featureRef,
    eventName: 'workflow_dispatch',
    splitProcessTestFile: 'core',
    phases: phasesAt('success', { ref: featureRef, eventName: 'workflow_dispatch' }),
  })
  assert.equal(straySelector.ok, false, 'a selector without --run-split-process must fail closed')
  assert.match(straySelector.failures.join('\n'), /requires --run-split-process/u)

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
  const phases = phasesAt('success').filter(phase => phase.name !== 'product-shard')
  const decision = verdict({ role: 'qualify', mode: 'npm', ref: PR_REF, phases })
  assert.equal(decision.ok, false)
  assert.match(decision.failures.join('\n'), /'product-shard' was not reported/u)
})

test('a mode-dependent phase with the WRONG status is a failure', () => {
  for (const mode of ['npm', 'source']) {
    for (const phase of ['prepare-dsh-source', 'client-family-compat', 'fresh-profile']) {
      const phases = phasesAt('success', { mode })
      const entry = phases.find(entry => entry.name === phase)
      entry.result = entry.result === 'success' ? 'skipped' : 'success'
      const decision = verdict({ role: 'qualify', mode, ref: PR_REF, phases })
      assert.equal(decision.ok, false, `${mode}: ${phase}`)
      assert.match(decision.failures.join('\n'), new RegExp(phase, 'u'))
    }
  }
})

test('the split-process and split-process-core truth table is mutually exclusive and fail-closed', () => {
  const cases = [
    // Ordinary npm refs: split-process-core MUST succeed and split-process MUST be skipped.
    { name: 'PR npm core=success split=skipped', mode: 'npm', ref: PR_REF, core: 'success', split: 'skipped', ok: true },
    { name: 'main npm core=success split=skipped', mode: 'npm', ref: 'refs/heads/main', core: 'success', split: 'skipped', ok: true },
    { name: 'next npm core=success split=skipped', mode: 'npm', ref: 'refs/heads/next', core: 'success', split: 'skipped', ok: true },
    { name: 'PR npm core=skipped fails', mode: 'npm', ref: PR_REF, core: 'skipped', split: 'skipped', ok: false },
    { name: 'PR npm core=failure fails', mode: 'npm', ref: PR_REF, core: 'failure', split: 'skipped', ok: false },
    { name: 'PR npm core=cancelled fails', mode: 'npm', ref: PR_REF, core: 'cancelled', split: 'skipped', ok: false },
    { name: 'PR npm core=absent fails', mode: 'npm', ref: PR_REF, core: 'absent', split: 'skipped', ok: false },
    // Explicit manual branch dispatch: split-process MUST succeed and split-process-core MUST be skipped.
    {
      name: 'feature dispatch requested split=success core=skipped', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', runSplitProcess: true, core: 'skipped', split: 'success', ok: true,
    },
    {
      name: 'feature dispatch requested core=success fails (non-exclusive)', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', runSplitProcess: true, core: 'success', split: 'success', ok: false,
    },
    {
      name: 'feature dispatch requested split=skipped fails', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', runSplitProcess: true, core: 'skipped', split: 'skipped', ok: false,
    },
    {
      name: 'feature dispatch without input core=success split=skipped', mode: 'npm', ref: 'refs/heads/fix/split-ci',
      eventName: 'workflow_dispatch', core: 'success', split: 'skipped', ok: true,
    },
    {
      name: 'main dispatch requested split=success core=skipped', mode: 'npm', ref: 'refs/heads/main',
      eventName: 'workflow_dispatch', runSplitProcess: true, core: 'skipped', split: 'success', ok: true,
    },
    { name: 'PR npm split=success is drift', mode: 'npm', ref: PR_REF, core: 'success', split: 'success', ok: false },
    { name: 'PR npm split=failure', mode: 'npm', ref: PR_REF, core: 'success', split: 'failure', ok: false },
    { name: 'PR npm split=cancelled', mode: 'npm', ref: PR_REF, core: 'success', split: 'cancelled', ok: false },
    { name: 'PR npm split=absent', mode: 'npm', ref: PR_REF, core: 'success', split: 'absent', ok: false },
    // Release tags: split-process MUST succeed and split-process-core MUST be skipped (core cannot impersonate full).
    { name: 'release tag npm split=success core=skipped', mode: 'npm', ref: RELEASE_REF, core: 'skipped', split: 'success', ok: true },
    { name: 'prerelease tag npm split=success core=skipped', mode: 'npm', ref: 'refs/tags/next-v0.5.5-alpha.1', eventName: 'push', core: 'skipped', split: 'success', ok: true },
    { name: 'release tag npm core=success split=skipped fails (core cannot impersonate release)', mode: 'npm', ref: RELEASE_REF, core: 'success', split: 'skipped', ok: false },
    { name: 'release tag npm both success fails', mode: 'npm', ref: RELEASE_REF, core: 'success', split: 'success', ok: false },
    { name: 'tag dispatch without opt-in core=success split=skipped', mode: 'npm', ref: RELEASE_REF, eventName: 'workflow_dispatch', core: 'success', split: 'skipped', ok: true },
    { name: 'release tag npm split=skipped', mode: 'npm', ref: RELEASE_REF, core: 'skipped', split: 'skipped', ok: false },
    { name: 'release tag npm split=failure', mode: 'npm', ref: RELEASE_REF, core: 'skipped', split: 'failure', ok: false },
    { name: 'release tag npm split=cancelled', mode: 'npm', ref: RELEASE_REF, core: 'skipped', split: 'cancelled', ok: false },
    { name: 'release tag npm split=absent', mode: 'npm', ref: RELEASE_REF, core: 'skipped', split: 'absent', ok: false },
    // Source Mode is qualified by its own lanes; both Split phases MUST be skipped.
    { name: 'source PR both skipped', mode: 'source', ref: PR_REF, core: 'skipped', split: 'skipped', ok: true },
    { name: 'source release tag both skipped', mode: 'source', ref: RELEASE_REF, core: 'skipped', split: 'skipped', ok: true },
    { name: 'source PR core=success fails', mode: 'source', ref: PR_REF, core: 'success', split: 'skipped', ok: false },
    { name: 'source PR split=success fails', mode: 'source', ref: PR_REF, core: 'skipped', split: 'success', ok: false },
    { name: 'source release tag core=success fails', mode: 'source', ref: RELEASE_REF, core: 'success', split: 'skipped', ok: false },
    { name: 'source release tag split=success fails', mode: 'source', ref: RELEASE_REF, core: 'skipped', split: 'success', ok: false },
    { name: 'source release tag split=failure', mode: 'source', ref: RELEASE_REF, core: 'skipped', split: 'failure', ok: false },
    { name: 'source release tag split=cancelled', mode: 'source', ref: RELEASE_REF, core: 'skipped', split: 'cancelled', ok: false },
    { name: 'source release tag split=absent', mode: 'source', ref: RELEASE_REF, core: 'skipped', split: 'absent', ok: false },
    { name: 'source release tag core=absent', mode: 'source', ref: RELEASE_REF, core: 'absent', split: 'skipped', ok: false },
  ]
  for (const entry of cases) {
    const base = phasesAt('success', {
      mode: entry.mode,
      ref: entry.ref,
      eventName: entry.eventName,
      runSplitProcess: entry.runSplitProcess === true,
    })
    const phases = withSplitProcess(withSplitProcessCore(base, entry.core), entry.split)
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
  // Release tags must require split-process-upgrade as well; skipping or dropping it fails closed.
  for (const badUpgrade of ['skipped', 'failure', 'cancelled', 'absent']) {
    const decision = verdict({
      role: 'qualify',
      mode: 'npm',
      ref: RELEASE_REF,
      phases: withSplitProcessUpgrade(phasesAt('success', { mode: 'npm', ref: RELEASE_REF }), badUpgrade),
    })
    assert.equal(decision.ok, false, `release tag upgrade=${badUpgrade} must fail`)
    assert.match(decision.failures.join('\n'), /split-process-upgrade/u)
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
  assert.match(job.if, /github\.event_name == 'workflow_dispatch' && inputs\.run_pi2dsh_compat/u)
  assert.match(job.if, /needs\.dsh-context\.result == 'success'/u)
  assert.match(job.if, /needs\.candidate\.result == 'success'/u)
  assert.equal(job.steps.some(step => step.with?.name === 'dsh-source-pack'), false)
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
    'refs/heads/foo.',
    'refs/heads/foo//bar',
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

test('the release flag requires the release phases', () => {
  const withoutRelease = verdict({ role: 'qualify', mode: 'npm', ref: RELEASE_REF, phases: phasesAt('success', { ref: RELEASE_REF }) })
  assert.equal(withoutRelease.ok, true, 'without the release flag the release phases are not required')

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

test('the accelerated jobs have exactly one current build and candidate producer', () => {
  const jobs = workflow().jobs
  for (const name of ['build', 'typecheck', 'product-shard', 'candidate', 'qualify', 'split-process-core', 'split-process', 'split-process-upgrade', 'qualified']) {
    assert.ok(name in jobs, `the accelerated DAG is missing '${name}'`)
  }
  // The distinct OLD inputs are built in their own worktrees and have no
  // publishing consumer. All current-candidate consumers use one producer.
  const builders = Object.entries(jobs)
    .filter(([, job]) => (job.steps ?? []).some(step => typeof step.run === 'string' && /^\s*pnpm (clean && pnpm clean:fork && pnpm )?build$/mu.test(step.run)))
  assert.deepEqual(builders.map(([name]) => name), ['build', 'split-upgrade-inputs'])
  const packers = Object.entries(jobs)
    .filter(([, job]) => (job.steps ?? []).some(step => typeof step.run === 'string' && /^\s*pnpm pack:artifact$/mu.test(step.run)))
  assert.deepEqual(packers.map(([name]) => name), ['candidate', 'split-upgrade-inputs'])
  const candidateUploads = Object.entries(jobs).filter(([, job]) =>
    job.steps.some(step => step.uses === 'actions/upload-artifact@v7'
      && step.with?.name === 'dsh-pi-tui-candidate'))
  assert.deepEqual(candidateUploads.map(([name]) => name), ['candidate'])
  const oldUploads = jobs['split-upgrade-inputs'].steps.filter(step => step.uses === 'actions/upload-artifact@v7')
  for (const upload of oldUploads) {
    assert.match(upload.with.name, /^split-.*-old$/u)
    const consumers = Object.entries(jobs).filter(([, job]) =>
      job.steps.some(step => step.uses === 'actions/download-artifact@v8' && step.with?.name === upload.with.name))
    assert.deepEqual(consumers.map(([name]) => name), ['split-process-upgrade'])
  }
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
  const step = job.steps.find(step => typeof step.run === 'string' && step.run.includes('run-test-lane.mjs'))
  const run = step.run
  assert.equal(step.env.DSH_ACCEPTED_SKIPS_FILE, 'scripts/ci-accepted-skips.txt')
  assert.match(run, /--shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ needs\.dsh-context\.outputs\.shard_total \}\}/u)
  assert.equal(step.env.PRODUCT_WORKERS, '${{ needs.dsh-context.outputs.test_concurrency }}')
  assert.ok(run.includes('--maxWorkers="$PRODUCT_WORKERS"'), 'the explicit worker limit reaches native Vitest')
  assert.ok(run.includes('"$PRODUCT_WORKERS" != "default"'), 'default leaves native concurrency alone')
  assert.ok(run.includes('"${WORKER_ARGS[@]}"'))
  assert.notEqual(job['continue-on-error'], true)
  assert.deepEqual(job.strategy['max-parallel'], '${{ fromJSON(needs.dsh-context.outputs.max_parallel) }}')
  assert.deepEqual(job.strategy.matrix.shard, '${{ fromJSON(needs.dsh-context.outputs.shards) }}')
})

test('every job that can be SKIPPED by mode states the mode it needs', () => {
  // `always()` suppresses the implicit success requirement. The reporting jobs
  // are the ones whose STEPS re-check the graph, so they are exempt here — and
  // both are asserted to delegate to a script below.
  const reporting = new Set(['summary', 'qualified'])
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
  assert.match(jobs.summary.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict')).run,
    /ci-verdict\.mjs summary/u)
  // The qualification job runs on a failed graph too, so its whole check is
  // the script — not the job-level condition.
  assert.match(jobs.qualified.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict')).run,
    /ci-verdict\.mjs qualify/u)
})

test('both workflow verdicts receive each required phase from its own job result', () => {
  const jobs = workflow().jobs
  const core = [...REQUIRED_PHASES, ...Object.keys(MODE_STATUS.npm), SPLIT_PROCESS_CORE_PHASE, SPLIT_PROCESS_PHASE, SPLIT_PROCESS_UPGRADE_PHASE]
  for (const [role, expected] of [
    ['qualify', core],
    ['summary', [...core, ...SUMMARY_EXTRA_PHASES, ...RELEASE_PHASES]],
  ]) {
    const job = jobs[role === 'qualify' ? 'qualified' : 'summary']
    for (const phase of expected) assert.ok(jobs[phase], phase)
    assert.deepEqual(new Set(needsOf(job)), new Set(expected))
    const step = job.steps.find(step => step.run?.includes('ci-verdict.mjs ' + role))
    assert.ok(step, role)
    const bindings = [...step.run.matchAll(/--phase "([^"=]+)=\$\{\{\s*needs(?:\.([\w-]+)|\['([^']+)'\])\.result\s*\}\}"/gu)]
    assert.equal(bindings.length, expected.length, role)
    assert.deepEqual(new Set(bindings.map(match => match[1])), new Set(expected), role)
    for (const [, phase, dot, bracket] of bindings) assert.equal(dot ?? bracket, phase, role)
    assert.match(step.run, /--mode "\$DSH_MODE"/u)
    assert.match(step.run, /--ref "\$GITHUB_REF"/u)
    assert.match(step.env.DSH_MODE, /needs\.dsh-context\.outputs\.mode/u)
    if (role === 'summary') {
      assert.match(step.env.IS_RELEASE, /github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/'\)/u)
      assert.match(step.run, /if \[ "\$IS_RELEASE" = "true" \]; then RELEASE_ARG="--release"; fi/u)
      assert.match(step.run, /\$RELEASE_ARG/u)
    }
  }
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
  const runIndex = job.steps.findIndex(step => step.run?.includes('official-presets-smoke.mjs'))
  const run = job.steps[runIndex]
  assert.equal(run.env.OFFICIAL_PRESETS_FAILURE_EVIDENCE,
    '${{ runner.temp }}/dsh-pi-tui-official-preset-failure/failure.json')
  const uploadIndex = job.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === 'official-preset-failure')
  const upload = job.steps[uploadIndex]
  assert.ok(runIndex >= 0 && uploadIndex > runIndex, 'failure evidence is uploaded after the required smoke')
  assert.equal(upload.if, 'always()')
  assert.equal(upload.with.name, 'official-preset-failure')
  assert.equal(upload.with.path, run.env.OFFICIAL_PRESETS_FAILURE_EVIDENCE)
  assert.equal(upload.with['if-no-files-found'], 'ignore', 'successful runs create no placeholder artifact')
  assert.equal(upload.with.overwrite, true)
})

test('every artifact upload REPLACES its name so a partial re-run can recover', () => {
  // "Re-run failed jobs" re-executes a producer while the successful jobs keep
  // the artifact they already uploaded. A same-name upload without `overwrite`
  // fails on the name (or leaves the old artifact for a consumer to read), so
  // every producer must replace its own artifact.
  const uploads = []
  for (const [jobName, job] of Object.entries(workflow().jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith('actions/upload-artifact@')) uploads.push({ jobName, step })
    }
  }
  assert.ok(uploads.length > 0, 'the actual artifact producers must be inspected')
  for (const { jobName, step } of uploads) {
    assert.equal(step.with?.overwrite, true,
      `${jobName}/${step.with?.name ?? '(unnamed)'} must overwrite a same-name artifact on a re-run`)
  }
})

test('the accelerated DAG keeps Split tag-required and offers an explicit branch manual run', () => {
  const graph = workflow()
  const jobs = graph.jobs
  for (const name of ['publish', 'release']) {
    assert.match(jobs[name].if, /needs\.qualified\.result == 'success'/u)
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
  const inputs = jobs['split-upgrade-inputs']
  const splitUpgrade = jobs['split-process-upgrade']
  assert.ok(splitUpgrade, 'the Release upgrade Split job must exist')
  assert.deepEqual(needsOf(split), ['dsh-context', 'candidate'],
    'non-upgrade split-process lanes must start directly after candidate without waiting on split-upgrade-inputs')
  assert.deepEqual(needsOf(splitUpgrade), ['dsh-context', 'candidate', 'split-upgrade-inputs'],
    'split-process-upgrade must wait on candidate and split-upgrade-inputs')
  assert.ok(needsOf(inputs).includes('candidate'))
  assert.match(inputs.if, /inputs\.split_process_test_file == ''/u,
    'focused manual qualification must not build historical or stimulus artifacts')
  assert.match(splitUpgrade.if, /needs\['split-upgrade-inputs'\]\.result == 'success'/u,
    'upgrade qualification must not start if the required pair producer did not succeed')
  assert.match(splitUpgrade.if, /inputs\.split_process_test_file == ''/u,
    'focused manual selectors must skip split-process-upgrade')
  assert.ok(needsOf(jobs.qualified).includes('split-process-core'))
  assert.ok(needsOf(jobs.summary).includes('split-process-core'))
  assert.ok(needsOf(jobs.qualified).includes('split-process'))
  assert.ok(needsOf(jobs.summary).includes('split-process'))
  assert.ok(needsOf(jobs.qualified).includes('split-process-upgrade'))
  assert.ok(needsOf(jobs.summary).includes('split-process-upgrade'))
  assert.equal(split.strategy['fail-fast'], false)
  assert.notEqual(split['continue-on-error'], true)
  assert.equal(splitUpgrade.strategy['fail-fast'], false)
  assert.notEqual(splitUpgrade['continue-on-error'], true)

  const splitCore = jobs['split-process-core']
  assert.ok(splitCore, 'ordinary npm Split Core job must exist')
  assert.deepEqual(needsOf(splitCore), ['dsh-context', 'candidate'],
    'split-process-core must depend only on dsh-context and candidate, never split-upgrade-inputs')
  assert.equal(splitCore['runs-on'], 'ubuntu-latest')
  assert.equal(splitCore.strategy['fail-fast'], false)
  assert.notEqual(splitCore['continue-on-error'], true)
  assert.deepEqual(splitCore.strategy.matrix.include, [
    { lane: 'core-1', shard: '1/3' },
    { lane: 'core-2', shard: '2/3' },
    { lane: 'core-3', shard: '3/3' },
  ], 'ordinary npm split-process-core must run 3 shards')
  assert.match(splitCore.if, /always\(\)/u)
  assert.match(splitCore.if, /needs\.dsh-context\.outputs\.mode == 'npm'/u)
  assert.match(splitCore.if, /!\(\(github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/'\)\) \|\| \(github\.event_name == 'workflow_dispatch' && startsWith\(github\.ref, 'refs\/heads\/'\) && inputs\.run_split_process\)\)/u,
    'split-process-core must be the exact logical complement of split-process in npm mode')
  assert.equal(JSON.stringify(splitCore.steps).includes('split-upgrade-inputs'), false,
    'split-process-core must never reference split-upgrade-inputs')
  assert.equal(splitCore.steps.some(step => /^split-.*-old$/u.test(step.with?.name ?? '')), false,
    'split-process-core must never download upgrade OLD artifacts')
  const coreFailureUpload = splitCore.steps.find(step => step.uses === 'actions/upload-artifact@v7')
  assert.equal(coreFailureUpload?.if, 'failure()')
  assert.equal(coreFailureUpload?.with?.name, 'split-process-failure-${{ matrix.lane }}')
  assert.equal(coreFailureUpload?.with?.overwrite, true)

  const matrixExpr = String(split.strategy.matrix)
  assert.match(matrixExpr, /inputs\.split_process_test_file == 'core' && '\{"include":\[\{"lane":"core-1","os":"ubuntu-latest","shard":"1\/3"\},\{"lane":"core-2","os":"ubuntu-latest","shard":"2\/3"\},\{"lane":"core-3","os":"ubuntu-latest","shard":"3\/3"\}\]\}'/u,
    'manual core dispatch must route directly to 3-shard core-1/2/3 with full 0-skipped enforcement')
  for (const [lane, shard] of [['core-1', '1/3'], ['core-2', '2/3'], ['core-3', '3/3']]) {
    assert.match(matrixExpr, new RegExp(`\\{"lane":"${lane}","os":"ubuntu-latest","shard":"${shard.replace('/', '\\/')}"\\}`, 'u'),
      `Release matrix must include ${lane}`)
  }
  for (const [lane, shard] of [['systemd-1', '1/2'], ['systemd-2', '2/2']]) {
    assert.match(matrixExpr, new RegExp(`\\{"lane":"${lane}","os":"ubuntu-latest","shard":"${shard.replace('/', '\\/')}"\\}`, 'u'),
      `Linux systemd must run across 2 parallel shards (${lane}) without upgrade inputs`)
  }
  assert.match(matrixExpr, /\{"lane":"darwin-native","os":"macos-latest"\}/u,
    'macOS Release matrix must consolidate exclusive OS boundaries into darwin-native without compatible OLD')
  for (const retired of ['darwin-business', 'darwin-optional', 'darwin-browser', 'darwin-cross']) {
    assert.equal(matrixExpr.includes(`"lane":"${retired}"`), false,
      `retired macOS lane ${retired} must not remain in the Release matrix`)
  }
  assert.deepEqual(splitUpgrade.strategy.matrix.include, [
    { lane: 'upgrade-systemd', os: 'ubuntu-latest', compatible: true },
    { lane: 'upgrade-reload', os: 'ubuntu-latest', compatible: true, mixed: true },
    { lane: 'upgrade-compat', os: 'ubuntu-latest', compatible: true },
    { lane: 'active-upgrade', os: 'ubuntu-latest', active: true },
    { lane: 'launchd', os: 'macos-latest', compatible: true },
  ], 'split-process-upgrade must own exactly the 5 upgrade-input Release lanes')
  for (const [jobName, job] of [['split-process', split], ['split-process-upgrade', splitUpgrade]]) {
    const tmuxStep = job.steps.find(step => step.name === 'Install real terminal prerequisites')
    assert.match(String(tmuxStep?.run), /HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install tmux/u,
      `${jobName} must suppress Homebrew auto-update and cleanup during macOS tmux install`)
  }
  const playwrightStep = split.steps.find(step => step.name === 'Install isolated Playwright Chromium qualification tools')
  assert.ok(playwrightStep, 'Playwright install step must exist on split-process')
  assert.equal(String(playwrightStep.if).includes('darwin-browser'), false,
    'Playwright install condition must no longer reference retired darwin-browser')

  const manual = (graph.on ?? graph['on'])?.workflow_dispatch
  assert.equal(manual?.inputs?.run_split_process?.type, 'boolean')
  assert.equal(manual.inputs.run_split_process.default, false)
  assert.equal(manual.inputs.run_split_process.required, false)
  assert.equal(manual?.inputs?.split_process_test_file?.type, 'string',
    'the manual Split input is a Vitest file, not the retired case id')

  for (const name of ['release-context', 'release-metadata', 'publish', 'release']) {
    assert.match(jobs[name].if, /github\.event_name == 'push'/u,
      `${name} must not run when a tag ref is manually dispatched`)
    assert.match(jobs[name].if, /startsWith\(github\.ref, 'refs\/tags\/'\)/u)
  }

  const qualifyStep = jobs.qualified.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs qualify'))
  const summaryStep = jobs.summary.steps.find(step => typeof step.run === 'string' && step.run.includes('ci-verdict.mjs summary'))
  for (const step of [qualifyStep, summaryStep]) {
    assert.ok(step, 'both CI verdicts must exist')
    assert.match(step.run, /--event "\$GITHUB_EVENT_NAME"/u, 'verdict must receive the GitHub event')
    assert.match(step.run, /SPLIT_PROCESS_ARGS.*--run-split-process/su, 'verdict must receive the manual Split opt-in')
  }

  for (const [name, job] of Object.entries(jobs)) {
    const condition = typeof job.if === 'string' ? job.if : ''
    assert.doesNotMatch(condition, /github\.event_name == 'pull_request'/u, `${name} is gated to PR events`)
  }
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
    commands: [[process.execPath, '-e', 'process.stdout.write(String(process.env.NPM_CONFIG_REGISTRY) + "|" + String(process.env.TARBALL_SMOKE_SKIP_INSTALL) + "|" + String(process.env.DSH_SENTINEL))']],
  })
  // The controlled base deliberately conflicts with the plan's registry and
  // contains an unrelated value that the real child must retain.
  const result = runPlan(probe(npm), { stdio: ['ignore', 'pipe', 'pipe'], base: { NPM_CONFIG_REGISTRY: 'http://mirror.invalid/', DSH_SENTINEL: 'preserved' } })
  assert.equal(result.status, 0, String(result.stderr))
  assert.equal(String(result.stdout), 'https://registry.npmjs.org/|undefined|preserved',
    'the npm install must see the registry pin, and must NOT see the source-only install skip')

  // The same root cause reaches the Source Mode preparation: its exported
  // variables must be in the child's environment too.
  const source = depsPlan({ mode: 'source', distribution: '/pack', workspace: '/w' })
  const sourced = runPlan(probe(source), { stdio: ['ignore', 'pipe', 'pipe'], base: {} })
  assert.equal(sourced.status, 0, String(sourced.stderr))
  assert.equal(String(sourced.stdout), 'undefined|1|undefined')
})

test('native Product rejects unapproved skips and todo through the real Vitest exit', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-product-skip-')
  mkdirSync(join(root, 'test'))
  const file = join(root, 'test', 'policy.vitest.mjs')
  const bin = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')))
  const run = source => {
    writeFileSync(file, source)
    const result = spawnSync(process.execPath, [
      bin, 'run', '--root', root, '--config', join(ROOT, 'vitest.config.ts'),
      '--project', 'product', '--globals', '--passWithNoTests=false', '--maxWorkers=1',
      '--reporter=default', '--reporter=' + join(ROOT, 'scripts/product-skip-reporter.mjs'),
    ], {
      cwd: ROOT, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, DSH_ACCEPTED_SKIPS_FILE: join(ROOT, 'scripts/ci-accepted-skips.txt') },
    })
    assert.ifError(result.error)
    return result
  }
  const approved = run("test('approved reason', t => t.skip('no fd/fdfind on PATH'))")
  assert.equal(approved.status, 0, approved.stderr || approved.stdout)
  const rejected = run([
    "test('unknown', t => t.skip('unapproved reason'))",
    "test.skip('missing', () => {})",
    "test.todo('unfinished')",
  ].join('\n'))
  assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /unknown unapproved reason/u)
  assert.match(rejected.stderr, /missing no skip reason stated/u)
  assert.match(rejected.stderr, /unfinished todo/u)
}, 30_000)
