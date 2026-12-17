/**
 * Client fatal diagnostics: the private, bounded, redacted artifact written by
 * a Split Client's three real fatal paths, plus its terminal-safe locator.
 *
 * Evidence level: product unit + real filesystem. Every writer case uses a
 * test-owned temporary DSH_HOME and real filesystem objects (no mocked write).
 * @module @xmoon76/dsh-pi-tui/client-fatal-diagnostics.vitest
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  clientDiagnosticLocation,
  clientFatalErrorDetails,
  clientFatalKind,
  clientModuleSpecifier,
  writeAllBytes,
  writeClientFatalDiagnostic,
} from '../../src/app/remote-process/client-fatal-diagnostics.ts'
import {
  reportStopClientFatal,
  reportSurfaceClientFatal,
  startupHandoffReportContext,
} from '../../src/app/remote-process/local-client-entry.ts'
import { LocalHostPublicationChangedError, LocalScopeError } from '../../src/app/remote-process/local-scope.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

function fixture(t: TestContext): { life: TestLifecycle; home: string; env: NodeJS.ProcessEnv } {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-client-fatal-')
  return { life, home, env: { DSH_HOME: home } }
}

test('surface fatal reports the one private file containing the real module error and stack', t => {
  const { home, env } = fixture(t)
  const error = Object.assign(
    new Error("Cannot find package '@deepseek-ai/dsh-client-store' imported from /private/profile/client-bootstrap.mjs"),
    {
      code: 'ERR_MODULE_NOT_FOUND',
      stack: "Error: Cannot find package '@deepseek-ai/dsh-client-store'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:123:45)",
    },
  )
  const line = reportSurfaceClientFatal(error, 'pi-tui', 'client-assembly', false, env)
  assert.match(line, /CLIENT_MODULE_MISSING/u)
  const locator = /Client diagnostics: \$DSH_HOME\/logs\/pi-tui-client\/(startup-[0-9a-f-]+\.log)/u.exec(line)
  assert.ok(locator?.[1])
  assert.ok(!line.includes(home), 'the terminal locator never carries the private absolute path')
  const directory = join(home, 'logs', 'pi-tui-client')
  assert.deepEqual(readdirSync(directory), [locator[1]], 'one fatal produces one artifact')
  assert.equal(statSync(directory).mode & 0o777, 0o700, 'Client directory is private 0700')
  const file = join(directory, locator[1])
  const fileStats = statSync(file)
  assert.equal(fileStats.mode & 0o777, 0o600, 'fatal file is private 0600')
  const text = readFileSync(file, 'utf8')
  assert.ok(text.startsWith('dsh-pi-tui client fatal v1\n'), text.slice(0, 80))
  assert.match(text, /phase: client-assembly/u)
  assert.match(text, /kind: CLIENT_MODULE_MISSING/u)
  assert.match(text, /error\.code: ERR_MODULE_NOT_FOUND/u)
  assert.match(text, /Cannot find package '@deepseek-ai\/dsh-client-store'/u)
  assert.match(text, /at Module\._resolveFilename/u)
})

test('DSH_PI_TUI_LOG=off and the empty value disable the file without creating the directory', t => {
  const { home } = fixture(t)
  for (const value of ['off', '']) {
    const result = writeClientFatalDiagnostic(new Error('boom'), 'client-assembly', { DSH_HOME: home, DSH_PI_TUI_LOG: value })
    assert.deepEqual(result, { kind: 'disabled' })
  }
  assert.equal(existsSync(join(home, 'logs')), false)
})

test('an existing wider Client directory is tightened to 0700 without touching the shared logs parent', t => {
  const { home, env } = fixture(t)
  const logs = join(home, 'logs')
  mkdirSync(logs, { mode: 0o755 })
  const directory = join(logs, 'pi-tui-client')
  mkdirSync(directory, { mode: 0o755 })
  chmodSync(logs, 0o755)
  chmodSync(directory, 0o755)
  const result = writeClientFatalDiagnostic(new Error('boom'), 'client-assembly', env)
  assert.equal(result.kind, 'written')
  assert.equal(statSync(directory).mode & 0o777, 0o700)
  assert.equal(statSync(logs).mode & 0o777, 0o755, 'the shared logs parent is never chmodded')
})

test('a symlinked Client directory is refused and nothing is written outside the root', t => {
  const { life, home, env } = fixture(t)
  const outside = life.tempDir('dsh-client-fatal-outside-')
  mkdirSync(join(home, 'logs'), { mode: 0o700 })
  symlinkSync(outside, join(home, 'logs', 'pi-tui-client'))
  const result = writeClientFatalDiagnostic(new Error('boom'), 'client-assembly', env)
  assert.equal(result.kind, 'unavailable')
  assert.equal(readdirSync(outside).length, 0, 'no file may be created through the link')
})

test('a directory not owned by this process user is refused', t => {
  const { home, env } = fixture(t)
  mkdirSync(join(home, 'logs'), { mode: 0o700 })
  const originalGetuid = process.getuid
  try {
    process.getuid = () => (originalGetuid === undefined ? 1 : originalGetuid() + 1)
    const result = writeClientFatalDiagnostic(new Error('boom'), 'client-assembly', env)
    assert.equal(result.kind, 'unavailable')
    assert.equal(existsSync(join(home, 'logs', 'pi-tui-client')), false)
  } finally {
    process.getuid = originalGetuid
  }
})

test('an unwritable logs parent fails closed as unavailable', t => {
  const { home, env } = fixture(t)
  const logs = join(home, 'logs')
  mkdirSync(logs, { mode: 0o500 })
  try {
    const result = writeClientFatalDiagnostic(new Error('boom'), 'client-assembly', env)
    assert.equal(result.kind, 'unavailable')
    if (result.kind === 'unavailable') assert.match(result.errno, /^E[A-Z]+$/u)
    assert.equal(existsSync(join(logs, 'pi-tui-client')), false)
  } finally {
    chmodSync(logs, 0o700)
  }
})

test('bounded causes, circular causes and hostile getters never throw or exceed 32 KiB', t => {
  const circularRoot = new Error('primary')
  const circularCause = new Error('cause-1')
  circularRoot.cause = circularCause
  circularCause.cause = circularRoot
  const circularPreview = clientFatalErrorDetails(circularRoot, 'client-assembly')
  assert.ok(circularPreview.text.includes('<circular cause>'))
  assert.ok(circularPreview.text.indexOf('primary') < circularPreview.text.indexOf('cause[1]'), 'primary is first')

  const root = new Error(`primary ${'x'.repeat(4000)}`)
  root.stack = `stack ${'y'.repeat(30_000)}😀`
  let current: Error = root
  for (let depth = 1; depth <= 5; depth += 1) {
    const cause = new Error(`cause-${String(depth)} ${'é'.repeat(2000)}`)
    current.cause = cause
    current = cause
  }
  const preview = clientFatalErrorDetails(root, 'client-assembly')
  assert.ok(Buffer.byteLength(preview.text, 'utf8') <= 32 * 1024)
  assert.equal(Buffer.from(preview.text, 'utf8').toString('utf8'), preview.text, 'UTF-8 stays valid')
  assert.ok(preview.text.includes('primary'))
  assert.ok(preview.text.includes('cause[1]'))

  const hostile = new Error('hostile')
  Object.defineProperty(hostile, 'name', { get() { throw new Error('name getter') } })
  Object.defineProperty(hostile, 'stack', { get() { throw new Error('stack getter') } })
  Object.defineProperty(hostile, 'message', { get() { throw new Error('message getter') } })
  assert.doesNotThrow(() => clientFatalErrorDetails(hostile, 'client-assembly'))
})

test('AggregateError cleanup branches are flattened into the four real cause slots', () => {
  const primary = new Error('primary')
  const first = new Error('first cleanup cause')
  const second = new Error('second cleanup cause')
  primary.cause = new AggregateError([first, second], 'cleanup aggregate')
  const preview = clientFatalErrorDetails(primary, 'client-runtime')
  assert.match(preview.text, /error\.message: primary/u)
  assert.match(preview.text, /cause\[1\]\.message: first cleanup cause/u)
  assert.match(preview.text, /cause\[2\]\.message: second cleanup cause/u)
  assert.doesNotMatch(preview.text, /cause\[1\]\.message: cleanup aggregate/u)

  const many = new AggregateError(Array.from({ length: 8 }, (_, index) => new Error(`branch-${String(index)}`)), 'many')
  const capped = clientFatalErrorDetails(many, 'client-runtime')
  assert.equal((capped.text.match(/cause\[\d+\]\.name:/gu) ?? []).length, 4)
  assert.match(capped.text, /branch-3/u)
  assert.doesNotMatch(capped.text, /branch-4/u)

  const shared = new Error('shared branch')
  const sharedPreview = clientFatalErrorDetails(new AggregateError(Array(8).fill(shared), 'shared aggregate'), 'client-runtime')
  assert.equal((sharedPreview.text.match(/cause\[\d+\]\.name:/gu) ?? []).length, 1)
  assert.match(sharedPreview.text, /<circular cause>/u)

  const aggregateWithCause = new AggregateError([new Error('aggregate branch')], 'aggregate', { cause: new Error('aggregate own cause') })
  const withOwnCause = clientFatalErrorDetails(new Error('root', { cause: aggregateWithCause }), 'client-runtime')
  assert.match(withOwnCause.text, /aggregate branch/u)
  assert.match(withOwnCause.text, /aggregate own cause/u)
})

test('a short write is retried to completion and a zero write is an IO failure', () => {
  const chunks: string[] = []
  const shortWrite = ((_fd: number, buffer: NodeJS.ArrayBufferView, offset = 0, length = buffer.byteLength) => {
    const size = Math.min(3, length)
    chunks.push(Buffer.from(buffer.buffer, buffer.byteOffset + offset, size).toString('utf8'))
    return size
  }) as unknown as typeof import('node:fs').writeSync
  writeAllBytes(1, 'abcdefgh', shortWrite)
  assert.equal(chunks.join(''), 'abcdefgh')
  const zeroWrite = (() => 0) as unknown as typeof import('node:fs').writeSync
  assert.throws(() => writeAllBytes(1, 'abc', zeroWrite), /EIO/u)
})

test('known credential carriers are redacted in the file and the locator has no private path', t => {
  const { home, env } = fixture(t)
  const error = new Error([
    'Authorization: Bearer secret-auth',
    'Cookie: session=secret-cookie',
    'Set-Cookie: session=secret-set-cookie',
    'visit https://127.0.0.1:9/connect?token=secret-connect',
    'token=secret-token password=secret-pass access_token=secret-access',
    'token="secret-quoted" password=\'secret-single\'',
    'token=\\"secret escaped space\\"',
  ].join('\n'))
  const result = writeClientFatalDiagnostic(error, 'client-assembly', env)
  assert.equal(result.kind, 'written')
  const text = readFileSync(join(home, 'logs', 'pi-tui-client', result.fileName), 'utf8')
  for (const secret of ['secret-auth', 'secret-cookie', 'secret-set-cookie', 'secret-connect', 'secret-token', 'secret-pass', 'secret-access', 'secret-quoted', 'secret-single', 'secret escaped space']) {
    assert.ok(!text.includes(secret), `secret leaked: ${secret}`)
  }
  assert.match(text, /<redacted>/u)
  const locator = clientDiagnosticLocation(result)
  assert.ok(!locator.includes(home), 'the locator never echoes the private absolute home')
  assert.match(locator, /^Client diagnostics: \$DSH_HOME\/logs\/pi-tui-client\/startup-[0-9a-f-]+\.log/u)
  assert.equal(clientDiagnosticLocation({ kind: 'disabled' }), 'Client diagnostic file disabled (DSH_PI_TUI_LOG=off)')
  assert.match(clientDiagnosticLocation({ kind: 'unavailable', errno: 'EACCES' }), /DIAGNOSTIC_WRITE_FAILURE: EACCES/u)
})

test('classifies module-missing codes strictly and describes non-standard thrown values', t => {
  const moduleError = Object.assign(new Error("Cannot find module 'left-pad'"), { code: 'MODULE_NOT_FOUND' })
  assert.equal(clientFatalKind(moduleError, 'client-assembly'), 'CLIENT_MODULE_MISSING')
  assert.equal(clientModuleSpecifier(moduleError), 'left-pad')
  assert.equal(clientModuleSpecifier(Object.assign(new Error("Cannot find module '/private/secret.js'"), { code: 'ERR_MODULE_NOT_FOUND' })), undefined)
  assert.equal(clientModuleSpecifier(Object.assign(new Error('Cannot find module "x y"'), { code: 'ERR_MODULE_NOT_FOUND' })), undefined)
  assert.equal(clientFatalKind(new Error('boom'), 'client-assembly'), 'CLIENT_STARTUP_FAILED')
  assert.equal(clientFatalKind(new Error('boom'), 'client-runtime'), 'CLIENT_RUNTIME_FAILED')

  const { home, env } = fixture(t)
  const result = writeClientFatalDiagnostic('plain thrown', 'client-assembly', env)
  assert.equal(result.kind, 'written')
  if (result.kind !== 'written') return
  const text = readFileSync(join(home, 'logs', 'pi-tui-client', result.fileName), 'utf8')
  assert.match(text, /error\.name: NonError/u)
  assert.match(text, /error\.message: plain thrown/u)

  const missingHome = writeClientFatalDiagnostic(new Error('boom'), 'client-assembly', { DSH_HOME: join(home, 'missing') })
  assert.deepEqual(missingHome, { kind: 'unavailable', errno: 'ENOENT' })
})

test('a surface fatal reports the canonical Session, actual Profile, copyable resume command and one private artifact', t => {
  const { home, env } = fixture(t)
  const sessionId = 'session-0123456789abcdef0123456789abcdef'
  const error = new LocalHostPublicationChangedError(
    'LOCAL_FILE_UNSAFE',
    'launch-missing',
    'local discovery: instance.json has no matching launch.json',
  )
  const report = reportSurfaceClientFatal(
    error,
    "team's profile",
    'client-runtime',
    false,
    env,
    error,
    {
      target: {
        kind: 'committed',
        sessionId,
        title: 'Durable title\nwith\u001b[31m control /private/secret',
      },
      automatic: {
        kind: 'failed',
        detail: 'no successor Host became available within 60s',
      },
      oldHostConfirmedStopped: true,
    },
  )
  const lines = report.split('\n')
  assert.equal(lines[0], 'split client surface: local Host connection ended (LOCAL_FILE_UNSAFE).')
  assert.ok(lines.includes("Profile: team's profile"))
  assert.ok(lines.includes(`Session: ${sessionId}`))
  assert.ok(lines.some(line => line.startsWith('Session title: Durable title')), report)
  assert.ok(lines.some(line => line.includes('Automatic recovery: unavailable — no successor Host became available within 60s.')))
  assert.ok(lines.includes('The previous Host process has stopped.'))
  assert.ok(lines.includes('Resume the session manually (this public command can start a Host):'))
  const quoted = process.platform === 'win32' ? "'team''s profile'" : "'team'\\''s profile'"
  assert.ok(lines.includes(`  dsh --profile ${quoted} --session ${sessionId}`), report)
  assert.ok(lines.includes('Use the same DSH_HOME when running these commands.'))
  assert.ok(lines.includes('Inspect the Host:'))
  assert.ok(lines.includes(`  dsh --profile ${quoted} daemon status`))
  assert.ok(lines.includes(`  dsh --profile ${quoted} daemon logs`))
  assert.ok(!lines.some(line => line.includes('daemon restart')), 'no unsolicited Host restart guidance')
  assert.ok(!report.includes('DSH_PI_TUI_BACKEND') && !report.includes('direct'), 'retired Direct guidance is absent')
  assert.ok(!report.includes(home), 'the terminal block never carries the private absolute home')
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/u.test(report), 'terminal controls are stripped')
  const locator = /\$DSH_HOME\/logs\/pi-tui-client\/(startup-[0-9a-f-]+\.log)/u.exec(report)
  assert.ok(locator?.[1])
  const directory = join(home, 'logs', 'pi-tui-client')
  assert.deepEqual(readdirSync(directory), [locator[1]], 'one fatal produces exactly one artifact')
  assert.equal(statSync(join(directory, locator[1])).mode & 0o777, 0o600)
})

test('unknown, sessionless and strict replacement targets produce distinct recovery instructions', t => {
  const { env } = fixture(t)
  const unknown = reportSurfaceClientFatal(
    new Error('boom'),
    'pi-tui',
    'client-assembly',
    false,
    env,
    undefined,
    { target: { kind: 'unknown' }, hostDiagnostics: false, hostRestartHint: false },
  )
  assert.match(unknown, /^Session: unknown$/mu)
  assert.ok(unknown.includes('choose a Session from its session picker (/sessions)'))
  assert.ok(unknown.includes('  dsh --profile pi-tui\n'))
  assert.doesNotMatch(unknown, /--session/u)
  assert.doesNotMatch(unknown, /Recovery target:/u)

  const none = reportSurfaceClientFatal(
    new Error('boom'),
    'pi-tui',
    'client-assembly',
    false,
    env,
    undefined,
    { target: { kind: 'sessionless' }, hostDiagnostics: false, hostRestartHint: false },
  )
  assert.match(none, /^Session: none$/mu)
  assert.ok(none.includes('Start a sessionless Client:'))
  assert.ok(none.includes('  dsh --profile pi-tui\n'))
  assert.doesNotMatch(none, /--session|Resume the session/u)

  const sessionId = 'session-abcdef0123456789abcdef0123456789'
  const strict = reportSurfaceClientFatal(
    new Error('local client entry: the handoff Session could not be restored'),
    'pi-tui',
    'client-assembly',
    true,
    env,
    undefined,
    { target: { kind: 'committed', sessionId }, strictTarget: true, hostRestartHint: false },
  )
  assert.match(strict, new RegExp(`^Recovery target: ${sessionId}$`, 'mu'))
  assert.doesNotMatch(strict, new RegExp(`^Session: ${sessionId}$`, 'mu'))
  assert.ok(strict.includes(`  dsh --profile pi-tui --session ${sessionId}`))
  assert.doesNotMatch(strict, /Session restored|handoff-restored/u)
  assert.ok(strict.includes('did not finish restoring this Session'))
})

test('a restored handoff process reports its current Session as an ordinary runtime fatal', t => {
  const { env } = fixture(t)
  const strictSessionId = 'session-1234567890abcdef1234567890abcdef'
  const currentSessionId = 'session-abcdef0123456789abcdef0123456789'
  const before = startupHandoffReportContext({
    pending: true,
    strictSessionId,
    handoffMode: 'host-replacement',
    capturedTarget: { kind: 'committed', sessionId: currentSessionId },
  })
  assert.equal(before.isHandoff, true)
  const preRestore = reportSurfaceClientFatal(
    new LocalScopeError('LOCAL_FILE_UNSAFE', 'publication changed before restore'),
    'pi-tui',
    'client-assembly',
    before.isHandoff,
    env,
    undefined,
    before.recovery,
  )
  assert.match(preRestore, new RegExp(`^Recovery target: ${strictSessionId}$`, 'mu'))
  assert.match(preRestore, /^Client handoff failed:/mu)
  assert.ok(preRestore.includes('did not finish restoring this Session'))

  const after = startupHandoffReportContext({
    pending: false,
    strictSessionId,
    handoffMode: 'host-replacement',
    capturedTarget: { kind: 'committed', sessionId: currentSessionId, title: 'Current Session' },
    automatic: { kind: 'blocked', refusal: 'draft-text' },
    hostDiagnostics: true,
    hostRestartHint: false,
  })
  assert.equal(after.isHandoff, false)
  const runtimeFatal = reportStopClientFatal(
    new LocalScopeError('LOCAL_FILE_UNSAFE', 'publication changed after restore'),
    'pi-tui',
    'client-runtime',
    after.isHandoff,
    env,
    [],
    after.recovery,
  )
  assert.match(runtimeFatal, /^split client surface: local Host connection ended \(LOCAL_FILE_UNSAFE\)\.$/mu)
  assert.match(runtimeFatal, new RegExp(`^Session: ${currentSessionId}$`, 'mu'))
  assert.match(runtimeFatal, /^Session title: Current Session$/mu)
  assert.doesNotMatch(runtimeFatal, /Recovery target:/u)
  assert.doesNotMatch(runtimeFatal, /did not finish restoring this Session/u)
  assert.doesNotMatch(runtimeFatal,
    /Client handoff failed:|Host was not stopped or replaced|replacement Client did not start/u)
  assert.ok(runtimeFatal.includes('Automatic recovery: unavailable — unsent draft text is present.'))
  assert.ok(runtimeFatal.includes('Local unsent content is not restored by exiting.'))
  assert.ok(runtimeFatal.includes(`  dsh --profile pi-tui --session ${currentSessionId}`))
})

test('dangerous Profile control characters omit all shell commands while retaining safe manual guidance', t => {
  const { env } = fixture(t)
  const sessionId = 'session-0123456789abcdef0123456789abcdef'
  const report = reportSurfaceClientFatal(
    new Error('boom'),
    'bad\nprofile\u001b[31m',
    'client-assembly',
    false,
    env,
    undefined,
    { target: { kind: 'committed', sessionId }, hostDiagnostics: true, hostRestartHint: false },
  )
  assert.ok(!report.includes('dsh --profile'), 'no executable command may be generated from a dangerous Profile name')
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(report))
  assert.ok(report.includes(`Session: ${sessionId}`))
  assert.ok(report.includes('Profile name cannot be shown safely as a shell command'))
  assert.ok(report.includes('Client diagnostics: $DSH_HOME/logs/pi-tui-client/'))
  assert.ok(report.includes('same DSH_HOME'))
})

test('the Windows formatter branch uses Windows single-quote escaping', t => {
  const { env } = fixture(t)
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    const report = reportSurfaceClientFatal(
      new Error('boom'),
      "team's profile",
      'client-assembly',
      false,
      env,
      undefined,
      { target: { kind: 'sessionless' }, hostDiagnostics: false, hostRestartHint: false },
    )
    assert.ok(report.includes("  dsh --profile 'team''s profile'\n"), report)
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, 'platform', descriptor)
  }
})

test('Host and Client responsibilities keep diagnostics and restart advice distinct', t => {
  const { env } = fixture(t)
  const sessionId = 'session-0123456789abcdef0123456789abcdef'
  const blocked = reportSurfaceClientFatal(
    new LocalHostPublicationChangedError('HOST_IDENTITY_MISMATCH', 'instance-replaced', 'local transport: identity changed'),
    'pi-tui',
    'client-runtime',
    false,
    env,
    undefined,
    {
      target: { kind: 'committed', sessionId },
      automatic: { kind: 'blocked', refusal: 'draft-text' },
    },
  )
  assert.match(blocked, /Automatic recovery: unavailable — unsent draft text is present\./u)
  assert.ok(blocked.includes('Local unsent content is not restored by exiting.'))
  assert.ok(blocked.includes('Inspect the Host:'))
  assert.ok(blocked.includes('  dsh --profile pi-tui daemon status'))
  assert.ok(!blocked.includes('daemon restart'), 'a runtime safety refusal does not suggest restarting the Host')
  assert.ok(blocked.includes(`  dsh --profile pi-tui --session ${sessionId}`))

  const moduleIssue = reportSurfaceClientFatal(
    Object.assign(new Error("Cannot find package '@deepseek-ai/dsh-client-store'"), { code: 'ERR_MODULE_NOT_FOUND' }),
    'pi-tui',
    'client-assembly',
    false,
    env,
    undefined,
    { target: { kind: 'committed', sessionId }, automatic: { kind: 'blocked', refusal: 'attachments' } },
  )
  assert.match(moduleIssue, /CLIENT_MODULE_MISSING/u)
  assert.doesNotMatch(moduleIssue, /daemon (?:status|logs|restart)/u)
  assert.ok(moduleIssue.includes('Client diagnostics:'))
  assert.ok(moduleIssue.includes(`  dsh --profile pi-tui --session ${sessionId}`))

  const incompatible = reportSurfaceClientFatal(
    new LocalScopeError('HOST_PROTOCOL_INCOMPATIBLE', 'different protocol'),
    'pi-tui',
    'client-assembly',
    false,
    env,
  )
  assert.ok(incompatible.includes('Inspect the Host:'))
  assert.ok(incompatible.includes('  dsh --profile pi-tui daemon restart'))
  assert.ok(incompatible.includes('Recovery is not guaranteed; in-memory work is not restored.'))
})

test('old Host liveness wording never claims a still-running Host stopped', t => {
  const { env } = fixture(t)
  const error = new LocalHostPublicationChangedError('LOCAL_FILE_UNSAFE', 'launch-missing', 'missing launch')
  const report = reportSurfaceClientFatal(
    error,
    'pi-tui',
    'client-runtime',
    false,
    env,
    error,
    {
      target: { kind: 'sessionless' },
      automatic: {
        kind: 'failed',
        detail: 'the previous Host was still running; Host replacement was not confirmed within 60s',
      },
      oldHostConfirmedStopped: false,
    },
  )
  assert.ok(report.includes('the previous Host was still running; Host replacement was not confirmed within 60s'))
  assert.ok(report.includes('Start a sessionless Client:'))
  assert.doesNotMatch(report, /previous Host stopped|Host process has stopped/u)
})
