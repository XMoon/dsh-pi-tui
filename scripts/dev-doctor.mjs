#!/usr/bin/env node
/**
 * Read-only diagnostic for the pinned Source Mode environment of one
 * dsh-pi-tui worktree. npm workspace dependencies have no persistent state or
 * doctor; `mise run setup` owns their installation and transition.
 *
 * The doctor never installs, builds, deletes, or rewrites anything. It reports
 * one of READY, STALE, MISSING, or BROKEN and gives the same bootstrap command
 * for every non-ready state.
 *
 * @module dev-doctor
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEV_STATE_FILE,
  hashFile,
  resolveDshDevContext,
  sourceEnvironment,
} from './dsh-dev-context.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SOURCE_HELPER_RELATIVE = join('scripts', 'lib', 'dsh-distribution.mjs')
const STATUS_ORDER = { READY: 0, MISSING: 1, STALE: 2, BROKEN: 3 }

function diagnostic(status, message) {
  return { status, message }
}

function commandOutput(command, args, environment = process.env) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error !== undefined || result.status !== 0) {
    return { value: undefined, error: result.error?.message ?? ((result.stderr ?? '').trim() || `exit ${result.status ?? 'unknown'}`) }
  }
  return { value: (result.stdout ?? '').trim(), error: undefined }
}

function pnpmVersion() {
  const env = {
    ...process.env,
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
  }
  const configured = env.PNPM_EXECUTABLE
  const command = typeof configured === 'string' && configured !== '' ? configured : 'pnpm'
  return commandOutput(command, ['--version'], env)
}

function nodeVersionOkay() {
  const [majorText, minorText] = process.versions.node.split('.')
  const major = Number(majorText)
  const minor = Number(minorText)
  return major >= 24 || (major === 22 && minor >= 19)
}

function readState(path) {
  if (!existsSync(path)) return { value: undefined, error: undefined }
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
      return { value: undefined, error: 'local state must be a regular file' }
    }
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { value: undefined, error: 'local state must be an object' }
    }
    return { value, error: undefined }
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) }
  }
}

function loadHelper(context) {
  const path = join(context.root, SOURCE_HELPER_RELATIVE)
  if (!existsSync(path)) return { path, helper: undefined, error: undefined }
  return import(pathToFileURL(path).href)
    .then(helper => ({ path, helper, error: undefined }))
    .catch(error => ({ path, helper: undefined, error: error instanceof Error ? error.message : String(error) }))
}

function stateMatches(context, state, distributionPath, pnpm) {
  if (state === undefined) return diagnostic('MISSING', `${DEV_STATE_FILE} is missing`)
  if (state.schemaVersion !== 1) return diagnostic('BROKEN', `${DEV_STATE_FILE} has an unsupported schemaVersion`)
  const required = ['mode', 'node', 'pnpm', 'root', 'packageJsonHash', 'lockfileHash']
  const missing = required.filter(field => !Object.hasOwn(state, field))
  if (missing.length > 0) return diagnostic('BROKEN', `${DEV_STATE_FILE} is missing required fields: ${missing.join(', ')}`)
  if (typeof state.mode !== 'string' || typeof state.node !== 'string' || typeof state.pnpm !== 'string' || typeof state.root !== 'string'
    || typeof state.packageJsonHash !== 'string' || !/^[0-9a-f]{64}$/u.test(state.packageJsonHash)
    || typeof state.lockfileHash !== 'string' || !/^[0-9a-f]{64}$/u.test(state.lockfileHash)) {
    return diagnostic('BROKEN', `${DEV_STATE_FILE} has invalid required field types`)
  }
  if (state.mode !== 'source') return diagnostic('STALE', `local state mode=${state.mode}; expected source`)
  if (context.distribution !== undefined && state.ephemeral !== true) {
    return diagnostic('STALE', 'an explicitly provided source distribution must remain ephemeral')
  }
  if (resolve(distributionPath ?? '') !== resolve(context.sourcePack)) {
    return diagnostic('STALE', 'current source distribution is outside the canonical SHA cache; it is not durable')
  }
  if (state.ephemeral === true) {
    return diagnostic('STALE', 'local state is an ephemeral provided source distribution; run standard source bootstrap for durable cache')
  }
  if (resolve(state.root) !== context.root) {
    return diagnostic('STALE', `local state belongs to ${state.root}`)
  }
  if (state.packageJsonHash !== hashFile(context.packageJsonPath)) {
    return diagnostic('STALE', 'package.json changed since bootstrap')
  }
  const lockfile = join(context.root, 'pnpm-lock.yaml')
  if (state.lockfileHash !== hashFile(lockfile)) {
    return diagnostic('STALE', 'pnpm-lock.yaml changed since bootstrap')
  }
  if (state.node !== String(process.versions.node.split('.')[0])) {
    return diagnostic('STALE', `local state node=${state.node}; current node=${process.versions.node.split('.')[0]}`)
  }
  if (state.pnpm !== pnpm) {
    return diagnostic('STALE', `local state pnpm=${state.pnpm}; current pnpm=${pnpm}`)
  }
  const sourceRequired = ['repository', 'ref', 'expectedVersion', 'distribution']
  const sourceMissing = sourceRequired.filter(field => !Object.hasOwn(state, field))
  if (sourceMissing.length > 0) return diagnostic('BROKEN', `${DEV_STATE_FILE} is missing source fields: ${sourceMissing.join(', ')}`)
  if (typeof state.repository !== 'string' || typeof state.ref !== 'string' || typeof state.expectedVersion !== 'string'
    || typeof state.distribution !== 'string' || !isAbsolute(state.distribution)) {
    return diagnostic('BROKEN', `${DEV_STATE_FILE} has invalid source field types`)
  }
  if (state.repository !== context.source.repository || state.ref !== context.source.ref || state.expectedVersion !== context.source.expectedVersion) {
    return diagnostic('STALE', 'local state does not match the tracked DSH source pin')
  }
  if (resolve(state.distribution) !== resolve(distributionPath ?? '')) {
    return diagnostic('STALE', 'local state distribution does not match the current source pack')
  }
  return undefined
}

function sourceEnvironmentStatus(environment = process.env) {
  const expected = sourceEnvironment({})
  const missing = Object.entries({
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: expected.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN,
    pnpm_config_verify_deps_before_run: expected.pnpm_config_verify_deps_before_run,
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: expected.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS,
    TARBALL_SMOKE_SKIP_INSTALL: expected.TARBALL_SMOKE_SKIP_INSTALL,
  }).filter(([name, value]) => environment[name] !== value).map(([name]) => name)
  if (missing.length > 0) return { ok: false, message: `not loaded (${missing.join(', ')})` }
  return { ok: true, message: 'correct' }
}

function nodeModulesStatus(context) {
  const path = join(context.root, 'node_modules')
  if (!existsSync(path)) return diagnostic('MISSING', 'node_modules is missing')
  const info = lstatSync(path)
  if (!info.isDirectory() || info.isSymbolicLink()) return diagnostic('BROKEN', 'node_modules must be an independent real directory')
  return undefined
}

function inspectSourceResolution(helper, context, distribution) {
  const problems = []
  const required = helper.sourceInstallPackages(distribution, context.packageJson)
  for (const name of required) {
    try {
      helper.assertSourcePackageResolution(context.root, distribution, name)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = /missing installed package/u.test(message) ? 'MISSING' : 'BROKEN'
      problems.push(diagnostic(status, message))
    }
  }
  return { problems, count: required.length }
}

function bestStatus(diagnostics) {
  if (diagnostics.length === 0) return 'READY'
  return diagnostics.reduce((status, item) => STATUS_ORDER[item.status] > STATUS_ORDER[status] ? item.status : status, 'READY')
}

function addDiagnostics(target, diagnostics) {
  for (const item of diagnostics) if (item !== undefined) target.push(item)
}

function printHuman(context, details) {
  console.log(`DSH mode        ${context.mode}`)
  console.log(`DSH ref         ${context.source.ref}`)
  console.log(`DSH version     ${context.source.expectedVersion}`)
  console.log(`source pack     ${details.sourcePack}`)
  console.log(`node            ${process.versions.node}`)
  console.log(`pnpm            ${details.pnpm ?? 'unavailable'} (declared ${context.packageManager.declared ?? 'none'})`)
  console.log(`node_modules    ${details.nodeModules}`)
  console.log(`workspace DSH   ${details.workspaceResolution}`)
  console.log(`environment     ${details.environment}`)
  for (const warning of details.warnings) console.log(`warning         ${warning}; use pnpm dev:shell when source env is required`)
  console.log(`local state     ${details.state}`)
  console.log(`status          ${details.status}`)
  if (details.status === 'READY') {
    console.log('✓ development environment ready')
  } else {
    console.log('Run:')
    console.log('  mise run source:bootstrap')
  }
}

async function inspect(context) {
  const diagnostics = []
  if (!nodeVersionOkay()) diagnostics.push(diagnostic('BROKEN', `Node ${process.versions.node} does not satisfy the project engine`))

  const pnpm = pnpmVersion()
  if (pnpm.error !== undefined) diagnostics.push(diagnostic('BROKEN', `pnpm is unavailable: ${pnpm.error}`))
  const expectedPnpm = context.packageManager.name === 'pnpm' ? context.packageManager.version : undefined
  if (expectedPnpm !== undefined && pnpm.value !== undefined && pnpm.value !== expectedPnpm) {
    diagnostics.push(diagnostic('STALE', `pnpm ${pnpm.value} does not match packageManager ${expectedPnpm}`))
  }
  if (context.packageManager.name !== undefined && context.packageManager.name !== 'pnpm') {
    diagnostics.push(diagnostic('BROKEN', `packageManager must be pnpm, got ${context.packageManager.declared}`))
  }

  const modules = nodeModulesStatus(context)
  if (modules !== undefined) diagnostics.push(modules)
  const environment = sourceEnvironmentStatus()
  const warnings = environment.ok ? [] : [environment.message]

  let sourcePack = 'missing'
  let workspaceResolution = 'not checked'
  let distributionPath
  const helperResult = await loadHelper(context)
  if (helperResult.error !== undefined) {
    diagnostics.push(diagnostic('BROKEN', `cannot load DSH distribution helper: ${helperResult.error}`))
  } else if (helperResult.helper === undefined) {
    diagnostics.push(diagnostic('BROKEN', `missing ${SOURCE_HELPER_RELATIVE}`))
  } else {
    distributionPath = context.distribution ?? context.sourcePack
    const isSharedCache = resolve(distributionPath) === resolve(context.sourcePack)
    try {
      const distribution = helperResult.helper.loadDshDistribution({
        mode: 'source',
        manifest: distributionPath,
        packageJson: context.packageJsonPath,
        sourceConfig: context.source,
        allowDirty: !isSharedCache,
        sourcePaths: [context.harnessCheckout],
        tempRoots: [context.cacheRoot],
        distributionPaths: [distributionPath],
      })
      sourcePack = isSharedCache ? 'cached' : 'provided'
      if (isSharedCache && (distribution.dirty === true || distribution.reproducible !== true)) {
        diagnostics.push(diagnostic('BROKEN', 'shared source pack is dirty or non-reproducible'))
      }
      const resolution = inspectSourceResolution(helperResult.helper, context, distribution)
      workspaceResolution = resolution.problems.length === 0 ? 'correct' : 'incorrect'
      addDiagnostics(diagnostics, resolution.problems)
      if (resolution.count === 0) diagnostics.push(diagnostic('BROKEN', 'source distribution contains no packages'))
    } catch (error) {
      workspaceResolution = 'incorrect'
      const message = error instanceof Error ? error.message : String(error)
      diagnostics.push(diagnostic(existsSync(distributionPath ?? '') ? 'BROKEN' : 'MISSING', message))
    }
  }

  const stateResult = readState(context.statePath)
  if (stateResult.error !== undefined) diagnostics.push(diagnostic('BROKEN', `${DEV_STATE_FILE}: ${stateResult.error}`))
  const stateDiagnostic = stateMatches(context, stateResult.value, distributionPath ?? context.sourcePack, pnpm.value)
  if (stateDiagnostic !== undefined) diagnostics.push(stateDiagnostic)

  const status = bestStatus(diagnostics)
  return {
    status,
    pnpm: pnpm.value,
    nodeModules: modules === undefined ? 'present' : 'missing/broken',
    workspaceResolution,
    environment: environment.message,
    warnings,
    state: stateResult.error ?? (stateResult.value === undefined ? 'missing' : stateDiagnostic?.message ?? 'matches'),
    sourcePack,
    diagnostics,
  }
}

function parseCli() {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  const { values } = parseArgs({
    args,
    options: {
      root: { type: 'string' },
      mode: { type: 'string' },
      config: { type: 'string' },
      distribution: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: false,
  })
  return values
}

export const _test = {
  bestStatus,
  sourceEnvironmentStatus,
  inspectSourceResolution,
  stateMatches,
}

export async function diagnoseDevelopmentEnvironment(options = {}) {
  const context = resolveDshDevContext(options)
  if (context.mode !== 'source') {
    throw new Error('dev-doctor supports Source Mode only; run `mise run source:doctor` for Source Mode')
  }
  const details = await inspect(context)
  return { context, details }
}

async function main() {
  const values = parseCli()
  const result = await diagnoseDevelopmentEnvironment({
    root: values.root,
    mode: values.mode,
    config: values.config,
    distribution: values.distribution,
  })
  if (values.json === true) {
    console.log(JSON.stringify({
      status: result.details.status,
      mode: result.context.mode,
      source: result.context.source,
      sourcePack: result.context.sourcePack,
      workspaceResolution: result.details.workspaceResolution,
      environment: result.details.environment,
      warnings: result.details.warnings,
      diagnostics: result.details.diagnostics,
    }, null, 2))
  } else {
    printHuman(result.context, result.details)
  }
  if (result.details.status !== 'READY') process.exitCode = 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === SCRIPT_PATH) {
  main().catch(error => {
    console.error(`DSH_DEV_DOCTOR_FAILURE: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
