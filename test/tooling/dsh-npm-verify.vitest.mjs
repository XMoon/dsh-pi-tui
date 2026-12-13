import assert from 'node:assert/strict'
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { test } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { join } from 'node:path'
import { testLifecycle } from '../support/temp-lifecycle.ts'

import {
  candidateTarball as npmVerifyCandidateTarball,
  npmVerificationEnvironment,
  pinNpmDshDependencies,
} from '../../scripts/dsh-npm-verify.mjs'
import { resolveDshVersion } from '../../scripts/dsh-client-family-compat.mjs'

test('npm verification pins the public registry and isolated user config', () => {
  const environment = npmVerificationEnvironment('/tmp/dsh-npm-verify-test.npmrc', {
    npm_config_registry: 'https://registry.example.invalid/',
    NPM_CONFIG_REGISTRY: 'https://registry.example.invalid/',
    npm_config_userconfig: '/home/user/.npmrc',
    NPM_CONFIG_USERCONFIG: '/home/user/.npmrc',
    DSH_TEST_SENTINEL: 'preserved',
  })
  assert.equal(environment.npm_config_registry, 'https://registry.npmjs.org/')
  assert.equal(environment.NPM_CONFIG_REGISTRY, 'https://registry.npmjs.org/')
  assert.equal(environment.npm_config_userconfig, '/tmp/dsh-npm-verify-test.npmrc')
  assert.equal(environment.NPM_CONFIG_USERCONFIG, '/tmp/dsh-npm-verify-test.npmrc')
  assert.equal(environment.DSH_TEST_SENTINEL, 'preserved')
})

test('an explicit npm DSH override rewrites only DSH development packages', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workspace = life.tempDir('dsh-npm-pin-test-')
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({
    devDependencies: {
      '@deepseek-ai/dsh': '0.1.5-rc.1',
      '@deepseek-ai/dsh-agent': '0.1.5-rc.1',
      typescript: '5.0.0',
    },
    peerDependencies: { '@deepseek-ai/dsh-agent': '>=0.1.5-rc.1' },
  }))

  const originalWorkspace = 'packages:\n  - packages/*\n'
  writeFileSync(join(workspace, 'pnpm-workspace.yaml'), originalWorkspace)
  pinNpmDshDependencies(workspace, '0.1.5-rc.2')

  const packageJson = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8'))
  assert.deepEqual(packageJson.devDependencies, {
    '@deepseek-ai/dsh': '0.1.5-rc.2',
    '@deepseek-ai/dsh-agent': '0.1.5-rc.2',
    typescript: '5.0.0',
  })
  assert.equal(packageJson.peerDependencies['@deepseek-ai/dsh-agent'], '>=0.1.5-rc.1')
  assert.equal(packageJson.pnpm, undefined)
  assert.equal(readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8'), originalWorkspace)
})

test('client-family compatibility follows package.json and accepts only explicit alternate targets', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  const declaredVersion = packageJson.devDependencies['@deepseek-ai/dsh-agent']
  assert.equal(resolveDshVersion([]), declaredVersion)
  assert.equal(resolveDshVersion(['--', '--dsh-version', '0.1.5-rc.2']), '0.1.5-rc.2')

})

test('every CI job that installs npm dependencies pins the public registry', () => {
  // The registry pin exists to defeat a local/org mirror: a runner with an
  // `.npmrc` pointing elsewhere would resolve a different DSH family and every
  // job would still be green. The accelerated DAG moved the npm preparation
  // into ONE script (`scripts/ci-deps.mjs`), so this gate now checks both
  // halves: the shared plan pins the registry, and every install that still
  // runs inline says which jobs are allowed to own one.
  const workflow = parseYaml(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))

  const inlineInstalls = []
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run !== 'string') continue
      if (!/pnpm install --frozen-lockfile/u.test(step.run)) continue
      inlineInstalls.push({ job: name, run: step.run })
    }
  }
  assert.ok(inlineInstalls.length > 0, 'the actual inline installs must be inspected')

  // Every inline install except the runtime-boundary workspace install uses
  // the isolated npmrc, and every one of those sets all four variables.
  for (const { job, run } of inlineInstalls) {
    if (job === 'runtime-boundary') {
      // Documented: this job installs the WORKSPACE for a `semver` import and
      // drives the harness in a separate isolated directory.
      assert.doesNotMatch(run, /dsh-npmrc/u)
      continue
    }
    assert.match(run, /printf 'registry=https:\/\/registry\.npmjs\.org\/\\n' > "\$RUNNER_TEMP\/dsh-npmrc"/u, job)
    assert.match(run, /NPM_CONFIG_REGISTRY=https:\/\/registry\.npmjs\.org\//u, job)
    assert.match(run, /npm_config_registry=https:\/\/registry\.npmjs\.org\//u, job)
    assert.match(run, /NPM_CONFIG_USERCONFIG="\$RUNNER_TEMP\/dsh-npmrc"/u, job)
    assert.match(run, /npm_config_userconfig="\$RUNNER_TEMP\/dsh-npmrc"/u, job)
  }
  // No job-level environment override: `NPM_CONFIG_REGISTRY:` would win over
  // the step environment and quietly re-point every install.
  assert.doesNotMatch(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'), /NPM_CONFIG_(?:REGISTRY|USERCONFIG):/u)
})

test('CI publication has explicit registry and dependency boundaries', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.match(workflow, /npm publish [^\n]*--registry=https:\/\/registry\.npmjs\.org\//u)
  assert.match(workflow, /echo "NPM_CONFIG_USERCONFIG=\$RUNNER_TEMP\/dsh-publish-npmrc"/u)
  assert.match(workflow, /echo "npm_config_userconfig=\$RUNNER_TEMP\/dsh-publish-npmrc"/u)
  assert.doesNotMatch(workflow, /NPM_CONFIG_(?:REGISTRY|USERCONFIG):/u)
  assert.ok(workflow.includes("printf 'registry=https://registry.npmjs.org/\\n' > \"$RUNNER_TEMP/dsh-publish-npmrc\""))
  assert.match(workflow, /client-family-compat:[\s\S]*?compat:dsh:client-family/u)
  assert.match(workflow, /publish:[\s\S]*?needs\.client-family-compat\.result == 'success'/u)
})

test('Source and npm qualification use the actual selected distribution', () => {
  const { jobs } = parseYaml(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))
  for (const [name, script, flag] of [
    ['compat-smoke', 'tarball-smoke.mjs', '--dsh-distribution'],
    ['official-preset-assembly', 'official-presets-smoke.mjs', '--distribution'],
  ]) {
    const job = jobs[name]
    const download = job.steps.find(step => step.with?.name === 'dsh-source-pack')
    assert.equal(download?.if, "env.DSH_MODE == 'source'")
    const command = 'node scripts/' + script + ' "${TARBALLS[0]}"'
    const run = job.steps.find(step => step.run?.includes(command))?.run
    assert.ok(run, name)
    const branch = run.split('if [ "$DSH_MODE" = source ]; then')[1]
    assert.ok(branch, name)
    const [source, npm] = branch.split('else\n')
    assert.ok(source.includes(command + ' ' + flag + ' "$DSH_SOURCE_ARTIFACT"'), name)
    assert.ok(npm?.includes(command), name)
    assert.equal(npm.includes(flag), false, name)
  }
  const compatRuns = jobs['compat-smoke'].steps.map(step => step.run ?? '').join('\n')
  assert.doesNotMatch(compatRuns, /TARBALL_SMOKE_SKIP_INSTALL=1|prepare-dsh-test-environment\.mjs/u)
})

test('npm verification rejects a symlinked candidate tarball', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const directory = life.tempDir('dsh-npm-candidate-test-')
  const target = join(directory, 'external.tgz')
  const candidate = join(directory, 'xmoon76-dsh-pi-tui-0.4.0.tgz')
  writeFileSync(target, 'not a tarball')
  symlinkSync(target, candidate)
  assert.throws(() => npmVerifyCandidateTarball(directory), /expected one TUI candidate/u)
})

test('both DSH verifiers build once, then use the explicit pack entry and the eight-smoke runner', () => {
  const npmVerify = readFileSync(new URL('../../scripts/dsh-npm-verify.mjs', import.meta.url), 'utf8')
  const sourceVerify = readFileSync(new URL('../../scripts/dsh-source-verify.mjs', import.meta.url), 'utf8')
  for (const [name, source] of [['npm', npmVerify], ['source', sourceVerify]]) {
    assert.match(source, /\['TUI bundle typecheck', \['typecheck:bundle'\]\]/u, `${name} verifier must run the bundle typecheck explicitly`)
    assert.match(source, /\['TUI product tests', \['test:product'\]\]/u, `${name} verifier must run the product suite explicitly`)
    assert.match(source, /\['TUI candidate pack', \['pack:artifact'\]\]/u, `${name} verifier must use the single pack entry`)
    assert.match(source, /\['TUI packed-artifact smokes', \['smoke:release'\]\]/u, `${name} verifier must run the eight-smoke runner`)
    assert.doesNotMatch(source, /'pack:release'/u, `${name} verifier must not invoke the full local orchestrator (it would rebuild and retest)`)
  }
  // Source Mode keeps both halves of its packaged evidence: the offline
  // eight-smoke run AND a separate real fresh-install proof.
  assert.match(sourceVerify, /TARBALL_SMOKE_SKIP_INSTALL: '1'/u)
  assert.match(sourceVerify, /TARBALL_SMOKE_SKIP_INSTALL: '0'/u)
  assert.match(sourceVerify, /source tarball fresh install/u)
})
