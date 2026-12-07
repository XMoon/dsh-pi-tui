/**
 * Real-fd evidence for the process diagnostic scope: the protected TTY routes
 * console/diagnostic/profile output to the role file, buffers only what could
 * not be persisted, and flushes once after the LAST real owner releases the
 * terminal (including an external editor that borrows the scope).
 *
 * The PTY lanes run a real child under the platform `script(1)`; the redirect
 * lane runs the same kind of child with piped stdio. Headless assertions in
 * `diagnostics.test.ts` stay the owner of the pure sink/level contracts.
 * @module @xmoon76/dsh-pi-tui/runtime/process/diagnostics.scope-test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// @ts-expect-error -- the repository's plain-JavaScript tooling helper has no declaration file
import { ptyScriptArgv } from '../../scripts/lib/pty-script.mjs'
// @ts-expect-error -- the repository's plain-JavaScript tooling helper has no declaration file
import { shellQuote } from '../../scripts/lib/dsh-smoke-harness.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const DIAG_MODULE_URL = pathToFileURL(fileURLToPath(new URL('../../src/runtime/process/diagnostics.ts', import.meta.url))).href
const CLIENT_ACTIONS_URL = pathToFileURL(fileURLToPath(new URL('../../src/app/surface/client-actions.ts', import.meta.url))).href

interface ProbeResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Write one probe module and run it under the platform's real-PTY `script(1)`. */
function runPtyProbe(t: test.TestContext, source: string, env: NodeJS.ProcessEnv = {}): ProbeResult {
  const life = testLifecycle(t)
  const dir = life.tempDir('runtime-diagnostics-pty-')
  const probe = join(dir, 'probe.mjs')
  writeFileSync(probe, source)
  const plan = ptyScriptArgv(process.platform, `${shellQuote(process.execPath)} ${shellQuote(probe)}`)
  if (plan.program === undefined) {
    t.skip(plan.unsupported ?? 'no system script(1)')
    return { status: null, stdout: '', stderr: '' }
  }
  const result = spawnSync(plan.program, plan.args, {
    encoding: 'utf8',
    // BSD script(1) refuses a socketpair as its own stdin.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** Run one probe with piped stdio (a legitimate non-TTY redirect). */
function runPipedProbe(t: test.TestContext, source: string, env: NodeJS.ProcessEnv = {}): ProbeResult {
  const life = testLifecycle(t)
  const dir = life.tempDir('runtime-diagnostics-pipe-')
  const probe = join(dir, 'probe.mjs')
  writeFileSync(probe, source)
  const result = spawnSync(process.execPath, [probe], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function roleLogPath(home: string, pid: string): string {
  return join(home, 'logs', 'pi-tui-runtime', 'direct', `runtime-${pid}.log`)
}

function markedPid(stdout: string): string {
  const match = /PROBE_PID (\d+)/u.exec(stdout)
  assert.ok(match !== null, `the probe must report its pid:\n${stdout}`)
  return match[1]!
}

test('a protected TTY diverts console/diagnostics/profiles and flushes necessary reports after the last owner', (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('runtime-diagnostics-pty-home-')
  const source = `
const m1 = await import(${JSON.stringify(DIAG_MODULE_URL)} + '?owner=first')
const m2 = await import(${JSON.stringify(DIAG_MODULE_URL)} + '?owner=second')
const pid = String(process.pid)
const releaseFirst = m1.acquireDiagnosticScope('direct', process.env)
const releaseSecond = m2.acquireDiagnosticScope('direct', process.env)
if (m2.currentDiagnosticRole() !== 'direct') throw new Error('the live scope role must be shared across module generations')
const diag = m1.diagFromEnv(process.env, 'direct')
diag.info('early-info')
diag.debug('early-debug')
diag.warn('protected-warn')
const offDiag = m1.createDiag({ filePath: null, stderrLevel: 'warn' })
offDiag.warn('off-warn')
const borrowedDiag = m1.createDiag({ stderrLevel: 'warn' })
borrowedDiag.warn('borrowed-warn')
console.warn('[connection] connection lost, retry #1')
m1.reportProfile('profile-line', line => { process.stderr.write(line) })
m1.routeTerminalOutput(2, '\\nHUMAN-PENDING\\n', text => { process.stderr.write(text) })
diag.error('fatal-probe', undefined, true)
process.stdout.write('PROBE_PID ' + pid + '\\n')
process.stdout.write('BEFORE_RELEASE\\n')
releaseFirst()
console.warn('[connection] connection lost, retry #2')
const heldWarn = console.warn
process.stdout.write('END_PROTECTED\\n')
releaseSecond()
process.stdout.write('AFTER_RELEASE\\n')
heldWarn('held-wrapper-after-release')
console.warn('after-release-console')
diag.dispose()
offDiag.dispose()
borrowedDiag.dispose()
`
  const result = runPtyProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
  const transcript = `${result.stdout}${result.stderr}`
  const pid = markedPid(result.stdout)
  const file = roleLogPath(home, pid)
  assert.ok(existsSync(file), `the role log must be created lazily at the first real record: ${file}`)
  assert.equal(statSync(file).mode & 0o777, 0o600, 'the role-default file must be owner-only')
  const content = readFileSync(file, 'utf8')
  assert.match(content, / INFO early-info\n/u)
  assert.ok(!content.includes('early-debug'), 'the debug record is below the default file level')
  assert.match(content, / WARN protected-warn\n/u)
  assert.match(content, / WARN borrowed-warn\n/u, 'a file-less diag borrows the live role writer')
  assert.match(content, /\[connection\] connection lost, retry #1/u)
  assert.match(content, /profile-line/u, 'an opt-in profile record keeps its raw line in the role file')
  assert.match(content, / ERROR fatal-probe\n/u)
  assert.ok(!content.includes('off-warn'), 'an explicit log-off never falls back to another file')
  assert.ok(!content.includes('after-release-console'), 'the post-release console call is no longer intercepted')
  assert.ok(!content.includes('human-pending'), 'a human line is never written to the file')

  const before = transcript.slice(0, transcript.indexOf('BEFORE_RELEASE'))
  assert.ok(!before.includes('protected-warn'), 'a persisted diagnostic must not reach the protected terminal')
  assert.ok(!before.includes('[connection]'), 'console output must not reach the protected terminal')
  assert.ok(!before.includes('profile-line'), 'a profile record must not reach the protected terminal')
  assert.ok(!before.includes('HUMAN-PENDING'), 'a human line waits for the final release')
  assert.ok(!before.includes('fatal-probe'), 'the fatal line waits for the final release')
  const protectedWindow = transcript.slice(transcript.indexOf('BEFORE_RELEASE'), transcript.indexOf('END_PROTECTED'))
  assert.ok(!protectedWindow.includes('protected-warn'), 'a diag record written to the file must not be replayed at the terminal')
  assert.ok(!protectedWindow.includes('fatal-probe'), 'the fatal line waits for the final release')
  const afterEnd = transcript.slice(transcript.indexOf('END_PROTECTED'))
  assert.ok(afterEnd.includes('HUMAN-PENDING'), 'the buffered human line is written once after release')
  assert.ok(afterEnd.includes('fatal-probe'), 'the fatal line is visible after release even though it was persisted')
  assert.ok(afterEnd.includes('off-warn'), 'a log-off record with an original stderr duty is delivered once at release')
  const afterMarker = transcript.slice(transcript.indexOf('AFTER_RELEASE'))
  assert.ok(afterMarker.includes('after-release-console'), 'the last owner release restores the real console')
  assert.ok(afterMarker.includes('held-wrapper-after-release'),
    'a wrapper held past the last release passes through to the true original instead of reopening the sink')
  assert.match(content, /\[connection\] connection lost, retry #2/u,
    'a console wrapper still held after the first owner release reads the live scope')
})

test('the pending buffer keeps the human reserve and reports the bounded overflow', (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('runtime-diagnostics-budget-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
const diag = m.createDiag({ filePath: null, stderrLevel: 'warn' })
diag.warn('long-record-' + 'y'.repeat(10000))
for (let i = 0; i < 60; i += 1) diag.warn('overflow-record-' + String(i) + '-' + 'x'.repeat(900))
m.routeTerminalOutput(2, '\\nHUMAN-RESERVED\\n', text => { process.stderr.write(text) })
process.stdout.write('END_RECORDS\\n')
release()
process.stdout.write('AFTER_RELEASE\\n')
`
  const result = runPtyProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
  const transcript = `${result.stdout}${result.stderr}`
  const after = transcript.slice(transcript.indexOf('END_RECORDS'))
  assert.ok(after.includes('HUMAN-RESERVED'),
    'the reserved human budget survives a saturated ordinary pending buffer')
  assert.match(after, /diagnostic record\(s\) omitted \(pending budget exceeded\)/u,
    'the final flush states the real omitted count')
  assert.match(after, /\[truncated\]/u, 'an over-budget record is truncated on a UTF-8 boundary and marked')
  assert.ok(!after.includes('y'.repeat(5000)), 'the truncated record must not carry the whole over-budget payload')
  const overflow = (after.match(/overflow-record-/gu) ?? []).length
  assert.ok(overflow > 0 && overflow < 60, `the ordinary pending budget must be bounded, got ${overflow} records`)
  assert.ok(!transcript.slice(0, transcript.indexOf('END_RECORDS')).includes('HUMAN-RESERVED'),
    'the reserved human line never reaches the protected terminal early')
})

test('a legitimate stderr redirect keeps the original writers and never buffers', (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('runtime-diagnostics-redirect-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
const diag = m.diagFromEnv(process.env, 'direct')
diag.warn('redirect-diag')
console.warn('redirect-console')
m.routeTerminalOutput(2, 'redirect-human\\n', text => { process.stderr.write(text) })
process.stdout.write('PROBE_PID ' + String(process.pid) + '\\n')
release()
diag.dispose()
`
  const result = runPipedProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the piped probe failed:\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, / WARN redirect-diag\n/u)
  assert.match(result.stderr, /redirect-console/u)
  assert.match(result.stderr, /redirect-human\n/u, 'a redirected fd keeps the immediate human writer')
  const file = readFileSync(roleLogPath(home, markedPid(result.stdout)), 'utf8')
  assert.match(file, / WARN redirect-diag\n/u, 'the diag file still receives its normal record')
  assert.ok(!file.includes('redirect-console'), 'console output is not duplicated into the file on a redirect')
  assert.ok(!file.includes('redirect-human'), 'a human line is never written to the file')
})

test('constructing and releasing a scope without records creates no role file', (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('runtime-diagnostics-lazy-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
release()
`
  const result = runPipedProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the piped probe failed:\n${result.stdout}\n${result.stderr}`)
  assert.ok(!existsSync(join(home, 'logs', 'pi-tui-runtime', 'direct')),
    'no directory/file may be created by construction or an empty scope')
})

test('an external editor holds the scope: the retired root does not flush into the editor', (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('runtime-diagnostics-editor-home-')
  const editor = join(life.tempDir('runtime-diagnostics-editor-bin-'), 'editor.sh')
  const marker = join(home, 'editor-started')
  writeFileSync(editor, `#!/bin/sh\ntouch ${shellQuote(marker)}\nsleep 0.4\necho EDITOR_EXITING\nsleep 0.2\n`)
  chmodSync(editor, 0o755)
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const actions = await import(${JSON.stringify(CLIENT_ACTIONS_URL)})
process.stdout.write('PROBE_PID ' + String(process.pid) + '\\n')
const releaseRoot = m.acquireDiagnosticScope('direct', process.env)
const client = actions.createClientActions()
const editing = client.openExternalEditor('draft')
const deadline = Date.now() + 10000
while (!(await import('node:fs')).existsSync(process.env.PROBE_EDITOR_MARKER)) {
  if (Date.now() > deadline) throw new Error('the fake editor did not start')
  await new Promise(resolve => setTimeout(resolve, 10))
}
releaseRoot()
console.warn('during-editor')
m.routeTerminalOutput(2, 'HUMAN-DURING-EDITOR\\n', text => { process.stderr.write(text) })
process.stdout.write('ROOT_RELEASED\\n')
await editing
process.stdout.write('EDITOR_CLOSED\\n')
`
  const result = runPtyProbe(t, source, {
    DSH_HOME: home,
    VISUAL: editor,
    PROBE_EDITOR_MARKER: marker,
  })
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
  const transcript = `${result.stdout}${result.stderr}`
  const pid = markedPid(result.stdout)
  const file = readFileSync(roleLogPath(home, pid), 'utf8')
  assert.match(file, /during-editor/u,
    'the editor-held scope still persists the console record instead of the terminal')
  const beforeRootRelease = transcript.slice(0, transcript.indexOf('ROOT_RELEASED'))
  assert.ok(!beforeRootRelease.includes('during-editor'),
    'the editor-held scope never writes the console record to the terminal')
  assert.ok(!beforeRootRelease.includes('HUMAN-DURING-EDITOR'),
    'a human line waits for the last real terminal owner')
  const beforeEditorExit = transcript.slice(0, transcript.indexOf('EDITOR_EXITING'))
  assert.ok(!beforeEditorExit.includes('HUMAN-DURING-EDITOR'),
    'no pending byte may be replayed while the real editor child is still on screen')
  const afterEditorExit = transcript.slice(transcript.indexOf('EDITOR_EXITING'))
  assert.ok(afterEditorExit.includes('HUMAN-DURING-EDITOR'),
    'the editor close releases the last scope reference and flushes once')
})

test('a log file that cannot be opened stays silent and never reopens', (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('runtime-diagnostics-open-failure-')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'logs'), 'not a directory')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
const diag = m.diagFromEnv(process.env, 'direct')
diag.warn('open-failure-warn')
release()
diag.dispose()
`
  const result = runPipedProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the piped probe failed:\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, / WARN open-failure-warn\n/u,
    'a redirect keeps the original stderr writer when the role file cannot be opened')
  assert.ok(!result.stderr.includes('diag file sink disabled'),
    'an OPEN failure adds no invented sink-loss line')
})
