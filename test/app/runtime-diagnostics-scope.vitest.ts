/**
 * Real-fd evidence for the process diagnostic scope: the protected TTY routes
 * console/diagnostic/profile output to the role file, buffers only what could
 * not be persisted, and flushes once after the LAST real owner releases the
 * terminal (including an external editor that borrows the scope). The same
 * file also pins the abandoned/unproven-release meaning (only the unsafe
 * physical terminal is fenced; eligible file and redirected output continue)
 * and the configured ordinary file level.
 *
 * The PTY lanes run a real child under the platform `script(1)`; the redirect
 * lanes run the same kind of child with piped stdio. Headless assertions in
 * `diagnostics.vitest.ts` stay the owner of the ordinary sink/level contracts.
 * @module @xmoon76/dsh-pi-tui/runtime/process/diagnostics.scope-test
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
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

/** The repository's PTY builder supports Linux and macOS `script(1)` only. */
const PTY_SKIP = process.platform === 'linux' || process.platform === 'darwin'
  ? false
  : 'system script(1) real-PTY lanes are not supported on this platform'

interface ProbeResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Write one probe module and run it under the platform's real-PTY `script(1)`. */
function runPtyProbe(t: TestContext, source: string, env: NodeJS.ProcessEnv = {}, stderrRedirect?: string): ProbeResult {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('runtime-diagnostics-pty-')
  const probe = join(dir, 'probe.mjs')
  writeFileSync(probe, source)
  const command = `${shellQuote(process.execPath)} ${shellQuote(probe)}${stderrRedirect === undefined ? '' : ` 2> ${shellQuote(stderrRedirect)}`}`
  const plan = ptyScriptArgv(process.platform, command)
  if (plan.program === undefined) throw new Error(plan.unsupported ?? 'no system script(1)')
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
function runPipedProbe(t: TestContext, source: string, env: NodeJS.ProcessEnv = {}): ProbeResult {
  const life = testLifecycle({ after: t.onTestFinished })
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

/** One transcript line without the PTY's CR folding. */
function transcriptLines(text: string): string[] {
  return text.split('\n').map(line => line.replace(/\r+$/u, ''))
}

test('a protected TTY diverts console/diagnostics/profiles and flushes necessary reports after the last owner', { skip: Boolean(PTY_SKIP) }, (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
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
  assert.equal(afterEnd.split('HUMAN-PENDING').length - 1, 1, 'the buffered human line is written once after release')
  assert.ok(afterEnd.includes('fatal-probe'), 'the fatal line is visible after release even though it was persisted')
  assert.ok(afterEnd.includes('off-warn'), 'a log-off record with an original stderr duty is delivered once at release')
  const afterMarker = transcript.slice(transcript.indexOf('AFTER_RELEASE'))
  assert.ok(afterMarker.includes('after-release-console'), 'the last owner release restores the real console')
  assert.ok(afterMarker.includes('held-wrapper-after-release'),
    'a wrapper held past the last release passes through to the true original instead of reopening the sink')
  assert.match(content, /\[connection\] connection lost, retry #2/u,
    'a console wrapper still held after the first owner release reads the live scope')
})

test('the configured ordinary level filters console and borrowed diagnostics, while profile bypasses it', { skip: Boolean(PTY_SKIP) }, (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('runtime-diagnostics-level-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
const diag = m.diagFromEnv(process.env, 'direct')
const borrowed = m.createDiag({ stderrLevel: 'warn' })
console.warn('level-warn')
borrowed.warn('level-borrowed')
diag.error('level-error')
m.reportProfile('level-profile', line => { process.stderr.write(line) })
process.stdout.write('PROBE_PID ' + String(process.pid) + '\\n')
process.stdout.write('LEVEL_END_PROTECTED\\n')
release()
process.stdout.write('LEVEL_AFTER_RELEASE\\n')
diag.dispose()
borrowed.dispose()
`
  const result = runPtyProbe(t, source, { DSH_HOME: home, DSH_PI_TUI_LOG_LEVEL: 'error' })
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
  const transcript = `${result.stdout}${result.stderr}`
  const file = readFileSync(roleLogPath(home, markedPid(result.stdout)), 'utf8')
  assert.match(file, / ERROR level-error\n/u, 'an ERROR record passes the configured level')
  assert.match(file, /level-profile/u, 'profile is the explicit level bypass')
  assert.ok(!file.includes('level-warn'), 'an ordinary WARN below the configured level is not persisted')
  assert.ok(!file.includes('level-borrowed'), 'a borrowed ordinary WARN is not persisted either')
  const beforeRelease = transcript.slice(0, transcript.indexOf('LEVEL_END_PROTECTED'))
  assert.ok(!beforeRelease.includes('level-warn'), 'the filtered console WARN never reaches the protected terminal early')
  const afterRelease = transcript.slice(transcript.indexOf('LEVEL_END_PROTECTED'))
  assert.ok(afterRelease.includes('level-warn'), 'the filtered console WARN keeps its original stderr duty as one pending report')
  assert.ok(afterRelease.includes('level-borrowed'), 'the filtered borrowed WARN keeps its original stderr duty')
  assert.ok(!afterRelease.includes('level-error'), 'a persisted ERROR is not replayed at the terminal')
  assert.ok(!afterRelease.includes('level-profile'), 'a persisted profile line is not replayed at the terminal')
})

test('an abandoned scope with a redirected stderr but a real stdout TTY keeps the stdout fence', { skip: Boolean(PTY_SKIP) }, (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('runtime-diagnostics-mixed-home-')
  const redirect = join(life.tempDir('runtime-diagnostics-mixed-stderr-'), 'stderr.log')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const { isatty } = await import('node:tty')
process.stdout.write('MIXED isatty1=' + isatty(1) + ' isatty2=' + isatty(2) + '\\n')
const releaseRunner = m.acquireDiagnosticScope('direct', process.env)
const releaseRoot = m.acquireDiagnosticScope('direct', process.env)
m.abandonDiagnosticScope()
releaseRunner()
releaseRoot()
m.routeTerminalOutput(1, 'MIXED-STDOUT-HUMAN', text => { process.stdout.write(text) })
m.routeTerminalOutput(2, 'MIXED-STDERR-HUMAN\\n', text => { process.stderr.write(text) })
console.warn('MIXED-STDERR-CONSOLE')
m.diagFromEnv(process.env, 'direct').warn('MIXED-STDERR-DIAG')
process.stdout.write('MIXED-DONE\\n')
`
  const result = runPtyProbe(t, source, { DSH_HOME: home }, redirect)
  assert.equal(result.status, 0, `the PTY probe failed:
${result.stdout}
${result.stderr}`)
  const transcript = `${result.stdout}${result.stderr}`
  assert.match(transcript, /MIXED isatty1=true isatty2=false/u,
    'the child really has a PTY stdout and a redirected stderr')
  assert.match(transcript, /MIXED-DONE/u)
  assert.ok(!transcript.includes('MIXED-STDOUT-HUMAN'),
    'the last release retains the abandoned scope because stdout is still a physical TTY')
  const redirected = readFileSync(redirect, 'utf8')
  assert.match(redirected, /MIXED-STDERR-HUMAN\n/u,
    'a redirected fd2 human line keeps its immediate writer')
  assert.match(redirected, /MIXED-STDERR-CONSOLE/u,
    'a redirected console call is not intercepted by the stdout-only scope')
  assert.match(redirected, / WARN MIXED-STDERR-DIAG\n/u,
    'a redirected ordinary diagnostic keeps its normal file/stderr routes')
  assert.ok(!redirected.includes('MIXED-STDOUT-HUMAN'),
    'the stdout human line is never redirected to stderr')
})

test('the pending buffer keeps the human reserve and reports the bounded multibyte overflow', { skip: Boolean(PTY_SKIP) }, (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('runtime-diagnostics-budget-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
const diag = m.createDiag({ filePath: null, stderrLevel: 'warn' })
diag.warn('long-utf8-' + '漢'.repeat(2000))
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
  const longLine = transcriptLines(after).find(line => line.includes('long-utf8-'))
  assert.ok(longLine !== undefined, 'the over-budget record is delivered')
  assert.match(longLine!, /\[truncated\]/u, 'an over-budget record is truncated and marked')
  assert.ok(!longLine!.includes('\uFFFD'), 'truncation keeps valid UTF-8 (no replacement character)')
  assert.ok(!after.includes('漢'.repeat(1500)),
    'the truncated record must not carry the whole over-budget payload')
  assert.ok(Buffer.byteLength(longLine!, 'utf8') + 1 <= 4096,
    'the per-record bound includes the record separator (line + LF <= 4096 bytes)')
  const overflow = (after.match(/overflow-record-/gu) ?? []).length
  assert.ok(overflow > 0 && overflow < 60, `the ordinary pending budget must be bounded, got ${overflow} records`)
  assert.ok(!transcript.slice(0, transcript.indexOf('END_RECORDS')).includes('HUMAN-RESERVED'),
    'the reserved human line never reaches the protected terminal early')
})

test('a legitimate stderr redirect keeps the original writers and never buffers', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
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

test('an abandoned scope keeps a redirected fd immediate', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('runtime-diagnostics-abandon-redirect-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
m.abandonDiagnosticScope()
m.routeTerminalOutput(2, 'redirect-human-after-abandon\\n', text => { process.stderr.write(text) })
console.warn('redirect-console-after-abandon')
m.diagFromEnv(process.env, 'direct').warn('redirect-diag-after-abandon')
process.stdout.write('PROBE_PID ' + String(process.pid) + '\\n')
release()
`
  const result = runPipedProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the piped probe failed:\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, /redirect-human-after-abandon\n/u,
    'a redirected human line stays immediate even after abandonment')
  assert.match(result.stderr, /redirect-console-after-abandon/u,
    'a redirected console call keeps its original writer')
  assert.match(result.stderr, / WARN redirect-diag-after-abandon\n/u,
    'a redirected ordinary diagnostic keeps its original writers')
})

test('constructing and releasing a scope without records creates no role file', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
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

test('an unproven release fences the TTY but keeps eligible file output and drops pending replay', { skip: Boolean(PTY_SKIP) }, (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('runtime-diagnostics-abandon-pty-home-')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const releaseRunner = m.acquireDiagnosticScope('direct', process.env)
const releaseRoot = m.acquireDiagnosticScope('direct', process.env)
const diag = m.diagFromEnv(process.env, 'direct')
const offDiag = m.createDiag({ filePath: null, stderrLevel: 'warn' })
offDiag.warn('pending-before-abandon')
process.stdout.write('PROBE_PID ' + String(process.pid) + '\\n')
m.abandonDiagnosticScope()
releaseRunner()
releaseRoot()
process.stdout.write('ABANDONED_ACTIVE\\n')
console.warn('abandoned-console')
diag.warn('abandoned-diag')
diag.error('abandoned-error')
m.routeTerminalOutput(2, '\\nABANDONED-HUMAN\\n', text => { process.stderr.write(text) })
diag.error('abandoned-fatal', undefined, true)
process.stdout.write('ABANDONED_END\\n')
diag.dispose()
offDiag.dispose()
`
  const result = runPtyProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
  const transcript = `${result.stdout}${result.stderr}`
  const file = readFileSync(roleLogPath(home, markedPid(result.stdout)), 'utf8')
  assert.match(file, /abandoned-console/u, 'a healthy ordinary writer still receives console records')
  assert.match(file, / WARN abandoned-diag\n/u, 'the configured diag file still receives eligible records')
  assert.match(file, / ERROR abandoned-error\n/u)
  assert.match(file, / ERROR abandoned-fatal\n/u)
  assert.ok(!transcript.includes('pending-before-abandon'),
    'an abandoned pending record is never replayed at the terminal')
  assert.ok(!transcript.includes('abandoned-console'),
    'no late console record may reach the unproven physical terminal')
  assert.ok(!transcript.includes('abandoned-diag'),
    'no late ordinary diagnostic may reach the unproven physical terminal')
  assert.ok(!transcript.includes('abandoned-error'),
    'a persisted late ERROR is not replayed at the unproven terminal')
  assert.ok(!transcript.includes('ABANDONED-HUMAN'),
    'a late human line is dropped while the physical terminal is fenced')
  assert.ok(!transcript.includes('abandoned-fatal'),
    'the explicit fatal marker is dropped while the physical terminal is fenced')
  assert.ok(transcript.includes('ABANDONED_END'),
    'the probe reached the end with the scope still fenced (no premature restore)')
})

const EDITOR_SCRIPT = `#!/bin/sh
touch "$PROBE_EDITOR_STARTED"
while [ ! -f "$PROBE_EDITOR_CONTROL" ]; do sleep 0.01; done
if [ "\${PROBE_EDITOR_REPLACE:-0}" = "1" ]; then rm -f "$1"; mkdir "$1"; fi
echo EDITOR_EXITING
exit 0
`

const EDITOR_PROBE = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const actions = await import(${JSON.stringify(CLIENT_ACTIONS_URL)})
const fs = await import('node:fs')
process.stdout.write('PROBE_PID ' + String(process.pid) + '\\n')
const releaseRoot = m.acquireDiagnosticScope('direct', process.env)
const client = actions.createClientActions()
const editing = client.openExternalEditor('draft')
const deadline = Date.now() + 10000
while (!fs.existsSync(process.env.PROBE_EDITOR_STARTED)) {
  if (Date.now() > deadline) throw new Error('the fake editor did not start')
  await new Promise(resolve => setTimeout(resolve, 10))
}
releaseRoot()
console.warn('during-editor')
m.routeTerminalOutput(2, 'HUMAN-DURING-EDITOR\\n', text => { process.stderr.write(text) })
process.stdout.write('ROOT_RELEASED\\n')
fs.writeFileSync(process.env.PROBE_EDITOR_CONTROL, '')
try {
  await editing
} catch (error) {
  process.stdout.write('EDITOR_FAILED ' + String(error?.code ?? error?.message ?? '') + '\\n')
}
process.stdout.write('EDITOR_SETTLED\\n')
`

/** Run one actual editor child whose exit is controlled by this test. */
function runEditorCase(t: TestContext, replaceDraft: boolean): { readonly result: ProbeResult, readonly transcript: string, readonly file: string } {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir(`runtime-diagnostics-editor-${replaceDraft ? 'failure' : 'normal'}-home-`)
  const editor = join(life.tempDir('runtime-diagnostics-editor-bin-'), 'editor.sh')
  const started = join(home, 'editor-started')
  const control = join(home, 'editor-control')
  writeFileSync(editor, EDITOR_SCRIPT)
  chmodSync(editor, 0o755)
  const result = runPtyProbe(t, EDITOR_PROBE, {
    DSH_HOME: home,
    VISUAL: editor,
    PROBE_EDITOR_STARTED: started,
    PROBE_EDITOR_CONTROL: control,
    ...(replaceDraft ? { PROBE_EDITOR_REPLACE: '1' } : {}),
  })
  return {
    result,
    transcript: `${result.stdout}${result.stderr}`,
    file: readFileSync(roleLogPath(home, markedPid(result.stdout)), 'utf8'),
  }
}

test('an external editor holds the scope: the retired root does not flush into the editor', { skip: Boolean(PTY_SKIP) }, (t) => {
  const { result, transcript, file } = runEditorCase(t, false)
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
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
  assert.equal(afterEditorExit.split('HUMAN-DURING-EDITOR').length - 1, 1,
    'the editor close releases the last scope reference and flushes once')
  assert.ok(!transcript.includes('EDITOR_FAILED'), 'the normal editor close succeeds')
})

test('an editor whose draft cleanup throws still releases the scope and flushes once', { skip: Boolean(PTY_SKIP) }, (t) => {
  const { result, transcript, file } = runEditorCase(t, true)
  assert.equal(result.status, 0, `the PTY probe failed:\n${result.stdout}\n${result.stderr}`)
  assert.match(file, /during-editor/u, 'the editor-held scope still persists the console record')
  assert.match(transcript, /EDITOR_FAILED (?:EISDIR|ERR_FS_EISDIR)/u,
    'the real directory-replacement cleanup failure is observed')
  const beforeExit = transcript.slice(0, transcript.indexOf('EDITOR_EXITING'))
  assert.ok(!beforeExit.includes('HUMAN-DURING-EDITOR'),
    'the pending human line is not replayed while the child is still on screen')
  const afterExit = transcript.slice(transcript.indexOf('EDITOR_EXITING'))
  assert.equal(afterExit.split('HUMAN-DURING-EDITOR').length - 1, 1,
    'the lease is released exactly once even when draft cleanup throws')
  const settledAt = afterExit.indexOf('EDITOR_SETTLED')
  assert.ok(settledAt >= 0, 'the editor call settled after the cleanup failure')
  assert.ok(afterExit.indexOf('HUMAN-DURING-EDITOR') < settledAt,
    'the safe release flush happens before the calling operation reports settlement')
})

test('a log file that cannot be opened reports the errno once and never reopens', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('runtime-diagnostics-open-failure-')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'logs'), 'not a directory')
  const source = `
const m = await import(${JSON.stringify(DIAG_MODULE_URL)})
const release = m.acquireDiagnosticScope('direct', process.env)
const diag = m.diagFromEnv(process.env, 'direct')
diag.warn('open-failure-warn')
diag.warn('after-open-failure')
release()
diag.dispose()
`
  const result = runPipedProbe(t, source, { DSH_HOME: home })
  assert.equal(result.status, 0, `the piped probe failed:\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, / WARN open-failure-warn\n/u,
    'a redirect keeps the original stderr writer when the role file cannot be opened')
  assert.match(result.stderr, / WARN after-open-failure\n/u)
  assert.equal((result.stderr.match(/diag file sink disabled/g) ?? []).length, 1,
    'the initial open failure reports sink loss exactly once')
  assert.match(result.stderr, /diag file sink disabled \([A-Z][A-Z0-9_]+\)/u,
    'the sink-loss record preserves the sanitized errno')
  assert.equal(result.stderr.includes(home), false, 'the sink-loss record never leaks the log path')
})
