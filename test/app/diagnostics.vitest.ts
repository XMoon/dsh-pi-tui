/**
 * Headless tests for the diagnostics channel: level filtering, line format,
 * field rendering, env resolution, and the file sink.
 * @module @xmoon76/dsh-pi-tui/runtime/process/diagnostics.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createDiag, diagFromEnv, type DiagSink } from '../../src/runtime/process/diagnostics.ts'

/** Absolute path of the module for the child-process fd-2 probes. */
const DIAG_MODULE_PATH = fileURLToPath(new URL('../../src/runtime/process/diagnostics.ts', import.meta.url))

/** Collect every written line. */
function collector(): { lines: string[]; sink: DiagSink } {
  const lines: string[] = []
  return {
    lines,
    sink: { write: (line) => { lines.push(line) } },
  }
}

test('custom sinks observe every line; format and fields render', () => {
  const { lines, sink } = collector()
  const diag = createDiag({ fileLevel: 'info', stderrLevel: 'off', sinks: [sink], now: () => new Date(2026, 7, 15, 10, 5, 3, 42) })
  diag.debug('a debug line', { fileEvents: 0, memoryEvents: 0, tags: ['a', 'b'] })
  diag.info('boot', { pid: 42 })
  diag.warn('guard diverged', { fileEvents: 5, memoryEvents: 4 })
  diag.error('resume failed', { error: 'boom' })
  assert.equal(lines.length, 4)
  assert.match(lines[0], /^\[tui\] 2026-08-15T10:05:03\.042[+-]\d{2}:\d{2} DEBUG a debug line fileEvents=0 memoryEvents=0 tags=\["a","b"\]\n$/)
  assert.match(lines[1], / INFO boot pid=42\n$/)
  assert.match(lines[2], / WARN guard diverged fileEvents=5 memoryEvents=4\n$/)
  assert.match(lines[3], / ERROR resume failed error=boom\n$/)
})

test('file sink appends to the configured path and applies the file level', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('diag-test-')
  const path = join(dir, 'tui.log')
  const diag = createDiag({ fileLevel: 'info', stderrLevel: 'off', filePath: path })
  diag.debug('dropped by the info threshold')
  diag.info('boot', { pid: 7 })
  diag.dispose()
  const content = readFileSync(path, 'utf8')
  assert.match(content, / INFO boot pid=7\n$/)
  assert.ok(!content.includes('dropped by the info threshold'), 'debug line must be filtered out of the file')
})

test('a hostile field value never throws: circular + hostile toString both degrade', () => {
  const { lines, sink } = collector()
  const diag = createDiag({ fileLevel: 'debug', stderrLevel: 'off', sinks: [sink] })
  const circular: Record<string, unknown> = {}
  circular.self = circular
  // JSON.stringify fails on the cycle; the fallback must not throw either
  // (a hostile toString would previously escape the never-throw contract).
  diag.error('probe', { circular })
  assert.ok(lines.length >= 1, 'the line is still written')
  assert.match(lines[0]!, /ERROR probe/)
  // A hostile value that breaks BOTH paths: JSON.stringify fails on the
  // cycle AND String() throws (hostile toString) — the write must not
  // throw and the line carries the fixed placeholder.
  const hostile: Record<string, unknown> = {}
  hostile.self = hostile
  hostile.toString = () => { throw new Error('diag fallback exploded') }
  assert.doesNotThrow(() => diag.error('probe', { hostile }))
  assert.match(lines[1]!, /hostile=<unprintable error>/)
})

test('stderr threshold: lines below stderrLevel never reach fd 2', () => {
  // fd 2 is written with a raw `writeSync`, so the only faithful witness is a
  // child process whose stderr is captured.
  const script = [
    `import { createDiag } from ${JSON.stringify(DIAG_MODULE_PATH)}`,
    "const diag = createDiag({ fileLevel: 'info', stderrLevel: 'warn', now: () => new Date(2026, 7, 15, 10, 0, 0) })",
    "diag.debug('dbg-probe')",
    "diag.info('inf-probe')",
    "diag.warn('wrn-probe')",
    "diag.error('err-probe')",
    'diag.dispose()',
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(result.status, 0, `child failed: ${result.stderr}`)
  assert.match(result.stderr, / WARN wrn-probe\n/)
  assert.match(result.stderr, / ERROR err-probe\n/)
  assert.ok(!result.stderr.includes('dbg-probe'), 'a debug line is below the stderr threshold')
  assert.ok(!result.stderr.includes('inf-probe'), 'an info line is below the stderr threshold')
})

test('a file write failure disables the sink without throwing', (t) => {
  // /dev/full accepts the open and fails every write with ENOSPC — the only
  // deterministic way to reach the file-write failure branch.
  if (!existsSync('/dev/full')) {
    t.skip('no /dev/full on this platform')
    return
  }
  const script = [
    `import { createDiag } from ${JSON.stringify(DIAG_MODULE_PATH)}`,
    "const diag = createDiag({ fileLevel: 'debug', stderrLevel: 'off', filePath: '/dev/full' })",
    "diag.debug('triggers-the-write')",
    "diag.info('after-the-failure')",
    'diag.dispose()',
    'diag.dispose()',
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(result.status, 0, `a failed file sink must never escape: ${result.stderr}`)
  assert.equal((result.stderr.match(/diag file sink disabled/g) ?? []).length, 1,
    'the sink-loss record is written exactly once, then the sink stays disabled')
  assert.match(result.stderr, /diag file sink disabled \(ENOSPC\)/u, 'the write errno is preserved')
  assert.ok(!result.stderr.includes('after-the-failure'), 'stderrLevel off keeps the lines off fd 2')
})

test('a file open failure disables the sink, preserves the errno and reports loss once', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('diag-open-failure-')
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'not a directory')
  const filePath = join(blocker, 'tui.log')
  const script = [
    `import { createDiag } from ${JSON.stringify(DIAG_MODULE_PATH)}`,
    "import { existsSync } from 'node:fs'",
    `const filePath = ${JSON.stringify(filePath)}`,
    "const diag = createDiag({ fileLevel: 'debug', stderrLevel: 'off', filePath })",
    "diag.info('first')",
    "diag.info('second')",
    'diag.dispose()',
    "process.stdout.write('OBSERVED:' + String(existsSync(filePath)))",
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(result.status, 0, `a failed open must never escape: ${result.stderr}`)
  assert.equal(result.stdout, 'OBSERVED:false')
  assert.equal((result.stderr.match(/diag file sink disabled/g) ?? []).length, 1,
    'the initial mkdir/open failure triggers sink-loss reporting exactly once')
  assert.match(result.stderr, /diag file sink disabled \([A-Z][A-Z0-9_]+\)\n$/u, 'the open errno is preserved')
  assert.equal(result.stderr.includes(dir), false, 'the sink-loss record never leaks paths')
  assert.equal(existsSync(filePath), false)
})

test('dispose is idempotent and no line is written after it', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('diag-dispose-')
  const filePath = join(dir, 'tui.log')
  const diag = createDiag({ fileLevel: 'info', stderrLevel: 'off', filePath })
  diag.info('boot', { pid: 9 })
  diag.dispose()
  const written = readFileSync(filePath, 'utf8')
  assert.match(written, / INFO boot pid=9\n$/)
  assert.doesNotThrow(() => diag.dispose())
  assert.doesNotThrow(() => diag.dispose())
  assert.doesNotThrow(() => diag.info('after dispose', {}))
  assert.equal(readFileSync(filePath, 'utf8'), written, 'the closed handle is never reopened')
})

test('explicit file, configured level and disabled values act on the actual sink', t => {
  const home = testLifecycle({ after: t.onTestFinished }).tempDir('diag-configured-')
  const path = join(home, 'exact.log')
  const fallback = diagFromEnv({ DSH_HOME: home, DSH_PI_TUI_LOG: path, DSH_PI_TUI_LOG_LEVEL: 'bogus' }, 'direct')
  fallback.debug('filtered')
  fallback.info('default info')
  fallback.dispose()
  const debug = diagFromEnv({ DSH_HOME: home, DSH_PI_TUI_LOG: path, DSH_PI_TUI_LOG_LEVEL: 'debug' }, 'host')
  debug.debug('configured debug')
  debug.dispose()
  const content = readFileSync(path, 'utf8')
  assert.match(content, / INFO default info\n/u)
  assert.match(content, / DEBUG configured debug\n/u)
  assert.doesNotMatch(content, /filtered/u)
  for (const off of ['off', '']) {
    const diag = diagFromEnv({ DSH_HOME: home, DSH_PI_TUI_LOG: off }, 'client')
    diag.info('no ordinary file')
    diag.dispose()
  }
  assert.equal(existsSync(join(home, 'logs')), false)
})

test('construction is lazy: a role channel creates the file only at its first qualifying record', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('diag-lazy-role-')
  const diag = diagFromEnv({ DSH_HOME: home }, 'direct')
  const path = join(home, 'logs', 'pi-tui-runtime', 'direct', `runtime-${process.pid}.log`)
  assert.equal(existsSync(path), false, 'constructing the channel must not create the role file')
  diag.debug('below the default info threshold')
  assert.equal(existsSync(path), false, 'a filtered record must not create the file')
  diag.info('first persisted record')
  assert.equal(existsSync(path), true)
  assert.equal(statSync(path).mode & 0o777, 0o600, 'the role-default file is owner-only')
  assert.match(readFileSync(path, 'utf8'), / INFO first persisted record\n$/)
  diag.dispose()
})

test('dispose before the first record never creates the file, and a disposed sink never reopens', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('diag-dispose-before-open-')
  const path = join(home, 'logs', 'pi-tui-runtime', 'client', `runtime-${process.pid}.log`)
  const diag = diagFromEnv({ DSH_HOME: home }, 'client')
  diag.dispose()
  diag.info('after dispose')
  assert.equal(existsSync(path), false, 'a disposed never-opened sink must not create or reopen the file')
  const current = diagFromEnv({ DSH_HOME: home }, 'client')
  current.info('current Client')
  current.dispose()
  assert.match(readFileSync(path, 'utf8'), / INFO current Client\n/u)
})

test('the role log appends records from more than one channel of the same role', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('diag-append-role-')
  const path = join(home, 'logs', 'pi-tui-runtime', 'host', `runtime-${process.pid}.log`)
  const first = diagFromEnv({ DSH_HOME: home }, 'host')
  const second = diagFromEnv({ DSH_HOME: home }, 'host')
  first.warn('first instance')
  second.warn('second instance')
  first.dispose()
  second.dispose()
  const content = readFileSync(path, 'utf8')
  assert.match(content, / WARN first instance\n/u)
  assert.match(content, / WARN second instance\n/u)
})
