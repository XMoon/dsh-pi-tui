import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'vitest'

import { testLifecycle } from '../support/temp-lifecycle.ts'
import { readPidRecords, waitForPidRecords, waitForNoExecuting } from '../support/pid-records.ts'
import { cleanupTimedOutProcessTree, runBounded } from '../../scripts/lib/process.mjs'

const recordSelf = `
function recordSelf(kind, path) {
  let start = '-'
  if (process.platform === 'linux') {
    const stat = readFileSync('/proc/self/stat', 'utf8')
    start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  }
  appendFileSync(path, kind + ' ' + process.pid + ' ' + start + '\\n')
}
`
const descendant = `
const { appendFileSync, readFileSync } = require('node:fs')
${recordSelf}
process.on('SIGTERM', () => {})
recordSelf('descendant', process.argv[1])
// reason: a fixture self-exit bounds cleanup if the process-group termination under test fails.
setTimeout(() => {}, 10_000)
`
function parentProgram(record) {
  return `import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
${recordSelf}
const record = ${JSON.stringify(record)}
recordSelf('parent', record)
spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, record], { stdio: 'ignore' })
// reason: the parent stays alive until the tested signal/timeout, with a bounded fault lifetime.
setTimeout(() => {}, 10_000)
`
}

function processFixture(t) {
  const life = testLifecycle({ after: t.onTestFinished })
  const directory = life.tempDir('dsh-process-test-')
  const record = join(directory, 'pids')
  const executable = join(directory, 'fake-pnpm.mjs')
  writeFileSync(executable, '#!/usr/bin/env node\n' + parentProgram(record))
  chmodSync(executable, 0o755)
  life.retainOnCleanupFailure()
  life.defer(async () => assert.deepEqual(await waitForNoExecuting(readPidRecords(record), 12_000), []))
  return { life, directory, record, executable }
}

async function assertStopped(record) {
  const records = readPidRecords(record)
  assert.deepEqual(records.map(entry => entry.kind), ['parent', 'descendant'], 'both fixture processes must actually start')
  assert.deepEqual(await waitForNoExecuting(records, 1_000), [], 'the actual process tree must stop')
}

test('synchronous timeout cleanup dispatches the platform process-tree operation', () => {
  const windowsCalls = []
  cleanupTimedOutProcessTree(
    { pid: 42, error: { code: 'ETIMEDOUT' } },
    { platform: 'win32', spawnSync: (...args) => windowsCalls.push(args) },
  )
  assert.deepEqual(windowsCalls[0], [
    'taskkill',
    ['/pid', '42', '/t', '/f'],
    { stdio: 'ignore', timeout: 5_000 },
  ])

  const unixCalls = []
  cleanupTimedOutProcessTree(
    { pid: 43, error: { code: 'ETIMEDOUT' } },
    { platform: 'linux', detached: true, kill: (...args) => unixCalls.push(args) },
  )
  assert.deepEqual(unixCalls, [[-43, 'SIGKILL']])
})

test('bounded process execution kills descendants after timeout', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32') t.skip('POSIX process-group termination')
  const { record, executable } = processFixture(t)
  const result = await runBounded(process.execPath, [executable], {
    timeoutMs: 2_000,
    label: 'process-tree-test',
  })
  assert.equal(result.timedOut, true)
  assert.equal(result.error?.code, 'ETIMEDOUT')
  await assertStopped(record)
})

test('bounded process execution reports missing commands without hanging', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const result = await runBounded(join(life.tempDir('missing-command-'), 'missing'), [], { timeoutMs: 1_000 })
  assert.equal(result.status, null)
  assert.equal(result.timedOut, false)
  assert.equal(result.error?.code, 'ENOENT')
})

test('test-environment preparation bounds its package-manager child tree', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32') t.skip('POSIX package-manager fixture')
  const { record, directory, executable } = processFixture(t)
  const previousExecutable = process.env.PNPM_EXECUTABLE
  process.env.PNPM_EXECUTABLE = executable
  try {
    const { runInstall } = await import('../../scripts/prepare-dsh-test-environment.mjs')
    await assert.rejects(
      () => runInstall(directory, ['install', '--frozen-lockfile'], { timeoutMs: 2_000 }),
      /timed out/u,
    )
    await assertStopped(record)
  } finally {
    if (previousExecutable === undefined) delete process.env.PNPM_EXECUTABLE
    else process.env.PNPM_EXECUTABLE = previousExecutable
  }
})

test('SIGTERM lets test-environment preparation restore temporary metadata', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32') t.skip('POSIX signal and package-manager fixture')
  const { life, directory, record, executable } = processFixture(t)
  const driver = join(directory, 'driver.mjs')
  const workspace = join(directory, 'workspace')
  const workspaceFile = join(workspace, 'pnpm-workspace.yaml')
  const packagePath = join(workspace, 'package.json')
  const originalPackage = `${JSON.stringify({ name: 'signal-test', packageManager: 'pnpm@11.7.0' }, null, 2)}\n`
  const originalWorkspace = 'packages:\n- packages/*\n'
  mkdirSync(workspace, { recursive: true })
  writeFileSync(packagePath, originalPackage)
  writeFileSync(workspaceFile, originalWorkspace)
  const helper = pathToFileURL(fileURLToPath(new URL('../../scripts/prepare-dsh-test-environment.mjs', import.meta.url))).href
  writeFileSync(driver, `import { prepareDshTestEnvironment } from ${JSON.stringify(helper)}\ntry { await prepareDshTestEnvironment({ mode: 'npm', workspace: process.env.DSH_TEST_WORKSPACE, dshVersion: '0.1.2-alpha.1' }) } catch {}\n`)
  const child = spawn(process.execPath, [driver], {
    env: { ...process.env, PNPM_EXECUTABLE: executable, DSH_TEST_WORKSPACE: workspace },
    stdio: 'ignore',
  })
  const closed = once(child, 'close')
  closed.catch(() => {})
  life.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await closed
  })
  await waitForPidRecords(record, 2, 5_000)
  assert.equal(JSON.parse(readFileSync(packagePath, 'utf8')).packageManager, undefined, 'the actual temporary package metadata must be in place before cancellation')
  child.kill('SIGTERM')
  const [code] = await closed
  assert.equal(code, 143)
  assert.equal(readFileSync(packagePath, 'utf8'), originalPackage)
  assert.equal(readFileSync(workspaceFile, 'utf8'), originalWorkspace)
  await assertStopped(record)
})
