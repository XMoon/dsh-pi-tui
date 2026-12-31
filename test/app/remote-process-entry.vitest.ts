/**
 * M4-A0 process-entry contracts at the composition level.
 *
 * These tests prove the parts that do not need a real OS process: the Host-only
 * overlay disables exactly the surface rows, the shared Host prerequisite gate
 * fails closed and names the missing service, and the Client-only subtree mounts
 * and disposes on a plain Client Context while reporting `not-connected`.
 * The real two-PID / tarball qualification lives in the evidence package's
 * process harness (A0-T01…T05).
 *
 * @module @xmoon76/dsh-pi-tui/remote-process-entry.vitest
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { Context, symbols } from '@deepseek-ai/cordis'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { hostShellPathLiteralDialectOf, startLocalClient, type LocalClientStatus } from '../../src/app/remote-process/client-bootstrap.ts'
import { attachEntryControl, createControlDispatcher } from '../../src/app/remote-process/entry-control.ts'
import {
  applyAcceptedReloadProgramResume,
  createClientReexecAcceptedHandler,
  surfaceStartupFacts,
  assertHandoffRestored,
  assertHandoffSignalExclusivity,
  clientFatalPrimaryWithCleanup,
  ClientReexecRefusal,
  createClientReexecChildEnvironment,
  createClientReexecRequestHandler,
  expectedHostInstanceFromEnvironment,
  finishClientEntryShutdown,
  handoffStartupFailureLine,
  inspectClientReexecTarget,
  prepareClientReexec,
  reportStopClientFatal,
  resolveProfileInstalledClientTarget,
  routeReexecTermination,
  stopLocalClient,
  surfaceStartupFailureLine,
  targetSupportsProgramResume,
  type ClientShutdownFatalReport,
  type ClientReexecIntent,
  type ReexecChildHandle,
} from '../../src/app/remote-process/local-client-entry.ts'
import {
  LOCAL_PROTOCOL,
  LocalHostPublicationChangedError,
  LocalHostReplacementObservationError,
  LocalScopeError,
} from '../../src/app/remote-process/local-scope.ts'
import type { LocalInstanceRecord } from '../../src/app/remote-process/local-discovery.ts'
import { clientFatalErrorDetails } from '../../src/app/remote-process/client-fatal-diagnostics.ts'
import { collectHostEntryStatus } from '../../src/app/remote-process/host-bootstrap.ts'
import { drainHmrTransactions, finishHostFailureCleanup, HOST_ONLY_PATCH, provisionComputerUseProfile, routeNativeStopWaiter } from '../../src/app/remote-process/local-host-entry.ts'
import {
  assertRemoteHostPrerequisites,
  REMOTE_HOST_PREREQUISITE_SERVICES,
} from '../../src/app/remote/host-prerequisites.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  decodeProgramResumeHandoff,
  PROGRAM_RESUME_HANDOFF_ENV,
  PROGRAM_RESUME_HANDOFF_V2_ENV,
  PROGRAM_RESUME_TOKEN_ENV,
} from '../../src/client/program-resume/handoff.ts'

test('a failed native stop waiter enters the same stop owner and still rejects', async () => {
  let requests = 0
  let failures = 0
  await assert.rejects(
    routeNativeStopWaiter(Promise.reject(new Error('native wait failed')), () => { requests += 1 }, error => {
      failures += 1
      assert.match(error.message, /native wait failed/u)
    }),
    /native wait failed/u,
  )
  assert.equal(requests, 1, 'the failed waiter requests the existing stop owner exactly once')
  assert.equal(failures, 1, 'the failure remains observable to the detached-task owner')
})

test('a successful native stop waiter requests stop once and does not report failure', async () => {
  let requests = 0
  let failures = 0
  await routeNativeStopWaiter(Promise.resolve(), () => { requests += 1 }, () => { failures += 1 })
  assert.equal(requests, 1)
  assert.equal(failures, 0)
})

test('the Host-only overlay disables no retired Direct rows and leaves tui-startup untouched', () => {
  // Retired Direct rows are removed from cordis.patch.yml, so the Host-only
  // overlay no longer carries top-level `disabled: true` overrides for them.
  const disabled = [...HOST_ONLY_PATCH.matchAll(/^- id: (\S+)\n  disabled: true$/gmu)].map(match => match[1])
  assert.deepEqual(disabled, [])
  assert.doesNotMatch(HOST_ONLY_PATCH, /id: tui-startup/u,
    'the overlay must not disable or redefine the tui-startup row itself')
  for (const retired of [
    'tui-app',
    'pi-tui-extension-host',
    'pi-tui-builtins',
    'pi-tui-direct-connection',
    'pi-tui-direct-file-upload',
    'pi-tui-direct-session-controller',
  ]) {
    assert.doesNotMatch(HOST_ONLY_PATCH, new RegExp(`id: ${retired}\\b`, 'u'),
      `retired Direct row ${retired} must not appear in HOST_ONLY_PATCH`)
  }
})

test('the shared Host prerequisite gate names the first missing service', () => {
  const ctx = new Context()
  assert.throws(
    () => assertRemoteHostPrerequisites(ctx),
    /missing the required "credentials" service/u,
  )
  for (const service of REMOTE_HOST_PREREQUISITE_SERVICES) ctx.provide(service, {} as never)
  assert.doesNotThrow(() => assertRemoteHostPrerequisites(ctx))
})

test('the Host audit fails closed when the Connection owner row is not active', async () => {
  const context = new Context()
  for (const service of REMOTE_HOST_PREREQUISITE_SERVICES) context.provide(service, {} as never)
  context.provide('connection', {} as never)
  context.provide('webServer', {
    host: '127.0.0.1',
    port: 41000,
    getOrigin: () => 'http://127.0.0.1:41000',
  } as never)
  const active = (id: string, name: string) => ({ options: { id, name }, fiber: { state: 2 } })
  const entries = [
    active('agent', '@deepseek-ai/dsh-agent'),
    active('session', '@deepseek-ai/dsh-session'),
    active('job-controller', '@deepseek-ai/dsh-api-job-controller'),
    active('typert-gateway', '@deepseek-ai/dsh-api-gateway'),
    active('split-host-api-remotes', '@deepseek-ai/dsh-api-remotes'),
    active('webserver', '@deepseek-ai/dsh-host-webserver'),
  ]
  context.provide('loader', { entries: () => entries, await: async () => {} } as never)
  const ownerPlugin = { name: 'pi-tui-host-runtime-owner', apply() {} }
  const ownerFiber = await context[symbols.root].plugin(ownerPlugin)
  try {
    assert.throws(
      () => collectHostEntryStatus(context, { profile: 'pi-tui' }, { fiber: ownerFiber, plugin: ownerPlugin }),
      /connection owner row, found 0/u,
    )
  } finally {
    await context.fiber.dispose()
  }
})

test('the Client-only subtree mounts on a plain Client Context and reports not-connected', async () => {
  const context = new Context()
  const handle = await startLocalClient(context, { sessionId: 'synthetic-session' })
  try {
    assert.equal(handle.status.processRole, 'client')
    assert.equal(handle.status.transport, 'not-connected')
    assert.equal(handle.status.sessionOpen, false)
    assert.equal(handle.status.fiberOwner, 'client-root')
    assert.deepEqual(handle.status.startupFacts, { sessionId: 'synthetic-session' })
    assert.notEqual(context.get(PI_TUI_EXTENSIONS_SERVICE), undefined)
  } finally {
    await handle.dispose()
  }
  assert.equal(context.get(PI_TUI_EXTENSIONS_SERVICE), undefined, 'the Client root disposal releases the extension host')
})

test('a Client-local mount failure unwinds the startup-facts fiber it already owned', async () => {
  const context = new Context()
  // Pre-occupy the extension service so the real extension-host fiber fails
  // during construction, AFTER the startup-facts fiber mounted. The unwind
  // must leave no Client-local service behind.
  context.provide(PI_TUI_EXTENSIONS_SERVICE, {} as never)
  await assert.rejects(startLocalClient(context, {}))
  assert.equal(context.get('tuiStartup'), undefined, 'the startup-facts fiber must be unwound')
})

test('a rejected control handler is reported and does not strand later commands', async () => {
  const records: Array<Record<string, unknown>> = []
  const seen: string[] = []
  const dispatcher = createControlDispatcher(async request => {
    seen.push(request.op)
    if (request.op === 'boom') throw new Error('control handler exploded')
    return false
  }, { emit: record => { records.push(record) } })
  await dispatcher.dispatch('{"op":"status"}')
  await dispatcher.dispatch('{"op":"boom","requestId":"req-boom-1"}')
  await dispatcher.dispatch('{"op":"boom"}')
  await dispatcher.dispatch('{"op":"status"}')
  assert.deepEqual(seen, ['status', 'boom', 'boom', 'status'], 'the queue continues after a rejected handler')
  const failures = records.filter(record => record.m4a0 === 'control-failure')
  assert.equal(failures.length, 2)
  assert.equal(failures[0]?.requestId, 'req-boom-1')
  assert.equal('requestId' in (failures[1] ?? {}), false)
})

/** A control stream that only records what the attachment does to it. */
function fakeControlStdin() {
  const listeners = new Set<(chunk: string) => void>()
  const foreign: string[] = []
  return {
    encoding: '',
    paused: false,
    listeners,
    foreign,
    /** One listener this attachment does NOT own: release must leave it. */
    addForeignListener(): void { listeners.add(chunk => { foreign.push(chunk) }) },
    setEncoding(encoding: string): void { this.encoding = encoding },
    resume(): void { this.paused = false },
    pause(): void { this.paused = true },
    on(_event: 'data', listener: (chunk: string) => void): void { listeners.add(listener) },
    off(_event: 'data', listener: (chunk: string) => void): void { listeners.delete(listener) },
    emit(chunk: string): void { for (const listener of [...listeners]) listener(chunk) },
  }
}

test('releasing the entry control channel pauses stdin, drops only its own listener and is idempotent', () => {
  const stdin = fakeControlStdin()
  stdin.addForeignListener()
  const channel = attachEntryControl(() => false, stdin)
  assert.equal(stdin.encoding, 'utf8')
  assert.equal(stdin.paused, false, 'the live channel must keep reading')
  assert.equal(stdin.listeners.size, 2, 'the attachment adds exactly one listener')
  channel.release()
  assert.equal(stdin.paused, true, 'a released channel must not keep the event loop alive')
  assert.equal(stdin.listeners.size, 1, 'release drops the attachment listener only')
  channel.release()
  assert.equal(stdin.listeners.size, 1, 'release is idempotent')
  const seen = [...stdin.listeners][0]
  assert.notEqual(seen, undefined)
})

test('the attached control channel still serves status and shutdown before it is released', async () => {
  const stdin = fakeControlStdin()
  stdin.addForeignListener()
  const seen: string[] = []
  const channel = attachEntryControl(request => {
    seen.push(request.op)
    return request.op === 'shutdown'
  }, stdin)
  stdin.emit('{"op":"status"}\n')
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.deepEqual(seen, ['status'], 'the live channel must answer status')
  stdin.emit('{"op":"shutdown"}\n')
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.deepEqual(seen, ['status', 'shutdown'], 'the live channel must admit shutdown')
  // The control `shutdown` op releases the channel itself; the shutdown owner
  // then only has to call the SAME idempotent release.
  assert.equal(stdin.paused, true)
  assert.equal(stdin.listeners.size, 1)
  channel.release()
  assert.equal(stdin.listeners.size, 1)
  stdin.emit('foreign')
  assert.equal(stdin.foreign.at(-1), 'foreign')
  assert.deepEqual(seen, ['status', 'shutdown'])
})

test('a post-boot failure drains the HMR transaction queue before the Host disposes', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const seen: string[] = []
  const context = {
    get: (name: string) => name === 'hmr'
      ? {
        runExclusive: async (operation: () => Promise<unknown>) => {
          seen.push('queued')
          await gate
          await operation()
          seen.push('ran')
        },
      }
      : undefined,
  }
  let drained = false
  const drain = drainHmrTransactions(context).then(() => { drained = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['queued'], 'the drain must join the PUBLIC HMR queue')
  assert.equal(drained, false, 'the drain must wait for the in-flight HMR transaction')
  release()
  await drain
  assert.deepEqual(seen, ['queued', 'ran'], 'the drain resolves only after the in-flight transaction settled')
})

test('a stuck HMR transaction queue rejects the drain instead of hanging the failure cleanup', async () => {
  const context = { get: () => ({ runExclusive: () => new Promise<unknown>(() => {}) }) }
  await assert.rejects(drainHmrTransactions(context, 10), /did not drain before failure cleanup/u)
})

test('a Host without the HMR service has nothing to drain', async () => {
  await drainHmrTransactions({})
  await drainHmrTransactions({ get: () => undefined })
  await drainHmrTransactions({ get: () => ({}) })
})

test('a rejecting Host shutdown reports cleanup-failure and never claims completed', async () => {
  const records: Array<Record<string, unknown>> = []
  const completed = await finishHostFailureCleanup(
    { shutdown: async () => { throw new Error('host dispose exploded') } },
    record => { records.push(record) },
  )
  assert.equal(completed, false)
  assert.equal(records.filter(record => record.m4a0 === 'cleanup-failure').length, 1)
  assert.equal(records.filter(record => record.m4a0 === 'cleanup').length, 0)
})

test('a prior cleanup failure suppresses a Host cleanup completed claim', async () => {
  const records: Array<Record<string, unknown>> = []
  const completed = await finishHostFailureCleanup(
    { shutdown: async () => {} },
    record => { records.push(record) },
    { priorCleanupFailure: 'settle failed' },
  )
  assert.equal(completed, false)
  assert.equal(records.filter(record => record.m4a0 === 'cleanup').length, 0)
  assert.equal(records.filter(record => record.m4a0 === 'cleanup-failure').length, 1)
  assert.equal(records[0]?.step, 'prior-cleanup')
})

test('a rejecting Client dispose becomes a nonzero shutdown with a cleanup-failure', async () => {
  const records: Array<Record<string, unknown>> = []
  const exitCode = await stopLocalClient(
    { dispose: async () => { throw new Error('client dispose exploded') } },
    0,
    record => { records.push(record) },
  )
  assert.equal(exitCode, 1)
  assert.equal(records.filter(record => record.m4a0 === 'cleanup-failure').length, 1)
})

test('a successful Client dispose keeps the requested code and reports no failure', async () => {
  const records: Array<Record<string, unknown>> = []
  const exitCode = await stopLocalClient({ dispose: async () => {} }, 0, record => { records.push(record) })
  assert.equal(exitCode, 0)
  assert.deepEqual(records, [])
})

test('the stop coordinator preserves cleanup causes without mutating a frozen primary', () => {
  const frozen = Object.freeze(new Error('frozen primary'))
  const merged = clientFatalPrimaryWithCleanup(frozen, [new Error('frozen cleanup')])
  assert.doesNotThrow(() => clientFatalPrimaryWithCleanup(frozen, [new Error('frozen cleanup')]))
  const frozenPreview = clientFatalErrorDetails(merged, 'client-runtime')
  assert.match(frozenPreview.text, /frozen primary/u)
  assert.match(frozenPreview.text, /frozen cleanup/u)
})

test('the stop-coordinator report writes one file with the primary and every nested cleanup cause', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('stop-fatal-report-')
  const failure = new Error('primary stop failure')
  failure.cause = new Error('pre-existing cause')
  const line = reportStopClientFatal(failure, 'pi-tui', 'client-runtime', false, { DSH_HOME: home }, [
    new Error('cleanup one'),
    new Error('cleanup two'),
  ])
  assert.match(line, /CLIENT_RUNTIME_FAILED/u)
  assert.equal((line.match(/Client diagnostics:/gu) ?? []).length, 1)
  const directory = join(home, 'logs', 'pi-tui-client')
  const files = readdirSync(directory)
  assert.equal(files.length, 1)
  const text = readFileSync(join(directory, files[0]), 'utf8')
  for (const expected of ['primary stop failure', 'pre-existing cause', 'cleanup one', 'cleanup two']) {
    assert.ok(text.includes(expected), `missing ${expected}: ${text}`)
  }
})

test('the real Client handle turns a rejecting root disposer into cleanup-failure + code 1', async () => {
  const context = new Context()
  const handle = await startLocalClient(context, {})
  const root = context.fiber as unknown as { dispose: () => Promise<void> }
  root.dispose = async () => { throw new Error('root dispose exploded') }
  const records: Array<Record<string, unknown>> = []
  const exitCode = await stopLocalClient(handle, 0, record => { records.push(record) })
  assert.equal(exitCode, 1)
  assert.equal(records.filter(record => record.m4a0 === 'cleanup-failure').length, 1)
})

test('the Host-only overlay adds exactly the two B1 owner rows and no second gateway/webserver', () => {
  const rows = [...HOST_ONLY_PATCH.matchAll(
    /^    - id: (split-host-connection|split-host-api-remotes)\n      name: '([^']+)'\n      inject: \[([^\]]+)\]\n(?:      config:\n        trustedHosts: \[\]\n)?/gmu,
  )].map(match => ({ id: match[1], name: match[2], inject: match[3].split(',').map(value => value.trim()) }))
  assert.deepEqual(rows, [
    {
      id: 'split-host-connection',
      name: '@deepseek-ai/dsh-client-connection',
      inject: ['credentials', 'webServer'],
    },
    {
      id: 'split-host-api-remotes',
      name: '@deepseek-ai/dsh-api-remotes',
      inject: ['typertGateway', 'connection'],
    },
  ])
  // Only inserted rows mount a row. `webserver` and `workspace-files` are
  // retuned by top-level in-place overrides (no `name`), which must never be
  // turned into a second Loader row for the same service.
  assert.doesNotMatch(HOST_ONLY_PATCH, /^    - id: (?:typert-gateway|webserver|agent|session|job-controller)$/mu)
  assert.match(HOST_ONLY_PATCH, /^- insert:$/mu)
  // The inserted-row block of ONE row ends at the next `- id:` line, so the
  // `disabled` fact is read from that row itself instead of the whole overlay
  // (the Web insert legitimately carries 68 `disabled: true` rows later).
  const insertedRowBlock = (id: string): string => {
    const match = new RegExp(`^    - id: ${id}\\n(?:      [^\\n]*\\n)*`, 'mu').exec(HOST_ONLY_PATCH)
    assert.ok(match !== null, `the overlay must insert a "${id}" row`)
    return match[0]
  }
  assert.doesNotMatch(insertedRowBlock('split-host-connection'), /disabled/u)
  assert.doesNotMatch(insertedRowBlock('split-host-api-remotes'), /disabled/u)
})

test('the Host identity route rides the official owner-only Fetch registry', () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'remote-process', 'local-host-entry.ts'),
    'utf8',
  )
  assert.match(source, /connection\.fetch\.register\(\{/u)
  assert.match(source, /path: '\/api\/pi-tui\.local-host'/u)
  assert.match(source, /methods: \['GET'\]/u)
  assert.match(source, /requestBody: 'buffered'/u)
  assert.doesNotMatch(source, /webServer\.register\(/u)
  assert.doesNotMatch(source, /registerUpgrade\(/u)
  assert.doesNotMatch(source, /webServer\.register\(route/u)
})

test('the Client status is projected from the official state/generation at call time', async () => {
  const context = new Context()
  let phase: 'connecting' | 'connected' | 'disconnected' = 'connecting'
  let generation: { id: number; host: { home: string } } | undefined
  const events: string[] = []
  const transport = {
    connection: {
      state: { getSnapshot: () => phase },
      generation: { getSnapshot: () => generation },
    },
    status: () => ({
      transport: phase,
      ...(generation === undefined ? {} : { generationId: generation.id, hostHome: generation.host.home }),
    }),
    dropWebSocketsForQualification: () => {},
    async dispose() {
      assert.equal(context.get(PI_TUI_EXTENSIONS_SERVICE), undefined, 'the Client UI must dispose before the transport')
      events.push('transport')
    },
  }
  const host = {
    schema: 1 as const,
    scopeId: 'a'.repeat(64),
    profileRealpath: '/private/profile',
    instanceId: '00000000-0000-4000-8000-000000000000',
    hostPid: 42,
    hostStarttime: '99',
    origin: 'http://127.0.0.1:41000',
    protocol: LOCAL_PROTOCOL as typeof LOCAL_PROTOCOL,
    bundleVersion: '0.5.4',
    dshVersion: '0.2.1-rc.4',
    buildId: 'b'.repeat(64),
  }
  const handle = await startLocalClient(context, {}, 'start', {
    transport: transport as never,
    host: { kind: 'local', record: host },
  })
  try {
    assert.equal(handle.status.transport, 'connecting')
    assert.equal(handle.status.generationId, undefined)
    generation = { id: 1, host: { home: '/home/host' } }
    phase = 'connected'
    assert.equal(handle.status.transport, 'connected')
    assert.equal(handle.status.generationId, 1)
    assert.equal(handle.status.hostHome, '/home/host')
    assert.equal(handle.status.host?.instanceId, host.instanceId)
    assert.equal(Object.hasOwn(handle.status.host ?? {}, 'profileRealpath'), false)
    generation = undefined
    phase = 'connecting'
    assert.equal(handle.status.transport, 'connecting')
    assert.equal(handle.status.generationId, undefined)
    phase = 'disconnected'
    assert.equal(handle.status.transport, 'disconnected')
    const root = context.fiber as unknown as { dispose: () => Promise<void> }
    const originalRootDispose = root.dispose
    root.dispose = async () => { events.push('root') }
    await handle.dispose()
    root.dispose = originalRootDispose
    assert.deepEqual(events, ['transport', 'root'])
  } finally {
    await handle.dispose()
    await context.fiber.dispose().catch(() => undefined)
  }
})

test('a disposing transport failure is primary and the Client root failure rides its cause', async () => {
  const context = new Context()
  const transport = {
    connection: {
      state: { getSnapshot: () => 'connected' as const },
      generation: { getSnapshot: () => ({ id: 1, host: { home: '/home/host' } }) },
    },
    status: () => ({ transport: 'connected' as const, generationId: 1 }),
    dropWebSocketsForQualification: () => {},
    async dispose() { throw new Error('transport dispose exploded') },
  }
  const host = {
    schema: 1 as const,
    scopeId: 'a'.repeat(64),
    profileRealpath: '/private/profile',
    instanceId: '00000000-0000-4000-8000-000000000000',
    hostPid: 42,
    hostStarttime: '99',
    origin: 'http://127.0.0.1:41000',
    protocol: LOCAL_PROTOCOL as typeof LOCAL_PROTOCOL,
    bundleVersion: '0.5.4',
    dshVersion: '0.2.1-rc.4',
    buildId: 'b'.repeat(64),
  }
  const handle = await startLocalClient(context, {}, 'start', { transport: transport as never, host: { kind: 'local', record: host } })
  const root = context.fiber as unknown as { dispose: () => Promise<void> }
  const originalRootDispose = root.dispose
  root.dispose = async () => { throw new Error('root dispose exploded') }
  try {
    await assert.rejects(handle.dispose(), (error: unknown) => {
      const failure = error as Error & { cause?: unknown }
      assert.equal(failure.message, 'transport dispose exploded')
      assert.match(String(failure.cause instanceof Error ? failure.cause.message : failure.cause), /root dispose exploded/u)
      return true
    })
  } finally {
    root.dispose = originalRootDispose
    await context.fiber.dispose().catch(() => undefined)
  }
})

test('the B1 Client transport mounts exactly the three Node client halves and no private bridge', () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'remote-process', 'local-transport.ts'),
    'utf8',
  )
  for (const specifier of [
    '@deepseek-ai/dsh-typert-registry/client',
    '@deepseek-ai/dsh-client-connection/client',
    '@deepseek-ai/dsh-api-gateway/client',
  ]) {
    assert.match(source, new RegExp(`'${specifier.replaceAll('/', '\\/')}'`, 'u'))
  }
  assert.doesNotMatch(source, /ownsHost\s*:/u)
  assert.doesNotMatch(source, /createExperimentalRemoteRuntime/u)
  assert.doesNotMatch(source, /app\/remote\/runtime\.ts/u)
  assert.doesNotMatch(source, /host-runtime\.ts/u)
  assert.doesNotMatch(source, /application-runtime\.ts/u)
  assert.doesNotMatch(source, /window\.__ModuleLoader__|globalThis\.window/u)
  assert.doesNotMatch(source, /\brpc\s*:/u)
  assert.doesNotMatch(source, /openStream\s*:/u)
  assert.match(source, /interactions: 'answer'/u)
  assert.match(source, /streamBaseUrl: origin/u)
})

test('a surface startup protocol refusal keeps the stable code and does not leak Host identity material', () => {
  const line = surfaceStartupFailureLine(
    new LocalScopeError('HOST_PROTOCOL_INCOMPATIBLE', 'local discovery: the live Host uses a different local protocol or DSH runtime'),
    'pi-tui',
  )
  assert.match(line, /^HOST_PROTOCOL_INCOMPATIBLE: /u)
  assert.match(line, /different local protocol or DSH runtime/u)
  assert.match(line, /has not been stopped or replaced/u)
  assert.doesNotMatch(line, /operating-system shutdown signal/u)
  // The refusal must not turn an unauthenticated registry candidate into a
  // displayed PID/kill target or leak the private launch material.
  assert.doesNotMatch(line, /\bpid\b|connectUrl|token|cookie|\/home\/|\/users\//iu)
  // Other typed scope failures are reported by CODE with a fixed recovery line;
  // the raw message (which can carry an endpoint / detail) is never echoed.
  for (const code of ['HOST_UNRESPONSIVE', 'HOST_BUILD_INCOMPATIBLE'] as const) {
    const other = surfaceStartupFailureLine(new LocalScopeError(code, 'local discovery: identity route answered HTTP 503 at http://10.0.0.1/x'), 'pi-tui')
    assert.match(other, new RegExp(`cannot establish the local Host \\(${code}\\)`, 'u'))
    assert.doesNotMatch(other, /503|10\.0\.0\.1|identity route/iu)
  }
})

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const REEXEC_HOST_INSTANCE = '00000000-0000-4000-8000-000000000000'

const CONNECTED_STATUS: LocalClientStatus = {
  processRole: 'client',
  pid: 4242,
  phase: 'client-local-ready',
  transport: 'connected',
  sessionOpen: true,
  openSessionId: 'session-s',
  surfaceMounted: true,
  fiberOwner: 'client-root',
  extensionService: { present: true },
  startupFacts: {},
  host: {
    schema: 1,
    scopeId: 'a'.repeat(64),
    instanceId: REEXEC_HOST_INSTANCE,
    hostPid: 77,
    hostStarttime: '123',
    origin: 'http://127.0.0.1:40000',
    protocol: LOCAL_PROTOCOL as typeof LOCAL_PROTOCOL,
    bundleVersion: '0.5.4',
    dshVersion: '0.2.1-rc.4',
    buildId: 'b'.repeat(64),
  },
}

/** Write one minimal real replacement-package fixture. */
function writePackage(root: string, options: {
  version?: string
  dshVersion?: string
  enginesDsh?: unknown
  peerDshRange?: unknown
  peerDependencies?: Record<string, unknown>
  name?: string
  programResumeHandoff?: boolean
  managedOverlayHandoff?: boolean
  hostReplacementHandoff?: boolean
} = {}): void {
  const capabilities = {
    ...(options.programResumeHandoff === true ? { osc7577ClientHandoff: 1 } : {}),
    ...(options.managedOverlayHandoff === true ? { osc7577ManagedOverlayHandoff: 1 } : {}),
    ...(options.hostReplacementHandoff === true ? { hostReplacementClientHandoff: 1 } : {}),
  }
  const peerDependencies = options.peerDependencies ?? (
    options.peerDshRange !== undefined ? { '@deepseek-ai/dsh-agent': options.peerDshRange } : undefined
  )
  mkdirSync(join(root, 'dist'), { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: options.name ?? '@xmoon76/dsh-pi-tui',
    version: options.version ?? '0.5.4-pr3new.1',
    ...(options.enginesDsh !== undefined ? { engines: { dsh: options.enginesDsh } } : {}),
    ...(peerDependencies !== undefined ? { peerDependencies } : {}),
    devDependencies: { '@deepseek-ai/dsh-agent': options.dshVersion ?? '0.2.1-rc.4' },
    ...(Object.keys(capabilities).length > 0 ? { dshPiTuiInternalCapabilities: capabilities } : {}),
  })}\n`)
  writeFileSync(join(root, 'dist', 'index.mjs'), 'export const value = 1\n')
  writeFileSync(join(root, 'dist', 'local-client.mjs'), 'export {}\n')
}

function reexecFixture(t: TestContext): { readonly packageRoot: string; readonly intent: ClientReexecIntent } {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-reexec-')
  const packageRoot = join(root, 'package')
  writePackage(packageRoot)
  const target = inspectClientReexecTarget(packageRoot, '0.2.1-rc.4')
  return {
    packageRoot,
    intent: {
      expectedInstanceId: REEXEC_HOST_INSTANCE,
      sessionId: 'session-s',
      dshAnchor: join(root, 'dsh', 'package.json'),
      profile: 'pi-tui',
      dshVersion: '0.2.1-rc.4',
      targetPackageRoot: target.packageRoot,
      targetEntry: target.entry,
      targetBuildId: target.buildId,
      targetBundleVersion: target.bundleVersion,
    },
  }
}

test('the reexec target must be a real package pinned to the same DSH runtime', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-target-')
  const packageRoot = join(root, 'package')
  writePackage(packageRoot)
  const target = inspectClientReexecTarget(packageRoot, '0.2.1-rc.4')
  assert.equal(target.packageRoot, realpathSync(packageRoot))
  assert.equal(target.entry, join(realpathSync(packageRoot), 'dist', 'local-client.mjs'))
  assert.equal(target.bundleVersion, '0.5.4-pr3new.1')
  assert.equal(target.programResumeHandoff, false)
  assert.match(target.buildId, /^[0-9a-f]{64}$/u)

  const wrongName = join(root, 'wrong-name')
  writePackage(wrongName, { name: '@xmoon76/dsh-pi-tui-other' })
  assert.throws(() => inspectClientReexecTarget(wrongName, '0.2.1-rc.4'), /not @xmoon76\/dsh-pi-tui/u)

  const wrongPin = join(root, 'wrong-pin')
  writePackage(wrongPin, { dshVersion: '0.2.1-rc.5' })
  assert.throws(() => inspectClientReexecTarget(wrongPin, '0.2.1-rc.4'), /pinned to a different DSH runtime/u)

  const missingEntry = join(root, 'missing-entry')
  writePackage(missingEntry)
  rmSync(join(missingEntry, 'dist', 'local-client.mjs'))
  assert.throws(() => inspectClientReexecTarget(missingEntry, '0.2.1-rc.4'), /has no Client entry/u)

  // A shared npm store / legal package-entry symlink is a normal install: the
  // NAMED entry path is kept so the replacement Client locates this package
  // root from its invoked path.
  const symlinkedEntry = join(root, 'symlinked-entry')
  writePackage(symlinkedEntry)
  const sharedEntry = join(symlinkedEntry, 'dist', 'shared-client.mjs')
  writeFileSync(sharedEntry, 'export {}\n')
  rmSync(join(symlinkedEntry, 'dist', 'local-client.mjs'))
  symlinkSync(sharedEntry, join(symlinkedEntry, 'dist', 'local-client.mjs'))
  assert.equal(inspectClientReexecTarget(symlinkedEntry, '0.2.1-rc.4').entry, join(realpathSync(symlinkedEntry), 'dist', 'local-client.mjs'))

  // A symlinked `dist` to a shared directory outside the package is legal too:
  // the named <root>/dist entry still resolves <root>/package.json.
  const externalEntry = join(root, 'external-entry')
  writePackage(externalEntry)
  const sharedDist = join(root, 'shared-dist')
  mkdirSync(sharedDist, { recursive: true })
  rmSync(join(externalEntry, 'dist'), { recursive: true })
  writeFileSync(join(sharedDist, 'local-client.mjs'), 'export {}\n')
  writeFileSync(join(sharedDist, 'index.mjs'), 'export const value = 1\n')
  symlinkSync(sharedDist, join(externalEntry, 'dist'))
  assert.equal(inspectClientReexecTarget(externalEntry, '0.2.1-rc.4').entry, join(realpathSync(externalEntry), 'dist', 'local-client.mjs'))

  // A directory carrying the entry name is still refused.
  const directoryEntry = join(root, 'directory-entry')
  writePackage(directoryEntry)
  rmSync(join(directoryEntry, 'dist', 'local-client.mjs'))
  mkdirSync(join(directoryEntry, 'dist', 'local-client.mjs'), { recursive: true })
  assert.throws(() => inspectClientReexecTarget(directoryEntry, '0.2.1-rc.4'), /regular file/u)

  assert.throws(() => inspectClientReexecTarget('relative/package', '0.2.1-rc.4'), /must be absolute/u)

  // The production fingerprint is derived from the real payload, so a changed
  // candidate cannot pass the preflight with a stale build identity.
  writeFileSync(join(packageRoot, 'dist', 'index.mjs'), 'export const value = 2\n')
  assert.notEqual(inspectClientReexecTarget(packageRoot, '0.2.1-rc.4').buildId, target.buildId)
})

test('the reexec target uses official DSH compatibility rules for engines.dsh, peerDependencies, and profile exemptions', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-target-range-')

  const enginesPackage = join(root, 'engines-range')
  writePackage(enginesPackage, {
    dshVersion: '0.3.0-rc.4',
    enginesDsh: '>=0.3.0-rc.2 <0.3.1-0',
  })
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0-rc.10', '0.3.0']) {
    const target = inspectClientReexecTarget(enginesPackage, version)
    assert.equal(target.packageRoot, realpathSync(enginesPackage))
  }
  for (const version of ['0.3.0-rc.1', '0.3.1-0', '0.3.1-rc.1', '0.3.1', 'not-a-version']) {
    assert.throws(() => inspectClientReexecTarget(enginesPackage, version), /pinned to a different DSH runtime/u)
  }

  // Standard semver operators (such as caret ranges) follow official DSH semver evaluation.
  const caretPackage = join(root, 'caret-range')
  writePackage(caretPackage, {
    dshVersion: '0.3.0-rc.4',
    enginesDsh: '^0.3.0-rc.2',
  })
  assert.equal(inspectClientReexecTarget(caretPackage, '0.3.0-rc.5').packageRoot, realpathSync(caretPackage))
  assert.equal(inspectClientReexecTarget(caretPackage, '0.3.0').packageRoot, realpathSync(caretPackage))
  assert.equal(inspectClientReexecTarget(caretPackage, '0.3.1').packageRoot, realpathSync(caretPackage))
  assert.throws(() => inspectClientReexecTarget(caretPackage, '0.3.0-rc.1'), /pinned to a different DSH runtime/u)
  assert.throws(() => inspectClientReexecTarget(caretPackage, '0.4.0'), /pinned to a different DSH runtime/u)

  // Official DSH rules evaluate every @deepseek-ai/dsh* peer when engines.dsh is absent.
  const peerPackage = join(root, 'peer-range')
  writePackage(peerPackage, {
    dshVersion: '0.3.0-rc.4',
    peerDependencies: {
      '@deepseek-ai/dsh-agent': '>=0.3.0-rc.2 <0.3.1-0',
      '@deepseek-ai/dsh-app-boot': '>=0.3.0-rc.4 <0.3.1-0',
    },
  })
  assert.equal(inspectClientReexecTarget(peerPackage, '0.3.0-rc.5').packageRoot, realpathSync(peerPackage))
  assert.throws(() => inspectClientReexecTarget(peerPackage, '0.3.0-rc.3'), /pinned to a different DSH runtime/u)
  assert.throws(() => inspectClientReexecTarget(peerPackage, '0.3.1-0'), /pinned to a different DSH runtime/u)

  // Declared malformed or non-semver engines.dsh ranges fail closed instead of falling back to devDependencies.
  const malformedEmpty = join(root, 'malformed-empty')
  writePackage(malformedEmpty, { dshVersion: '0.3.0-rc.4', enginesDsh: '' })
  assert.throws(() => inspectClientReexecTarget(malformedEmpty, '0.3.0-rc.4'), /pinned to a different DSH runtime/u)

  const workspaceEngine = join(root, 'workspace-engine')
  writePackage(workspaceEngine, { dshVersion: '0.3.0-rc.4', enginesDsh: 'workspace:*' })
  assert.throws(() => inspectClientReexecTarget(workspaceEngine, '0.3.0-rc.4'), /pinned to a different DSH runtime/u)

  const prereleaseUnmatched = join(root, 'prerelease-unmatched')
  writePackage(prereleaseUnmatched, { dshVersion: '0.3.0-rc.4', enginesDsh: '^0.3.0' })
  assert.throws(() => inspectClientReexecTarget(prereleaseUnmatched, '0.3.0-rc.4'), /pinned to a different DSH runtime/u)

  // Official profile resolution accepts a compatible runtime and honors exact-version profile exemptions.
  const profileDir = join(root, 'profile')
  const installedRoot = join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
  mkdirSync(installedRoot, { recursive: true, mode: 0o700 })
  writeFileSync(join(profileDir, 'package.json'), '{"name":"fixture-profile","private":true}\n')
  writePackage(installedRoot, {
    version: '0.5.4-pr3new.1',
    dshVersion: '0.3.0-rc.4',
    enginesDsh: '>=0.3.0-rc.2 <0.3.1-0',
  })
  assert.equal(resolveProfileInstalledClientTarget(profileDir, '0.3.0-rc.5').packageRoot, realpathSync(installedRoot))
  assert.throws(() => resolveProfileInstalledClientTarget(profileDir, '0.3.1'), /pinned to a different DSH runtime/u)

  writeFileSync(
    join(profileDir, 'compatibility.json'),
    `${JSON.stringify({ '@xmoon76/dsh-pi-tui@0.5.4-pr3new.1': ['0.3.1'] })}\n`,
  )
  assert.equal(resolveProfileInstalledClientTarget(profileDir, '0.3.1').packageRoot, realpathSync(installedRoot))
  assert.throws(() => resolveProfileInstalledClientTarget(profileDir, '0.3.2'), /pinned to a different DSH runtime/u)
})

test('the real reexec spawn runs a Client from an external dist symlink that locates this package root', async t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-reexec-symlink-')
  const packageRoot = join(root, 'package')
  writePackage(packageRoot)
  const sharedDist = join(root, 'shared-dist')
  renameSync(join(packageRoot, 'dist'), sharedDist)
  symlinkSync(sharedDist, join(packageRoot, 'dist'))
  const proofPath = join(root, 'proof.json')
  const helperUrl = pathToFileURL(join(ROOT, 'src', 'app', 'remote-process', 'local-scope.ts')).href
  writeFileSync(join(sharedDist, 'local-client.mjs'), [
    `import { installedPackageRootFromEntry } from ${JSON.stringify(helperUrl)}`,
    `import { pathToFileURL } from 'node:url'`,
    `import { writeFileSync } from 'node:fs'`,
    `writeFileSync(process.env.SPLIT_PROCESS_REEXEC_PROOF, JSON.stringify({ argv: process.argv[1], root: installedPackageRootFromEntry(pathToFileURL(process.argv[1]).href) }))`,
    '',
  ].join('\n'))
  const target = inspectClientReexecTarget(packageRoot, '0.2.1-rc.4')
  assert.equal(target.entry, join(realpathSync(packageRoot), 'dist', 'local-client.mjs'))

  const previousNodeOptions = process.env.NODE_OPTIONS
  const previousProof = process.env.SPLIT_PROCESS_REEXEC_PROOF
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
  process.env.NODE_OPTIONS = [previousNodeOptions, '--import', tsxLoader].filter(Boolean).join(' ')
  process.env.SPLIT_PROCESS_REEXEC_PROOF = proofPath
  try {
    const code = await finishClientEntryShutdown({
      seat: { assertCurrent: () => {}, close: async () => {} },
      reexec: {
        intent: {
          expectedInstanceId: REEXEC_HOST_INSTANCE,
          dshAnchor: join(root, 'dsh', 'package.json'),
          profile: 'pi-tui',
          dshVersion: '0.2.1-rc.4',
          targetPackageRoot: target.packageRoot,
          targetEntry: target.entry,
          targetBuildId: target.buildId,
          targetBundleVersion: target.bundleVersion,
        },
        teardownSucceeded: true,
      },
      emit: () => {},
      stderr: () => {},
    })
    assert.equal(code, 0, 'the replacement Client probe must exit 0')
  } finally {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previousNodeOptions
    if (previousProof === undefined) delete process.env.SPLIT_PROCESS_REEXEC_PROOF
    else process.env.SPLIT_PROCESS_REEXEC_PROOF = previousProof
  }
  const proof = JSON.parse(readFileSync(proofPath, 'utf8')) as { readonly argv: string; readonly root: string }
  assert.equal(proof.argv, target.entry, 'the child must run the NAMED symlinked entry')
  assert.equal(realpathSync(proof.root), realpathSync(packageRoot), 'the child must locate THIS package root')
})

test('the default reexec target resolves through the active official profile', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-profile-')
  const profileDir = join(root, 'profile')
  mkdirSync(join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'), { recursive: true, mode: 0o700 })
  writeFileSync(join(profileDir, 'package.json'), '{"name":"fixture-profile","private":true}\n')
  const packageRoot = join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
  writePackage(packageRoot)
  const target = resolveProfileInstalledClientTarget(profileDir, '0.2.1-rc.4')
  assert.equal(target.packageRoot, realpathSync(packageRoot))
  assert.equal(target.bundleVersion, '0.5.4-pr3new.1')

  const emptyProfile = join(root, 'empty-profile')
  mkdirSync(emptyProfile, { recursive: true, mode: 0o700 })
  writeFileSync(join(emptyProfile, 'package.json'), '{"name":"empty-profile","private":true}\n')
  assert.throws(
    () => resolveProfileInstalledClientTarget(emptyProfile, '0.2.1-rc.4'),
    /does not resolve the installed @xmoon76\/dsh-pi-tui/u,
  )
})

test('the reexec preflight captures the authoritative Session and refuses an incoherent status', t => {
  const fixture = reexecFixture(t)
  const prepare = (status: LocalClientStatus, overrides: Partial<Parameters<typeof prepareClientReexec>[0]> = {}) =>
    prepareClientReexec({
      status,
      verifiedHostInstanceId: REEXEC_HOST_INSTANCE,
      profileDir: '/profile',
      dshAnchor: fixture.intent.dshAnchor,
      profile: 'pi-tui',
      dshVersion: '0.2.1-rc.4',
      // A DIFFERENT running build: the standard fixture is a real replacement.
      currentBuildId: 'c'.repeat(64),
      targetPackageRootOverride: fixture.packageRoot,
      hasMainSurfaceClaim: () => true,
      ...overrides,
    })
  const intent = prepare(CONNECTED_STATUS)
  assert.equal(intent.expectedInstanceId, REEXEC_HOST_INSTANCE)
  assert.equal(intent.sessionId, 'session-s')
  assert.equal(intent.targetBuildId, fixture.intent.targetBuildId)
  assert.equal(intent.targetEntry, fixture.intent.targetEntry)
  // A Session-bearing handoff may only proceed from a REAL current main-view
  // claim: without it the old Client keeps running and the request is refused.
  assert.throws(
    () => prepare(CONNECTED_STATUS, { hasMainSurfaceClaim: () => false }),
    (error: unknown) => error instanceof ClientReexecRefusal && error.reason === 'not-ready',
  )

  // A sessionless Client is a legal handoff and carries no Session.
  const sessionless = prepare({ ...CONNECTED_STATUS, sessionOpen: false, openSessionId: undefined })
  assert.equal(sessionless.sessionId, undefined)

  // The CURRENT live status owns the Session: a stale launch `startup.sessionId`
  // is never used to invent one, and an open Session always wins.
  const staleStartup = { sessionId: 'startup-stale' }
  assert.equal(prepare({ ...CONNECTED_STATUS, startupFacts: staleStartup }).sessionId, 'session-s')
  assert.equal(prepare({
    ...CONNECTED_STATUS,
    startupFacts: staleStartup,
    sessionOpen: false,
    openSessionId: undefined,
  }).sessionId, undefined)

  assert.throws(() => prepare({ ...CONNECTED_STATUS, transport: 'disconnected' }), /transport is not connected/u)
  assert.throws(() => prepare({ ...CONNECTED_STATUS, surfaceMounted: false }), /surface is not mounted/u)
  assert.throws(() => prepare({ ...CONNECTED_STATUS, host: undefined }), /no authenticated Host identity/u)
  assert.throws(
    () => prepare(CONNECTED_STATUS, { verifiedHostInstanceId: randomUUID() }),
    /not the authenticated Host instance/u,
  )
  assert.throws(
    () => prepare({ ...CONNECTED_STATUS, openSessionId: undefined }),
    /open Session has no authoritative id/u,
  )
  // M4 PR4: the installed package IS the running build. A replacement would
  // change nothing, so the preflight refuses instead of swapping the process.
  const sameBuild = (() => {
    try {
      prepare(CONNECTED_STATUS, { currentBuildId: fixture.intent.targetBuildId })
      return undefined
    } catch (error) {
      return error
    }
  })()
  assert.ok(sameBuild instanceof ClientReexecRefusal, 'the same installed build must be a typed refusal')
  assert.equal(sameBuild.reason, 'already-current')
  assert.equal(sameBuild.message, 'local client reexec: the installed Client already runs this build',
    'the message carries no profile path or PID')
})


test('the reexec request latches one intent and keeps a refused Client running', t => {
  const fixture = reexecFixture(t)
  const records: Array<Record<string, unknown>> = []
  let stops = 0
  let prepareCalls = 0
  const handler = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: () => {
      prepareCalls += 1
      return fixture.intent
    },
    requestStop: () => { stops += 1 },
    emit: record => { records.push(record) },
  })
  // M4 PR4: BOTH the qualification probe and the public `/reload-client`
  // command reach this ONE handler; the result vocabulary is the command's.
  const first = handler.request('qualification')
  const duplicate = handler.request('qualification')
  assert.deepEqual(first, { kind: 'accepted' })
  assert.deepEqual(duplicate, { kind: 'refused', reason: 'stopping' },
    'a duplicate request reports the ONE stop it already owns')
  assert.equal(handler.intent, fixture.intent)
  assert.equal(prepareCalls, 1, 'a duplicate probe rewrote the one intent')
  assert.equal(stops, 1, 'a duplicate probe requested a second Client stop')
  assert.equal(records.filter(record => record.m4r === 'handoff-requested').length, 1)
  assert.equal(records.filter(record => record.m4r === 'handoff-request-ignored').length, 1)

  // A Client that is not ready yet is an observable no-op, never a stop.
  const notReadyRecords: Array<Record<string, unknown>> = []
  const notReady = createClientReexecRequestHandler({
    status: () => undefined,
    prepare: () => { throw new Error('must not prepare before readiness') },
    requestStop: () => { throw new Error('must not stop before readiness') },
    emit: record => { notReadyRecords.push(record) },
  })
  assert.deepEqual(notReady.request('manual'), { kind: 'refused', reason: 'not-ready' })
  assert.equal(notReady.intent, undefined)
  assert.equal(notReadyRecords.filter(record => record.m4r === 'handoff-request-ignored' && record.reason === 'not-ready').length, 1)

  // A rejected preflight keeps the Client alive and unlatched; a later request
  // may retry, and only the accepted request owns the stop.
  const retryRecords: Array<Record<string, unknown>> = []
  let retryStops = 0
  let rejectFirst = true
  const retry = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: () => {
      if (rejectFirst) {
        rejectFirst = false
        throw new Error('local client reexec: the target is invalid')
      }
      return fixture.intent
    },
    requestStop: () => { retryStops += 1 },
    emit: record => { retryRecords.push(record) },
  })
  assert.deepEqual(retry.request('manual'), { kind: 'refused', reason: 'target-invalid' },
    'an unclassified preflight failure is a replacement-package refusal')
  assert.equal(retry.intent, undefined)
  assert.equal(retryStops, 0, 'a rejected preflight stopped the live Client')
  assert.equal(retryRecords.filter(record => record.m4r === 'handoff-request-rejected').length, 1)
  assert.deepEqual(retry.request('manual'), { kind: 'accepted' })
  assert.equal(retry.intent, fixture.intent)
  assert.equal(retryStops, 1)

  // The already-current refusal is a typed preflight reason, not a stop.
  const current = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: () => { throw new ClientReexecRefusal('already-current', 'local client reexec: the installed Client already runs this build') },
    requestStop: () => { throw new Error('the current build must not be swapped for itself') },
    emit: () => {},
  })
  assert.deepEqual(current.request('manual'), { kind: 'refused', reason: 'already-current' })
  assert.equal(current.intent, undefined)

  // A request that races the ONE stop coordinator is an observable no-op: the
  // Client is already releasing its resources and must not record a new intent.
  const stoppingRecords: Array<Record<string, unknown>> = []
  const stopping = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: () => fixture.intent,
    requestStop: () => { throw new Error('must not request a second stop') },
    emit: record => { stoppingRecords.push(record) },
    canRequest: () => false,
  })
  assert.deepEqual(stopping.request('manual'), { kind: 'refused', reason: 'stopping' })
  assert.equal(stopping.intent, undefined)
  assert.equal(stoppingRecords.filter(record => record.m4r === 'handoff-request-ignored' && record.reason === 'stopping').length, 1)
})

test('a throwing accepted hook leaves the reexec latch free for a later request', t => {
  const fixture = reexecFixture(t)
  const records: Array<Record<string, unknown>> = []
  let stops = 0
  let hookCalls = 0
  const handler = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: () => fixture.intent,
    requestStop: () => { stops += 1 },
    emit: record => { records.push(record) },
    onAccepted: () => {
      hookCalls += 1
      if (hookCalls === 1) {
        throw new Error('local client reexec: the open Session claim disappeared between preflight and acceptance')
      }
    },
  })
  assert.throws(() => handler.request('manual'), /the open Session claim disappeared/u)
  assert.equal(handler.intent, undefined, 'a failed accepted hook must not latch the intent')
  assert.equal(stops, 0, 'a failed accepted hook must not stop the Client')
  assert.equal(records.filter(record => record.m4r === 'handoff-requested').length, 0)
  assert.deepEqual(handler.request('manual'), { kind: 'accepted' })
  assert.equal(handler.intent, fixture.intent)
  assert.equal(stops, 1)
})

test('the ONE reexec latch separates the manual command from the qualification source', t => {
  const fixture = reexecFixture(t)
  const sources: string[] = []
  const records: Array<Record<string, unknown>> = []
  let stops = 0
  const handler = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: (_status, source) => {
      sources.push(source)
      return fixture.intent
    },
    requestStop: () => { stops += 1 },
    emit: record => { records.push(record) },
  })
  // Qualification first: the ONE latch is shared, so a later manual request
  // owns no second stop.
  assert.deepEqual(handler.request('qualification'), { kind: 'accepted' })
  assert.deepEqual(handler.request('manual'), { kind: 'refused', reason: 'stopping' })
  assert.deepEqual(sources, ['qualification'])
  assert.equal(stops, 1)
  assert.equal(records.find(record => record.m4r === 'handoff-requested')?.source, 'qualification',
    'the accepted telemetry names the entry that asked')

  // The reverse order behaves the same: the source changes TARGET RESOLUTION
  // only, never the latch identity.
  const reverseSources: string[] = []
  const reverse = createClientReexecRequestHandler({
    status: () => CONNECTED_STATUS,
    prepare: (_status, source) => {
      reverseSources.push(source)
      return fixture.intent
    },
    requestStop: () => {},
    emit: () => {},
  })
  assert.deepEqual(reverse.request('manual'), { kind: 'accepted' })
  assert.deepEqual(reverse.request('qualification'), { kind: 'refused', reason: 'stopping' })
  assert.deepEqual(reverseSources, ['manual'])
})

test('the replacement target marker is read from the real manifest and gates the private handoff', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-osc-handoff-')
  const supportedRoot = join(root, 'supported')
  writePackage(supportedRoot, { programResumeHandoff: true })
  const supported = inspectClientReexecTarget(supportedRoot, '0.2.1-rc.4')
  assert.equal(supported.programResumeHandoff, true)

  const missingRoot = join(root, 'missing')
  writePackage(missingRoot)
  assert.equal(inspectClientReexecTarget(missingRoot, '0.2.1-rc.4').programResumeHandoff, false)

  const wrongRoot = join(root, 'wrong')
  writePackage(wrongRoot)
  const manifestPath = join(wrongRoot, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dshPiTuiInternalCapabilities = { osc7577ClientHandoff: '1' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  assert.equal(inspectClientReexecTarget(wrongRoot, '0.2.1-rc.4').programResumeHandoff, false)

  const hostReplacementRoot = join(root, 'host-replacement')
  writePackage(hostReplacementRoot, { hostReplacementHandoff: true })
  const hostReplacement = inspectClientReexecTarget(hostReplacementRoot, '0.2.1-rc.4')
  assert.equal(hostReplacement.hostReplacementHandoff, true)
  assert.equal(hostReplacement.programResumeHandoff, false)
  assert.equal(inspectClientReexecTarget(supportedRoot, '0.2.1-rc.4').hostReplacementHandoff, false)
  const wrongHostMarker = join(root, 'wrong-host-marker')
  writePackage(wrongHostMarker)
  const wrongManifestPath = join(wrongHostMarker, 'package.json')
  const wrongManifest = JSON.parse(readFileSync(wrongManifestPath, 'utf8'))
  wrongManifest.dshPiTuiInternalCapabilities = { hostReplacementClientHandoff: '1' }
  writeFileSync(wrongManifestPath, JSON.stringify(wrongManifest))
  assert.equal(inspectClientReexecTarget(wrongHostMarker, '0.2.1-rc.4').hostReplacementHandoff, false)
})

test('a v1 replacement receives the capability; an old target and ACP never do', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-osc-env-')
  const packageRoot = join(root, 'package')
  writePackage(packageRoot, { programResumeHandoff: true })
  const target = inspectClientReexecTarget(packageRoot, '0.2.1-rc.4')
  const intent: ClientReexecIntent = {
    expectedInstanceId: REEXEC_HOST_INSTANCE,
    sessionId: 'session-s',
    dshAnchor: join(root, 'dsh', 'package.json'),
    profile: 'pi-tui',
    dshVersion: '0.2.1-rc.4',
    targetPackageRoot: target.packageRoot,
    targetEntry: target.entry,
    targetBuildId: target.buildId,
    targetBundleVersion: target.bundleVersion,
    targetProgramResumeHandoff: true,
  }
  const capability = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 1 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
    },
  }
  const source = {
    PATH: '/bin',
    [PROGRAM_RESUME_TOKEN_ENV]: 'stale-token',
    [PROGRAM_RESUME_HANDOFF_ENV]: '{"stale":true}',
  }
  const env = createClientReexecChildEnvironment(intent, source, capability)
  assert.equal(env[PROGRAM_RESUME_TOKEN_ENV], capability.token)
  assert.deepEqual(decodeProgramResumeHandoff(env[PROGRAM_RESUME_HANDOFF_ENV] as string), capability.facts)
  assert.equal(source[PROGRAM_RESUME_TOKEN_ENV], 'stale-token')

  const unsupported = createClientReexecChildEnvironment(
    { ...intent, targetProgramResumeHandoff: false },
    source,
    capability,
  )
  assert.equal(unsupported[PROGRAM_RESUME_TOKEN_ENV], undefined)
  assert.equal(unsupported[PROGRAM_RESUME_HANDOFF_ENV], undefined)

  // The ACP relay path is not part of this suite; its producer strips both
  // fields in the daemon-launcher unit test.
})

test('the replacement Client environment strips old qualification state and carries only handoff facts', t => {
  const fixture = reexecFixture(t)
  const env = createClientReexecChildEnvironment(fixture.intent, {
    PATH: '/bin',
    SPLIT_PROCESS_CLIENT_REEXEC_PROBE: '1',
    SPLIT_PROCESS_CLIENT_REEXEC_TARGET_PACKAGE_ROOT: '/side',
    SPLIT_PROCESS_CLIENT_HMR_PROBE: '1',
    SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF: '1',
    SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY: 'surface@/hold',
    SPLIT_PROCESS_CLIENT_HOLD_BEFORE_START: '/hold',
    SPLIT_PROCESS_CLIENT_HOLD_STARTUP_GATE: '/hold',
    SPLIT_PROCESS_CLIENT_FORCE_FAILURE: 'client-bootstrap',
    SPLIT_PROCESS_CLIENT_FORCE_STARTUP_FATAL: '1',
    SPLIT_PROCESS_CLIENT_FORCE_REFRESH_UNRESPONSIVE_ONCE: '1',
    SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK: '1',
    SPLIT_PROCESS_CLIENT_OMIT_COOKIE: '1',
    SPLIT_PROCESS_CLIENT_PRESET: 'preset',
    SPLIT_PROCESS_CLIENT_LAUNCH_V1: JSON.stringify({ version: 1, sessionLaunch: { kind: 'continue' } }),
    SPLIT_PROCESS_CLIENT_MODE: 'qualification',
    SPLIT_PROCESS_CLIENT_HANDOFF_MODE: 'host-replacement',
    SPLIT_PROCESS_CLIENT_SESSION: 'stale-session',
    SPLIT_PROCESS_CLIENT_RECORD_FILE: '/record/surface.jsonl',
    SPLIT_PROCESS_DSH_ANCHOR: '/dsh/package.json',
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    SPLIT_PROCESS_CLIENT_REEXEC_CHILD_FAILURE: 'client-bootstrap',
  })
  for (const name of [
    'SPLIT_PROCESS_CLIENT_REEXEC_PROBE',
    'SPLIT_PROCESS_CLIENT_REEXEC_TARGET_PACKAGE_ROOT',
    'SPLIT_PROCESS_CLIENT_REEXEC_CHILD_FAILURE',
    'SPLIT_PROCESS_CLIENT_HMR_PROBE',
    'SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF',
    'SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY',
    'SPLIT_PROCESS_CLIENT_HOLD_BEFORE_START',
    'SPLIT_PROCESS_CLIENT_HOLD_STARTUP_GATE',
    'SPLIT_PROCESS_CLIENT_FORCE_STARTUP_FATAL',
    'SPLIT_PROCESS_CLIENT_FORCE_REFRESH_UNRESPONSIVE_ONCE',
    'SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK',
    'SPLIT_PROCESS_CLIENT_OMIT_COOKIE',
    'SPLIT_PROCESS_CLIENT_PRESET',
    'SPLIT_PROCESS_CLIENT_LAUNCH_V1',
    'SPLIT_PROCESS_CLIENT_HANDOFF_MODE',
  ]) {
    assert.equal(env[name], undefined, `${name} leaked into the replacement Client`)
  }
  assert.equal(env.PATH, '/bin')
  assert.equal(env.SPLIT_PROCESS_CLIENT_MODE, 'surface')
  assert.equal(env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID, fixture.intent.expectedInstanceId)
  assert.equal(env.SPLIT_PROCESS_CLIENT_SESSION, 'session-s')
  assert.equal(env.SPLIT_PROCESS_CLIENT_RECORD_FILE, '/record/surface.jsonl')
  assert.equal(env.SPLIT_PROCESS_DSH_ANCHOR, fixture.intent.dshAnchor)
  assert.equal(env.SPLIT_PROCESS_PROFILE, 'pi-tui')
  // The test-only child failure injection is delivered ONLY to this child.
  assert.equal(env.SPLIT_PROCESS_CLIENT_FORCE_FAILURE, 'client-bootstrap')

  const plain = createClientReexecChildEnvironment(
    { ...fixture.intent, sessionId: undefined },
    { SPLIT_PROCESS_CLIENT_SESSION: 'stale-session', SPLIT_PROCESS_CLIENT_FORCE_FAILURE: 'client-bootstrap' },
  )
  assert.equal(plain.SPLIT_PROCESS_CLIENT_FORCE_FAILURE, undefined, 'an old Client fault injection was inherited')
  assert.equal(plain.SPLIT_PROCESS_CLIENT_SESSION, undefined, 'a stale Session intent was inherited')
  assert.equal(plain.SPLIT_PROCESS_CLIENT_HANDOFF_MODE, undefined, 'a stale handoff mode was inherited')

  const hostReplacement = createClientReexecChildEnvironment(
    { ...fixture.intent, handoffMode: 'host-replacement' },
    { SPLIT_PROCESS_CLIENT_HANDOFF_MODE: 'same-host-transfer' },
  )
  assert.equal(hostReplacement.SPLIT_PROCESS_CLIENT_HANDOFF_MODE, 'host-replacement')
  assert.equal(hostReplacement.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID, fixture.intent.expectedInstanceId)
})

test('the shutdown tail closes the seat before spawning and propagates the replacement exit', async t => {
  const fixture = reexecFixture(t)
  const order: string[] = []
  const records: Array<Record<string, unknown>> = []
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => { order.push('seat-close') } },
    reexec: { intent: fixture.intent, teardownSucceeded: true },
    emit: record => { records.push(record) },
    stderr: line => { order.push(`stderr:${line}`) },
    spawnChild: async (entry, env) => {
      order.push('spawn')
      assert.equal(entry, fixture.intent.targetEntry)
      assert.equal(env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID, fixture.intent.expectedInstanceId)
      assert.equal(env.SPLIT_PROCESS_CLIENT_MODE, 'surface')
      return { code: 7, signal: null }
    },
  })
  assert.equal(code, 7)
  assert.deepEqual(order, ['seat-close', 'spawn'], 'the replacement Client spawned before the seat closed')
  assert.equal(records.filter(record => record.m4r === 'handoff-parent-exit').length, 1)

  const signaled = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: fixture.intent, teardownSucceeded: true },
    emit: record => { records.push(record) },
    stderr: () => {},
    spawnChild: async () => ({ code: null, signal: 'SIGTERM' }),
  })
  assert.equal(signaled, 128 + 15, 'a signaled replacement Client must surface as a signal exit status')
})

test('a failed seat close or teardown never spawns a replacement Client', async t => {
  const fixture = reexecFixture(t)
  let spawned = 0
  const records: Array<Record<string, unknown>> = []
  const stderr: string[] = []
  const seatFailure = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => { throw new Error('seat close exploded') } },
    reexec: { intent: fixture.intent, teardownSucceeded: true },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  assert.equal(seatFailure, 1)
  assert.equal(spawned, 0, 'a failed seat close still spawned C1')
  assert.equal(records.filter(record => record.m4a0 === 'cleanup-failure' && record.step === 'client-seat').length, 1)
  assert.equal(records.filter(record => record.m4r === 'handoff-failed' && record.phase === 'teardown').length, 1)
  assert.equal(stderr.length, 1, 'a failed seat close must print ONE visible handoff failure line')
  assert.match(stderr[0], /^Client handoff failed: the previous Client seat did not close\./u)
  assert.match(stderr[0], /The Host was not stopped or replaced\./u)
  assert.match(stderr[0], /Start a compatible Client manually to continue\./u)
  assert.doesNotMatch(stderr[0], /\/home\/|\/tmp\/|\/proc\/|\bpid\b|cookie|token|connectUrl/iu,
    'the teardown failure line leaked a private detail')

  const teardownFailure = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: fixture.intent, teardownSucceeded: false },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  assert.equal(teardownFailure, 1)
  assert.equal(spawned, 0, 'an incomplete Client teardown still spawned C1')
  assert.equal(stderr.length, 2, 'an incomplete teardown must print ONE visible handoff failure line')
  assert.match(stderr[1], /^Client handoff failed: the previous Client teardown did not complete\./u)
  assert.match(stderr[1], /Start a compatible Client manually to continue\./u)
  assert.doesNotMatch(stderr[1], /\/home\/|\/tmp\/|\/proc\/|\bpid\b|cookie|token|connectUrl/iu,
    'the teardown failure line leaked a private detail')
})

test('a failed Client seat close stays a nonzero normal exit without a replacement', async () => {
  const records: Array<Record<string, unknown>> = []
  const stderr: string[] = []
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => { throw new Error('seat close exploded') } },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
  })
  assert.equal(code, 1, 'a seat close failure must stay a nonzero exit even without a reexec')
  assert.equal(records.filter(record => record.m4a0 === 'cleanup-failure' && record.step === 'client-seat').length, 1)
  assert.deepEqual(stderr, [], 'a normal exit has no handoff failure claim to print')
})

test('a replacement package that changed after the preflight is refused without spawning', async t => {
  const fixture = reexecFixture(t)
  let spawned = 0
  const stderr: string[] = []
  writeFileSync(join(fixture.packageRoot, 'dist', 'index.mjs'), 'export const value = 9\n')
  const records: Array<Record<string, unknown>> = []
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: fixture.intent, teardownSucceeded: true },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  assert.equal(code, 1)
  assert.equal(spawned, 0, 'a changed target package was spawned')
  assert.equal(records.filter(record => record.m4r === 'handoff-failed' && record.phase === 'target').length, 1)
  assert.match(stderr.join('\n'), /changed between the preflight and the spawn/u)
  assert.doesNotMatch(stderr.join('\n'), /\/home\/|\/tmp\/|\/proc\//u)
})

test('a failing spawn is visible, nonzero and leaves no second Client owner', async t => {
  const fixture = reexecFixture(t)
  const stderr: string[] = []
  const records: Array<Record<string, unknown>> = []
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: fixture.intent, teardownSucceeded: true },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { throw new Error('spawn /private/place ENOENT') },
  })
  assert.equal(code, 1)
  assert.equal(records.filter(record => record.m4r === 'handoff-failed' && record.phase === 'spawn').length, 1)
  assert.match(stderr.join('\n'), /Start a compatible Client manually/u)
  assert.doesNotMatch(stderr.join('\n'), /\/private\/place|ENOENT|\bpid\b|cookie|token/iu,
    'the visible handoff failure leaked a private spawn detail')
})

test('a termination signal routes to the replacement child or cancels a pre-spawn handoff', () => {
  let cancelled = 0
  const killCalls: Array<{ signal: NodeJS.Signals }> = []
  const child: ReexecChildHandle = {
    kill: signal => {
      killCalls.push({ signal })
      return true
    },
  }
  // No handoff: the existing stop coordinator keeps owning the normal exit.
  assert.equal(routeReexecTermination(false, undefined, 'SIGTERM', () => { cancelled += 1 }), false)
  assert.deepEqual(killCalls, [])
  assert.equal(cancelled, 0)
  // Accepted but not spawned: cancel instead of silently ignoring the signal.
  assert.equal(routeReexecTermination(true, undefined, 'SIGINT', () => { cancelled += 1 }), true)
  assert.equal(cancelled, 1)
  assert.deepEqual(killCalls, [])
  // Waiting parent: forward the SAME signal to the replacement child.
  assert.equal(routeReexecTermination(true, child, 'SIGTERM', () => { cancelled += 1 }), true)
  assert.deepEqual(killCalls, [{ signal: 'SIGTERM' }])
  assert.equal(cancelled, 1)
})

test('a handoff cancelled before spawn never spawns and reports one visible line', async t => {
  const fixture = reexecFixture(t)
  let spawned = 0
  const stderr: string[] = []
  const records: Array<Record<string, unknown>> = []
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: fixture.intent, teardownSucceeded: true, cancelled: () => true },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  assert.equal(code, 1)
  assert.equal(spawned, 0, 'a cancelled handoff still spawned the replacement')
  assert.equal(records.filter(record => record.m4r === 'handoff-failed' && record.phase === 'cancelled').length, 1)
  assert.equal(stderr.length, 1, 'a cancelled handoff must print ONE visible line')
  assert.match(stderr[0], /^Client handoff failed: the Client handoff was cancelled by a termination signal\./u)
  assert.match(stderr[0], /The Host was not stopped or replaced\./u)
  assert.match(stderr[0], /Start a compatible Client manually to continue\./u)
  assert.doesNotMatch(stderr[0], /\/home\/|\/tmp\/|\/proc\/|\bpid\b|cookie|token|connectUrl/iu)
})

test('a termination signal during the seat close race cancels before spawn', async t => {
  const fixture = reexecFixture(t)
  let spawned = 0
  const stderr: string[] = []
  const records: Array<Record<string, unknown>> = []
  const cancelled = { value: false }
  let releaseSeat!: () => void
  const seatClose = new Promise<void>(resolve => { releaseSeat = resolve })
  const pending = finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => { await seatClose } },
    reexec: {
      intent: fixture.intent,
      teardownSucceeded: true,
      // The live latch must be read AFTER the awaited seat close.
      cancelled: () => cancelled.value,
    },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  // The signal lands while seat.close() is still pending.
  cancelled.value = true
  releaseSeat()
  const code = await pending
  assert.equal(code, 1)
  assert.equal(spawned, 0, 'a signal during the seat-close wait still spawned the replacement')
  assert.equal(records.filter(record => record.m4r === 'handoff-failed' && record.phase === 'cancelled').length, 1)
  assert.equal(stderr.length, 1, 'the cancelled handoff must print ONE visible line')
  assert.match(stderr[0], /cancelled by a termination signal/u)
})

test('the spawned replacement child is exposed to the waiting parent exactly once', async t => {
  const fixture = reexecFixture(t)
  const seen: ReexecChildHandle[] = []
  const child: ReexecChildHandle = { kill: () => true }
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: fixture.intent, teardownSucceeded: true },
    emit: () => {},
    stderr: () => {},
    onChildSpawned: handle => { seen.push(handle) },
    spawnChild: async (_entry, _env, onSpawned) => {
      onSpawned(child)
      return { code: 0, signal: null }
    },
  })
  assert.equal(code, 0)
  assert.deepEqual(seen, [child])
})

test('a handoff failure line is concise, actionable and never leaks paths, PIDs or credentials', () => {
  const unavailable = handoffStartupFailureLine(
    new LocalScopeError('HOST_HANDOFF_UNAVAILABLE', 'local discovery: the expected Host is no longer available for Client handoff'),
  )
  assert.match(unavailable, /^Client handoff failed: the expected Host is no longer available\./u)
  assert.match(unavailable, /The Host was not stopped or replaced\./u)
  assert.match(unavailable, /Start a compatible Client manually to continue\./u)

  const mismatch = handoffStartupFailureLine(
    new LocalScopeError('HOST_IDENTITY_MISMATCH', 'local discovery: the live Host is not the expected handoff instance'),
  )
  assert.match(mismatch, /not the expected instance/u)

  const protocol = handoffStartupFailureLine(
    new LocalScopeError('HOST_PROTOCOL_INCOMPATIBLE', 'local discovery: the live Host uses a different local protocol or DSH runtime'),
  )
  assert.match(protocol, /different local protocol or DSH runtime/u)

  const session = handoffStartupFailureLine(new Error('local client entry: the official Session history open failed'))
  assert.match(session, /official Session history open failed/u)

  const arbitrary = handoffStartupFailureLine(new Error('spawn /home/private/profile/node ENOENT'))
  assert.doesNotMatch(arbitrary, /\/home\/private|ENOENT|spawn/iu)
  const replacement = handoffStartupFailureLine(
    new LocalScopeError('HOST_HANDOFF_UNAVAILABLE', 'fixture'),
    'host-replacement',
  )
  assert.match(replacement, /replacement Host was not proven usable/u)
  assert.match(replacement, /No further automatic recovery was attempted/u)
  assert.doesNotMatch(replacement, /Host was not stopped or replaced/u,
    'a replacement-Host child failure must not claim the old Host was never replaced')
  for (const line of [unavailable, mismatch, protocol, session, arbitrary]) {
    assert.doesNotMatch(line, /cookie|connectUrl|token|\/proc\/|\bpid\b|\/home\/|\/tmp\//iu)
  }
})

function automaticRecoveryFixture(t: TestContext, options: { hostReplacementHandoff?: boolean; managedOverlayHandoff?: boolean } = {}) {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-auto-handoff-')
  const profileDir = join(root, 'profile')
  const packageRoot = join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 })
  writeFileSync(join(profileDir, 'package.json'), '{"name":"fixture-profile","private":true}\n')
  writePackage(packageRoot, {
    programResumeHandoff: true,
    hostReplacementHandoff: options.hostReplacementHandoff !== false,
    managedOverlayHandoff: options.managedOverlayHandoff === true,
  })
  const target = resolveProfileInstalledClientTarget(profileDir, '0.2.1-rc.4')
  const oldHost: LocalInstanceRecord = {
    schema: 1,
    scopeId: 'a'.repeat(64),
    profileRealpath: '/profile',
    instanceId: REEXEC_HOST_INSTANCE,
    hostPid: 77,
    hostStarttime: '123',
    origin: 'http://127.0.0.1:40000',
    protocol: LOCAL_PROTOCOL,
    bundleVersion: target.bundleVersion,
    dshVersion: '0.2.1-rc.4',
    buildId: target.buildId,
  }
  const candidate: LocalInstanceRecord = {
    ...oldHost,
    instanceId: randomUUID(),
    hostPid: 78,
    hostStarttime: '456',
    origin: 'http://127.0.0.1:40001',
  }
  const sessionId = 'session-0123456789abcdef0123456789abcdef'
  const failure = new LocalHostPublicationChangedError(
    'HOST_IDENTITY_MISMATCH',
    'instance-replaced',
    'local transport: the authenticated Host identity changed',
  )
  const automatic = {
    scope: {
      dir: join(root, 'scope'),
      scopeId: oldHost.scopeId,
      profileRealpath: oldHost.profileRealpath,
      dshVersion: oldHost.dshVersion,
    },
    profileDir,
    dshAnchor: join(root, 'dsh', 'package.json'),
    profile: 'pi-tui',
    oldHost,
    target: { kind: 'committed' as const, sessionId, title: 'Recovered title' },
    failure,
  }
  return { life, root, target, oldHost, candidate, sessionId, failure, automatic }
}

test('automatic Host replacement discovers the successor, uses the installed marker target and forwards fresh-open env', async t => {
  const fixture = automaticRecoveryFixture(t)
  const order: string[] = []
  const lines: string[] = []
  const reports: ClientShutdownFatalReport[] = []
  let spawnedEntry: string | undefined
  let spawnedEnv: NodeJS.ProcessEnv | undefined
  const capability = {
    token: 'automatic-program-resume-token',
    facts: {
      version: 1 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
    },
  }
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => { order.push('seat-close') } },
    reexec: {
      automatic: fixture.automatic,
      teardownSucceeded: true,
      programResume: capability,
      recovery: { target: fixture.automatic.target },
    },
    emit: () => {},
    stderr: line => {
      order.push(`stderr:${line}`)
      lines.push(line)
    },
    reportFatal: report => {
      reports.push(report)
      return 'REPORTED'
    },
    observeReplacementHost: async ({ scope, previous, cancelled }) => {
      order.push('observe')
      assert.equal(scope.dir, fixture.automatic.scope.dir)
      assert.equal(previous.instanceId, fixture.oldHost.instanceId)
      assert.equal(cancelled?.(), false)
      return fixture.candidate
    },
    spawnChild: async (entry, env) => {
      order.push('spawn')
      spawnedEntry = entry
      spawnedEnv = env
      assert.equal(env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID, fixture.candidate.instanceId)
      return { code: 7, signal: null }
    },
  })
  assert.equal(code, 7)
  assert.deepEqual(order, [
    'seat-close',
    'stderr:Host publication changed; waiting for a replacement in this Profile (up to 60s).',
    'observe',
    'spawn',
  ])
  assert.deepEqual(lines, ['Host publication changed; waiting for a replacement in this Profile (up to 60s).'])
  assert.equal(reports.length, 0, 'a spawned replacement owns its own fatal reporting')
  assert.equal(spawnedEntry, fixture.target.entry)
  assert.equal(spawnedEnv?.SPLIT_PROCESS_CLIENT_MODE, 'surface')
  assert.equal(spawnedEnv?.SPLIT_PROCESS_CLIENT_HANDOFF_MODE, 'host-replacement')
  assert.equal(spawnedEnv?.SPLIT_PROCESS_CLIENT_SESSION, fixture.sessionId)
  assert.equal(spawnedEnv?.[PROGRAM_RESUME_TOKEN_ENV], capability.token)
  assert.ok(spawnedEnv?.[PROGRAM_RESUME_HANDOFF_ENV] !== undefined,
    'the automatic child keeps the existing v1 program-resume capability')
  assert.equal(fixture.oldHost.buildId, fixture.target.buildId,
    'automatic recovery is not blocked when the installed build is unchanged')
})

test('automatic Host replacement refuses a target without the exact marker without spawning', async t => {
  const fixture = automaticRecoveryFixture(t, { hostReplacementHandoff: false })
  const reports: ClientShutdownFatalReport[] = []
  const lines: string[] = []
  let spawned = 0
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { automatic: fixture.automatic, teardownSucceeded: true },
    emit: () => {},
    stderr: line => { lines.push(line) },
    reportFatal: report => { reports.push(report); return 'REPORTED' },
    observeReplacementHost: async () => fixture.candidate,
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  assert.equal(code, 1)
  assert.equal(spawned, 0)
  assert.equal(reports.length, 1, 'the terminal owner reports exactly once')
  assert.equal(reports[0]!.failure, fixture.failure)
  assert.equal(reports[0]!.isHandoff, false)
  assert.deepEqual(reports[0]!.recovery.target, fixture.automatic.target)
  assert.deepEqual(reports[0]!.recovery.automatic, {
    kind: 'failed',
    detail: 'the installed Client does not support automatic Host replacement',
  })
  assert.equal(reports[0]!.recovery.hostRestartHint, false)
  assert.equal(reports[0]!.causes?.length, 1)
  assert.match(String((reports[0]!.causes?.[0] as Error).message), /hostReplacementClientHandoff/u)
  assert.equal(lines.at(-1), 'REPORTED')
})

test('automatic Host replacement reports teardown failure, cancellation and absent successors once without spawning', async t => {
  const fixture = automaticRecoveryFixture(t)
  for (const scenario of ['teardown', 'cancelled', 'no-successor', 'old-host-alive'] as const) {
    const reports: ClientShutdownFatalReport[] = []
    let spawned = 0
    let observed = 0
    const lines: string[] = []
    const code = await finishClientEntryShutdown({
      seat: { assertCurrent: () => {}, close: async () => {} },
      reexec: {
        automatic: fixture.automatic,
        teardownSucceeded: scenario !== 'teardown',
        ...(scenario === 'cancelled' ? { cancelled: () => true } : {}),
      },
      emit: () => {},
      stderr: line => { lines.push(line) },
      reportFatal: report => { reports.push(report); return 'REPORTED' },
      observeReplacementHost: async () => {
        observed += 1
        if (scenario === 'no-successor' || scenario === 'old-host-alive') {
          throw new LocalHostReplacementObservationError(scenario, `fixture ${scenario}`)
        }
        return fixture.candidate
      },
      spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
    })
    assert.equal(code, 1, scenario)
    assert.equal(spawned, 0, scenario)
    assert.equal(reports.length, 1, `${scenario}: one terminal report`)
    assert.equal(reports[0]!.failure, fixture.failure, scenario)
    assert.equal(reports[0]!.recovery.target.kind, 'committed', scenario)
    const automatic = reports[0]!.recovery.automatic
    assert.equal(automatic?.kind, 'failed', scenario)
    if (scenario === 'teardown') {
      assert.match(automatic!.detail, /teardown did not complete/u)
      assert.equal(observed, 0)
      assert.deepEqual(lines, ['REPORTED'])
    } else if (scenario === 'cancelled') {
      assert.match(automatic!.detail, /cancelled by a termination signal/u)
      assert.equal(observed, 0)
      assert.deepEqual(lines, ['REPORTED'])
    } else if (scenario === 'no-successor') {
      assert.match(automatic!.detail, /no successor Host became available/u)
      assert.equal(reports[0]!.recovery.oldHostConfirmedStopped, true)
      assert.equal(reports[0]!.recovery.hostDiagnostics, true)
      assert.equal(lines.length, 2)
      assert.match(lines[0]!, /waiting for a replacement/u)
      assert.equal(lines[1], 'REPORTED')
    } else {
      assert.match(automatic!.detail, /previous Host was still running; Host replacement was not confirmed/u)
      assert.equal(reports[0]!.recovery.oldHostConfirmedStopped, false)
      assert.equal(reports[0]!.recovery.hostDiagnostics, true)
      assert.equal(lines.length, 2)
      assert.match(lines[0]!, /waiting for a replacement/u)
      assert.equal(lines[1], 'REPORTED')
    }
  }
})

test('the handoff-restored claim re-checks the LIVE Host, transport and surface', () => {
  const facts = assertHandoffRestored(CONNECTED_STATUS, REEXEC_HOST_INSTANCE)
  assert.equal(facts.hostInstanceId, REEXEC_HOST_INSTANCE)

  // A Host identity mismatch after the open proof is a refusal.
  assert.throws(
    () => assertHandoffRestored({
      ...CONNECTED_STATUS,
      host: { ...CONNECTED_STATUS.host!, instanceId: randomUUID() },
    }, REEXEC_HOST_INSTANCE),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_IDENTITY_MISMATCH',
  )
  assert.throws(
    () => assertHandoffRestored({ ...CONNECTED_STATUS, host: undefined }, REEXEC_HOST_INSTANCE),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_IDENTITY_MISMATCH',
  )
  // The official transport may have dropped while the history open settled.
  assert.throws(
    () => assertHandoffRestored({ ...CONNECTED_STATUS, transport: 'disconnected' }, REEXEC_HOST_INSTANCE),
    /no connected official transport/u,
  )
  assert.throws(
    () => assertHandoffRestored({ ...CONNECTED_STATUS, transport: 'connecting' }, REEXEC_HOST_INSTANCE),
    /no connected official transport/u,
  )
  // A surface that retired during the wait is not a restore.
  assert.throws(
    () => assertHandoffRestored({ ...CONNECTED_STATUS, surfaceMounted: false }, REEXEC_HOST_INSTANCE),
    /surface is not mounted/u,
  )
  // An official transport fatal recorded while the proof was in flight wins
  // even when the last status object still looks connected.
  const fatal = new Error('local transport: the authenticated Host identity changed')
  assert.throws(
    () => assertHandoffRestored(CONNECTED_STATUS, REEXEC_HOST_INSTANCE, fatal),
    error => error === fatal,
  )
  assert.throws(
    () => assertHandoffRestored(CONNECTED_STATUS, REEXEC_HOST_INSTANCE, 'forced transport failure'),
    /forced transport failure/u,
  )
})

test('the reexec trigger is internal, singular and starts only after the ONE shutdown tail', () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'remote-process', 'local-client-entry.ts'),
    'utf8',
  )
  // M4 PR4: the SIGUSR2 qualification trigger stays gated on the internal
  // probe flag, but the ONE request handler of a real surface Client is
  // created for BOTH the probe and the public `/reload-client` capability.
  assert.match(source, /const reexecProbe = process\.env\.SPLIT_PROCESS_CLIENT_REEXEC_PROBE === '1'/u)
  assert.match(source, /if \(reexecProbe && process\.platform !== 'win32'\) \{\s*process\.on\('SIGUSR2', \(\) => \{ reexecHandler\?\.request\('qualification'\) \}\)/u)
  assert.equal((source.match(/= createClientReexecRequestHandler\(/gu) ?? []).length, 1,
    'the surface Client must own exactly ONE reexec request handler')
  assert.match(source, /requestStop: \(\) => \{[\s\S]*?runDetached\('local client: reexec handoff', \(\) => stop\(0\)/u,
    'the accepted request must enter the EXISTING stop coordinator')
  assert.match(source, /requestClientReload: \(\) => reexecHandler!\.request\('manual'\)/u,
    'the manual process capability must call the SAME handler with the manual source')
  assert.match(source, /source === 'qualification' && reexecProbe && targetOverride/u,
    'only the qualification source may use the side-by-side target override')
  // The side-by-side target override belongs to the qualification probe only:
  // the production command always resolves the installed profile package.
  assert.match(source,
    /const targetOverride = reexecProbe \? process\.env\.SPLIT_PROCESS_CLIENT_REEXEC_TARGET_PACKAGE_ROOT : undefined/u)
  assert.equal((source.match(/\bspawn\(process\.execPath/gu) ?? []).length, 1, 'the entry must own exactly one replacement spawn')
  const finishSource = source.slice(
    source.indexOf('export async function finishClientEntryShutdown'),
    source.indexOf('function expectedHostInstanceFromEnvironment'),
  )
  assert.ok(finishSource.indexOf('await options.seat.close()') >= 0)
  assert.ok(
    finishSource.indexOf('await options.seat.close()') < finishSource.indexOf('await spawnChild('),
    'the replacement Client must not spawn before the shutdown tail calls seat.close() (a no-op for surface)',
  )
  // The tail's complete-stop gate is the real pre-spawn requirement; the
  // qualification seat is only one input to it, never a Surface mutex.
  assert.ok(
    finishSource.indexOf('if (!seatClosed)') < finishSource.indexOf('await spawnChild(')
      && finishSource.indexOf('if (!reexec.teardownSucceeded)') < finishSource.indexOf('await spawnChild('),
    'the replacement Client must not spawn before the complete Client stop succeeded',
  )
  assert.match(source, /expectedInstanceId: expectedHostInstanceId/u,
    'the handoff Client must pass the expected instance into discovery')
  assert.match(source, /spawn\(process\.execPath, \[entry\], \{/u,
    'the replacement argv must carry only the real installed entry')
  assert.match(source,
    /process\.on\('SIGTERM', \(\) => \{[\s\S]*?routeReexecTermination\([^,]+, reexecChild, 'SIGTERM'/u,
    'SIGTERM must be forwarded/cancelled while a handoff is pending or waiting')
  assert.match(source,
    /process\.on\('SIGINT', \(\) => \{[\s\S]*?routeReexecTermination\([^,]+, reexecChild, 'SIGINT'/u,
    'SIGINT must be forwarded/cancelled while a handoff is pending or waiting')
  // The handoff-restored claim is gated on the post-proof LIVE status, not on
  // the facts captured before the await.
  const awaitProofIndex = source.indexOf('const proof = await handle.awaitHandoffOpen(')
  assert.ok(awaitProofIndex >= 0)
  const liveGateIndex = source.indexOf(
    'assertHandoffRestored(restored, expectedHostInstanceId, terminalError)',
    awaitProofIndex,
  )
  assert.ok(liveGateIndex > awaitProofIndex,
    'the handoff-restored claim must re-check the live status after the open proof')
  const stopGateIndex = source.indexOf('if (stopping !== undefined)', awaitProofIndex)
  assert.ok(stopGateIndex > awaitProofIndex && stopGateIndex < liveGateIndex,
    'a stop that landed during the proof must be awaited before any restore claim')
  const proofVerifyIndex = source.indexOf('proof.verify()', liveGateIndex)
  const emitIndex = source.indexOf("m4r: 'handoff-restored'", liveGateIndex)
  assert.ok(proofVerifyIndex > liveGateIndex && proofVerifyIndex < emitIndex,
    'the exact generation/Session proof must be verified after the live gate and before the success claim')
  assert.doesNotMatch(source, /transport: 'connected',\n\s*sessionOpen: restored\.sessionOpen/u,
    'the handoff record must not hardcode a connected transport')
})

/** Run one assertion block with the exact SIGUSR2/handoff environment. */
function withHandoffEnvironment(
  values: Readonly<Record<string, string | undefined>>,
  run: () => void,
): void {
  const names = [
    'SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID',
    'SPLIT_PROCESS_CLIENT_REEXEC_PROBE',
    'SPLIT_PROCESS_CLIENT_HMR_PROBE',
    'SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF',
  ]
  const before = new Map(names.map(name => [name, process.env[name]]))
  try {
    for (const name of names) delete process.env[name]
    for (const [name, value] of Object.entries(values)) {
      if (value !== undefined) process.env[name] = value
    }
    run()
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}


test('a reexec child selects handoff restore only for the exact expected-instance Session envelope', () => {
  const names = ['SPLIT_PROCESS_CLIENT_SESSION', 'SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID'] as const
  const saved = new Map(names.map(name => [name, process.env[name]]))
  const options = (mode: 'surface' | 'qualification') => ({ dshAnchor: '/tmp/anchor', profile: 'pi-tui', mode })
  try {
    for (const name of names) delete process.env[name]
    // A public/internal exact `--session` launch has no expected instance and
    // therefore never selects the handoff transfer.
    process.env.SPLIT_PROCESS_CLIENT_SESSION = 'session-reexec'
    assert.deepEqual(surfaceStartupFacts(options('surface'), undefined), { sessionId: 'session-reexec' })
    // The real reexec envelope carries BOTH facts.
    process.env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID = REEXEC_HOST_INSTANCE
    assert.deepEqual(surfaceStartupFacts(options('surface'), undefined), {
      sessionId: 'session-reexec',
      handoffRestore: 'same-host-transfer',
    })
    // A sessionless handoff carries the expected instance only: no transfer.
    delete process.env.SPLIT_PROCESS_CLIENT_SESSION
    assert.deepEqual(surfaceStartupFacts(options('surface'), undefined), {
      handoffRestore: 'same-host-transfer',
    })
    assert.deepEqual(surfaceStartupFacts(options('qualification'), undefined), {})
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('the handoff expectation is a surface-only UUID and rejects every SIGUSR2 conflict', () => {
  withHandoffEnvironment({}, () => {
    assert.equal(expectedHostInstanceFromEnvironment('surface'), undefined)
    assert.doesNotThrow(() => assertHandoffSignalExclusivity('surface', undefined))
  })
  withHandoffEnvironment({ SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID: REEXEC_HOST_INSTANCE }, () => {
    assert.equal(expectedHostInstanceFromEnvironment('surface'), REEXEC_HOST_INSTANCE)
    assert.throws(
      () => expectedHostInstanceFromEnvironment('qualification'),
      /requires surface mode/u,
    )
  })
  withHandoffEnvironment({ SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID: 'not-a-uuid' }, () => {
    assert.throws(() => expectedHostInstanceFromEnvironment('surface'), /Host instance UUID/u)
  })
  withHandoffEnvironment({ SPLIT_PROCESS_CLIENT_REEXEC_PROBE: '1' }, () => {
    assert.doesNotThrow(() => assertHandoffSignalExclusivity('surface', undefined))
    assert.throws(() => assertHandoffSignalExclusivity('qualification', undefined), /requires surface mode/u)
  })
  for (const [name, value] of [
    ['SPLIT_PROCESS_CLIENT_HMR_PROBE', '1'],
    ['SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF', '1'],
  ] as const) {
    withHandoffEnvironment({ SPLIT_PROCESS_CLIENT_REEXEC_PROBE: '1', [name]: value }, () => {
      assert.throws(
        () => assertHandoffSignalExclusivity('surface', undefined),
        /mutually exclusive with the HMR\/private-RPC SIGUSR2 modes/u,
      )
    })
  }
  withHandoffEnvironment({
    SPLIT_PROCESS_CLIENT_REEXEC_PROBE: '1',
    SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID: REEXEC_HOST_INSTANCE,
  }, () => {
    assert.throws(
      () => assertHandoffSignalExclusivity('surface', REEXEC_HOST_INSTANCE),
      /reexec probe and the handoff expectation are mutually exclusive/u,
    )
  })
  withHandoffEnvironment({
    SPLIT_PROCESS_CLIENT_HMR_PROBE: '1',
    SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID: REEXEC_HOST_INSTANCE,
  }, () => {
    assert.throws(
      () => assertHandoffSignalExclusivity('surface', REEXEC_HOST_INSTANCE),
      /may not inherit another SIGUSR2 qualification mode/u,
    )
  })
})

test('the authenticated Host publication decides the Client shell literal dialect', () => {
  assert.equal(hostShellPathLiteralDialectOf({ kind: 'local', record: { schema: 3 } as never }), 'powershell', 'the Windows schema-3 Host owns the PowerShell literal grammar')
  assert.equal(hostShellPathLiteralDialectOf({ kind: 'local', record: { schema: 2 } as never }), 'bash', 'the macOS schema-2 Host keeps Bash')
  assert.equal(hostShellPathLiteralDialectOf({ kind: 'local', record: { schema: 1 } as never }), 'bash', 'the Linux schema-1 Host keeps Bash')
})


test('official Computer Use provisioning preserves a symlinked USER patch and is idempotent', async t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-cua-provision-')
  const supported = process.platform === 'darwin' || process.platform === 'win32'
  // The real official packages are the checkout's locked devDependencies.
  // On unsupported platforms, provisioning must not even resolve the anchor.
  const anchor = supported
    ? fileURLToPath(new URL('../../package.json', import.meta.url))
    : join(root, 'unused-installation', 'package.json')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'fixture-profile', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }))
  const target = join(root, 'user.patch.yml')
  const initial = '# retain USER comment\n- id: ui-cua\n  config:\n    enabled: false\n'
  writeFileSync(target, initial)
  symlinkSync(target, join(profile, 'cordis.patch.yml'))
  await provisionComputerUseProfile(anchor, profile)
  const first = readFileSync(target, 'utf8')
  assert.equal(realpathSync(join(profile, 'cordis.patch.yml')), realpathSync(target))
  if (supported) {
    assert.match(first, /retain USER comment/u)
    assert.match(first, /id: cua-runtime/u)
    assert.match(first, /enabled: false/u)
    assert.equal(statSync(target).mode & 0o777, 0o600, 'provisioned USER patch must be owner-private')
  } else {
    assert.equal(first, initial)
  }
  const inodeAfterFirst = statSync(target).ino
  await provisionComputerUseProfile(anchor, profile)
  assert.equal(readFileSync(target, 'utf8'), first)
  if (supported && process.platform !== 'win32') {
    assert.equal(statSync(target).ino, inodeAfterFirst, 'an already-composed profile must not be rewritten')
  }
})

test('official Computer Use provisioning preserves an existing official composition without rewriting', async t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-cua-provision-official-')
  const supported = process.platform === 'darwin' || process.platform === 'win32'
  const anchor = supported
    ? fileURLToPath(new URL('../../package.json', import.meta.url))
    : join(root, 'unused-installation', 'package.json')
  const profile = join(root, 'profile')
  mkdirSync(profile)
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'fixture-profile',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    dependencies: {},
  }))
  const patchPath = join(profile, 'cordis.patch.yml')
  const initial = supported
    ? `# existing official composition\n${readFileSync(createRequire(anchor).resolve('@deepseek-ai/dsh-web-app/cua.patch.yml'), 'utf8')}`
    : '[]\n'
  writeFileSync(patchPath, initial, { mode: 0o600 })
  const before = readFileSync(patchPath, 'utf8')
  const inodeBefore = statSync(patchPath).ino
  await provisionComputerUseProfile(anchor, profile)
  assert.equal(readFileSync(patchPath, 'utf8'), before,
    supported ? 'an existing official composition must not be rewritten' : 'unsupported platforms must leave the profile patch untouched')
  if (process.platform !== 'win32') assert.equal(statSync(patchPath).ino, inodeBefore)
})

test('official Computer Use provisioning refuses partial or ambiguous declarations without writing', async t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-cua-provision-refusal-')
  const supported = process.platform === 'darwin' || process.platform === 'win32'
  const anchor = supported
    ? fileURLToPath(new URL('../../package.json', import.meta.url))
    : join(root, 'unused-installation', 'package.json')
  for (const [label, patchText] of [
    ['partial', "- insert:\n    - id: ui-cua\n      name: '@deepseek-ai/dsh-cua'\n"],
    ['ambiguous', "- insert:\n    - id: ui-cua\n      name: '@xmoon76/not-cua'\n    - id: cua-runtime\n      name: '@deepseek-ai/dsh-cua/runtime-group'\n      config: []\n"],
  ] as const) {
    const profile = join(root, label)
    mkdirSync(profile)
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      name: 'fixture-profile',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
      dependencies: {},
    }))
    const patchPath = join(profile, 'cordis.patch.yml')
    writeFileSync(patchPath, patchText, { mode: 0o600 })
    const before = readFileSync(patchPath, 'utf8')
    const inodeBefore = statSync(patchPath).ino
    if (supported) {
      await assert.rejects(provisionComputerUseProfile(anchor, profile), /incomplete or ambiguous/u,
        `${label}: incomplete or ambiguous Computer Use declarations must be refused`)
    } else {
      await provisionComputerUseProfile(anchor, profile)
    }
    assert.equal(readFileSync(patchPath, 'utf8'), before,
      supported ? `${label}: refusal must preserve the original bytes` : `${label}: unsupported platforms must leave the profile patch untouched`)
    assert.equal(statSync(patchPath).mode & 0o777, 0o600)
    if (process.platform !== 'win32') assert.equal(statSync(patchPath).ino, inodeBefore)
  }
})

test('official Computer Use provisioning serializes with a concurrent official profile writer', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-cua-provision-lock-')
  const supported = process.platform === 'darwin' || process.platform === 'win32'
  const anchor = supported
    ? fileURLToPath(new URL('../../package.json', import.meta.url))
    : join(root, 'unused-installation', 'package.json')
  // Warm the official module cache so the lock-contention observation below is
  // about the profile lock, not first-import latency.
  const warm = join(root, 'warm')
  mkdirSync(warm)
  writeFileSync(join(warm, 'package.json'), JSON.stringify({
    name: 'fixture-profile',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    dependencies: {},
  }))
  writeFileSync(join(warm, 'cordis.patch.yml'), '[]\n', { mode: 0o600 })
  await provisionComputerUseProfile(anchor, warm)

  const profile = join(root, 'profile')
  mkdirSync(profile)
  const manifestPath = join(profile, 'package.json')
  writeFileSync(manifestPath, JSON.stringify({
    name: 'fixture-profile',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    dependencies: {},
  }))
  const patchPath = join(profile, 'cordis.patch.yml')
  writeFileSync(patchPath, '[]\n', { mode: 0o600 })
  const before = readFileSync(patchPath, 'utf8')
  const inodeBefore = statSync(patchPath).ino
  if (!supported) {
    await provisionComputerUseProfile(anchor, profile)
    assert.equal(readFileSync(patchPath, 'utf8'), before, 'unsupported platforms must leave the profile patch untouched')
    if (process.platform !== 'win32') assert.equal(statSync(patchPath).ino, inodeBefore)
    return
  }
  const acquired = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  life.defer(() => release.resolve())
  const writer = withFileLock(manifestPath, async () => {
    try {
      await writeFileAtomic(patchPath, '# concurrent official writer\n[]\n', { mode: 0o600 })
    } catch (error) {
      acquired.reject(error)
      throw error
    }
    acquired.resolve()
    await release.promise
  })
  let provisioning: Promise<void> | undefined
  try {
    await acquired.promise
    provisioning = provisionComputerUseProfile(anchor, profile)
    // Negative fact: with the shared profile lock the warm provisioner must stay
    // pending while the official writer holds it. The bounded observation window
    // is the contention proof: without the lock, its tiny cached write settles
    // well before the window ends.
    const lockObservationMs = 200
    const settledWhileLocked = await Promise.race([
      provisioning.then(() => true, () => true),
      new Promise<boolean>(resolve => {
        // bounded negative observation window for the shared profile lock contention
        setTimeout(() => resolve(false), lockObservationMs)
      }),
    ])
    assert.equal(settledWhileLocked, false, 'provisioning did not wait for the official profile writer lock')
    assert.equal(readFileSync(patchPath, 'utf8'), '# concurrent official writer\n[]\n',
      'provisioning wrote the patch while another official writer held the lock')
    release.resolve()
    await writer
    await provisioning
    const final = readFileSync(patchPath, 'utf8')
    assert.match(final, /concurrent official writer/u)
    assert.match(final, /id: ui-cua/u)
    assert.match(final, /id: cua-runtime/u)
    assert.equal(statSync(patchPath).mode & 0o777, 0o600)
  } finally {
    release.resolve()
    await Promise.allSettled([writer, ...(provisioning === undefined ? [] : [provisioning])])
  }
})

test('inspectClientReexecTarget reads osc7577ManagedOverlayHandoff strictly and independently of the v1 marker', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-managed-cap-')
  const bothRoot = join(root, 'both')
  writePackage(bothRoot, { programResumeHandoff: true, managedOverlayHandoff: true })
  const both = inspectClientReexecTarget(bothRoot, '0.2.1-rc.4')
  assert.equal(both.programResumeHandoff, true)
  assert.equal(both.programResumeManagedOverlayHandoff, true)

  const missingRoot = join(root, 'missing')
  writePackage(missingRoot)
  const missing = inspectClientReexecTarget(missingRoot, '0.2.1-rc.4')
  assert.equal(missing.programResumeHandoff, false)
  assert.equal(missing.programResumeManagedOverlayHandoff, false)

  const managedOnlyRoot = join(root, 'managed-only')
  writePackage(managedOnlyRoot, { managedOverlayHandoff: true })
  const managedOnly = inspectClientReexecTarget(managedOnlyRoot, '0.2.1-rc.4')
  assert.equal(managedOnly.programResumeHandoff, false)
  assert.equal(managedOnly.programResumeManagedOverlayHandoff, true)

  const wrongRoot = join(root, 'wrong-type')
  writePackage(wrongRoot, { programResumeHandoff: true })
  const manifestPath = join(wrongRoot, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dshPiTuiInternalCapabilities = { osc7577ClientHandoff: 1, osc7577ManagedOverlayHandoff: '1' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const wrong = inspectClientReexecTarget(wrongRoot, '0.2.1-rc.4')
  assert.equal(wrong.programResumeHandoff, true)
  assert.equal(wrong.programResumeManagedOverlayHandoff, false)
})

test('the replacement child environment negotiates v1/v2 independently and never downgrades v2 to v1', t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-managed-env-')
  const intent: ClientReexecIntent = {
    expectedInstanceId: REEXEC_HOST_INSTANCE,
    sessionId: 'session-s',
    dshAnchor: join(root, 'dsh', 'package.json'),
    profile: 'pi-tui',
    dshVersion: '0.2.1-rc.4',
    targetPackageRoot: join(root, 'package'),
    targetEntry: join(root, 'package', 'dist', 'local-client.mjs'),
    targetBuildId: 'b'.repeat(64),
    targetBundleVersion: '0.5.4',
  }
  const v1 = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 1 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
    },
  }
  const managedPath = '/home/user/.config/dsh-pi-ctl/startup-overlays/v1/file.json'
  const v2 = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 2 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
      managedOverlay: { path: managedPath, sha256: 'a'.repeat(64) },
    },
  }
  const source = {
    PATH: '/bin',
    [PROGRAM_RESUME_TOKEN_ENV]: 'stale-token',
    [PROGRAM_RESUME_HANDOFF_ENV]: '{"stale":true}',
    [PROGRAM_RESUME_HANDOFF_V2_ENV]: '{"stale":true}',
  }

  const v1ToV1 = createClientReexecChildEnvironment({ ...intent, targetProgramResumeHandoff: true }, source, v1)
  assert.equal(v1ToV1[PROGRAM_RESUME_TOKEN_ENV], v1.token)
  assert.deepEqual(decodeProgramResumeHandoff(v1ToV1[PROGRAM_RESUME_HANDOFF_ENV] as string), v1.facts)
  assert.equal(v1ToV1[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)

  const v1ToV2 = createClientReexecChildEnvironment({
    ...intent,
    targetProgramResumeHandoff: true,
    targetProgramResumeManagedOverlayHandoff: true,
  }, source, v1)
  assert.equal(v1ToV2[PROGRAM_RESUME_TOKEN_ENV], v1.token)
  assert.deepEqual(decodeProgramResumeHandoff(v1ToV2[PROGRAM_RESUME_HANDOFF_ENV] as string), v1.facts,
    'a v1 capability still uses the v1 channel against a v2-capable target')
  assert.equal(v1ToV2[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)

  const v2ToV2 = createClientReexecChildEnvironment({
    ...intent,
    targetProgramResumeHandoff: true,
    targetProgramResumeManagedOverlayHandoff: true,
  }, source, v2)
  assert.equal(v2ToV2[PROGRAM_RESUME_TOKEN_ENV], v2.token)
  assert.equal(v2ToV2[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.deepEqual(decodeProgramResumeHandoff(v2ToV2[PROGRAM_RESUME_HANDOFF_V2_ENV] as string), v2.facts)

  const v2ToV1Only = createClientReexecChildEnvironment({
    ...intent,
    targetProgramResumeHandoff: true,
    targetProgramResumeManagedOverlayHandoff: false,
  }, source, v2)
  assert.equal(v2ToV1Only[PROGRAM_RESUME_TOKEN_ENV], undefined)
  assert.equal(v2ToV1Only[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.equal(v2ToV1Only[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined,
    'a v2 capability is never injected as a downgraded v1 handoff')

  const v2ToNone = createClientReexecChildEnvironment({
    ...intent,
    targetProgramResumeHandoff: false,
    targetProgramResumeManagedOverlayHandoff: false,
  }, source, v2)
  assert.equal(v2ToNone[PROGRAM_RESUME_TOKEN_ENV], undefined)
  assert.equal(v2ToNone[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.equal(v2ToNone[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)

  assert.equal(targetSupportsProgramResume({ ...intent, targetProgramResumeHandoff: true }, v1), true)
  assert.equal(targetSupportsProgramResume({ ...intent, targetProgramResumeHandoff: false, targetProgramResumeManagedOverlayHandoff: true }, v1), false)
  assert.equal(targetSupportsProgramResume({ ...intent, targetProgramResumeManagedOverlayHandoff: true }, v2), true)
  assert.equal(targetSupportsProgramResume({ ...intent, targetProgramResumeHandoff: true, targetProgramResumeManagedOverlayHandoff: false }, v2), false,
    'a v2 capability against a v1-only target requires accepted-reload withdrawal, never downgrade')
})

test('finishClientEntryShutdown revalidates the managed-overlay handoff marker before spawning', async t => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-pr3-managed-toctou-')
  const packageRoot = join(root, 'package')
  writePackage(packageRoot, {
    programResumeHandoff: true,
    managedOverlayHandoff: true,
    hostReplacementHandoff: true,
  })
  const target = inspectClientReexecTarget(packageRoot, '0.2.1-rc.4')
  assert.equal(target.programResumeManagedOverlayHandoff, true)
  const intent: ClientReexecIntent = {
    expectedInstanceId: REEXEC_HOST_INSTANCE,
    sessionId: 'session-s',
    dshAnchor: join(root, 'dsh', 'package.json'),
    profile: 'pi-tui',
    dshVersion: '0.2.1-rc.4',
    targetPackageRoot: target.packageRoot,
    targetEntry: target.entry,
    targetBuildId: target.buildId,
    targetBundleVersion: target.bundleVersion,
    targetProgramResumeHandoff: target.programResumeHandoff,
    targetProgramResumeManagedOverlayHandoff: target.programResumeManagedOverlayHandoff,
  }
  const manifestPath = join(packageRoot, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  delete manifest.dshPiTuiInternalCapabilities.osc7577ManagedOverlayHandoff
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const revalidated = inspectClientReexecTarget(packageRoot, '0.2.1-rc.4')
  assert.equal(revalidated.programResumeManagedOverlayHandoff, false)
  assert.equal(revalidated.buildId, target.buildId, 'the capability marker itself does not change the build fingerprint')

  let spawned = 0
  const records: Array<Record<string, unknown>> = []
  const stderr: string[] = []
  const code = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent, teardownSucceeded: true },
    emit: record => { records.push(record) },
    stderr: line => { stderr.push(line) },
    spawnChild: async () => { spawned += 1; return { code: 0, signal: null } },
  })
  assert.equal(code, 1)
  assert.equal(spawned, 0, 'a target that lost the managed-overlay handoff after preflight never spawns')
  assert.equal(records.filter(record => record.m4r === 'handoff-failed' && record.phase === 'target').length, 1)
  assert.match(stderr.join('\n'), /changed between the preflight and the spawn/u)

  const matched = await finishClientEntryShutdown({
    seat: { assertCurrent: () => {}, close: async () => {} },
    reexec: { intent: { ...intent, targetProgramResumeManagedOverlayHandoff: false }, teardownSucceeded: true },
    emit: () => {},
    stderr: () => {},
    spawnChild: async () => ({ code: 0, signal: null }),
  })
  assert.equal(matched, 0, 'matching the revalidated target marker spawns normally')
})

test('automatic Host replacement forwards a v2 managed-overlay handoff only to a managed-capable target', async t => {
  const managedPath = '/home/user/.config/dsh-pi-ctl/startup-overlays/v1/file.json'
  const capability = {
    token: 'automatic-managed-resume-token',
    facts: {
      version: 2 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
      managedOverlay: { path: managedPath, sha256: 'a'.repeat(64) },
    },
  }
  for (const managedCapable of [true, false]) {
    const fixture = automaticRecoveryFixture(t, { managedOverlayHandoff: managedCapable })
    let spawnedEnv: NodeJS.ProcessEnv | undefined
    const code = await finishClientEntryShutdown({
      seat: { assertCurrent: () => {}, close: async () => {} },
      reexec: {
        automatic: fixture.automatic,
        teardownSucceeded: true,
        programResume: capability,
        recovery: { target: fixture.automatic.target },
      },
      emit: () => {},
      stderr: () => {},
      observeReplacementHost: async () => fixture.candidate,
      spawnChild: async (_entry, env) => {
        spawnedEnv = env
        return { code: 0, signal: null }
      },
    })
    assert.equal(code, 0)
    if (managedCapable) {
      assert.equal(spawnedEnv?.[PROGRAM_RESUME_TOKEN_ENV], capability.token)
      assert.equal(spawnedEnv?.[PROGRAM_RESUME_HANDOFF_ENV], undefined)
      assert.deepEqual(
        decodeProgramResumeHandoff(spawnedEnv?.[PROGRAM_RESUME_HANDOFF_V2_ENV] as string, 2),
        capability.facts,
      )
    } else {
      assert.equal(spawnedEnv?.[PROGRAM_RESUME_TOKEN_ENV], undefined,
        'a v2 capability is dropped instead of downgraded to a v1 handoff')
      assert.equal(spawnedEnv?.[PROGRAM_RESUME_HANDOFF_ENV], undefined)
      assert.equal(spawnedEnv?.[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)
    }
  }
})

test('an accepted reload retires the supervisor record instead of downgrading a v2 handoff to v1', () => {
  const baseIntent: ClientReexecIntent = {
    expectedInstanceId: REEXEC_HOST_INSTANCE,
    sessionId: 'session-s',
    dshAnchor: '/dsh/package.json',
    profile: 'pi-tui',
    dshVersion: '0.2.1-rc.4',
    targetPackageRoot: '/pkg',
    targetEntry: '/pkg/dist/local-client.mjs',
    targetBuildId: 'b'.repeat(64),
    targetBundleVersion: '0.5.4',
  }
  const factsBase = {
    ownerPid: 4242,
    home: '/home/user/.dsh',
    profile: 'pi-tui',
    backend: 'daemon' as const,
    cwd: '/home/user/project',
    nodePath: '/usr/local/bin/node',
    cliPath: '/opt/dsh/lib/bin.js',
  }
  const v1 = { token: 'dummy-token-replace-me', facts: { version: 1 as const, ...factsBase } }
  const v2 = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 2 as const,
      ...factsBase,
      managedOverlay: {
        path: '/home/user/.config/dsh-pi-ctl/startup-overlays/v1/file.json',
        sha256: 'a'.repeat(64),
      },
    },
  }
  let clears = 0
  const handle = (capability: typeof v1 | typeof v2 | undefined) => ({
    forReexec: () => capability,
    unsupportedReloadAccepted: () => { clears += 1 },
  })
  applyAcceptedReloadProgramResume({
    ...baseIntent,
    targetProgramResumeHandoff: true,
    targetProgramResumeManagedOverlayHandoff: false,
  }, handle(v2))
  assert.equal(clears, 1, 'a v2 capability against a v1-only accepted target clears the old record')

  clears = 0
  applyAcceptedReloadProgramResume({
    ...baseIntent,
    targetProgramResumeHandoff: true,
    targetProgramResumeManagedOverlayHandoff: true,
  }, handle(v2))
  assert.equal(clears, 0, 'a v2 capability against a v2-capable accepted target keeps the record')

  clears = 0
  applyAcceptedReloadProgramResume({ ...baseIntent, targetProgramResumeHandoff: true }, handle(v1))
  assert.equal(clears, 0, 'a v1 capability against a v1 accepted target keeps the record')

  clears = 0
  applyAcceptedReloadProgramResume({
    ...baseIntent,
    targetProgramResumeHandoff: false,
    targetProgramResumeManagedOverlayHandoff: true,
  }, handle(v1))
  assert.equal(clears, 1, 'a v1 capability against a target without the v1 handoff clears the record')

  clears = 0
  applyAcceptedReloadProgramResume({ ...baseIntent, targetProgramResumeHandoff: true }, handle(undefined))
  assert.equal(clears, 0, 'a withdrawal handle keeps the record for a v1-capable accepted target')
  applyAcceptedReloadProgramResume({ ...baseIntent, targetProgramResumeHandoff: false }, handle(undefined))
  assert.equal(clears, 1, 'a withdrawal handle clears when the accepted target cannot consume the record')
})

test('the production accepted-reload hook commits recovery facts and clears an incompatible v2 record', () => {
  const sessionId = `session-${'c'.repeat(32)}`
  const capabilityV2 = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 2 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
      managedOverlay: {
        path: '/home/user/.config/dsh-pi-ctl/startup-overlays/v1/file.json',
        sha256: 'a'.repeat(64),
      },
    },
  }
  const acceptedBase: ClientReexecIntent = {
    expectedInstanceId: REEXEC_HOST_INSTANCE,
    sessionId,
    dshAnchor: '/dsh/package.json',
    profile: 'pi-tui',
    dshVersion: '0.2.1-rc.4',
    targetPackageRoot: '/pkg',
    targetEntry: '/pkg/dist/local-client.mjs',
    targetBuildId: 'b'.repeat(64),
    targetBundleVersion: '0.5.4',
    targetProgramResumeHandoff: true,
    targetProgramResumeManagedOverlayHandoff: false,
  }
  const held: string[] = []
  let acceptedIntent: ClientReexecIntent | undefined
  let acceptedRecovery: { readonly target: { readonly kind: string; readonly title?: string } } | undefined
  let clears = 0
  const hook = createClientReexecAcceptedHandler({
    captureRecoveryOnce: () => ({
      target: { kind: 'committed', sessionId, title: 'Saved title' },
      tspRendererActive: false,
    }),
    holdSessionForHandoff: id => {
      held.push(id)
      return true
    },
    accept: (intent, recovery) => {
      acceptedIntent = intent
      acceptedRecovery = recovery
    },
    programResumeHandle: {
      forReexec: () => capabilityV2,
      unsupportedReloadAccepted: () => { clears += 1 },
    },
  })
  hook(acceptedBase)
  assert.deepEqual(held, [sessionId], 'the accepted hook holds the main-view claim first')
  assert.equal(acceptedIntent, acceptedBase)
  assert.equal(acceptedRecovery?.target.kind, 'committed')
  assert.equal(acceptedRecovery?.target.title, 'Saved title')
  assert.equal(clears, 1, 'a v2 record against a v1-only accepted target is cleared')

  const failing = createClientReexecAcceptedHandler({
    captureRecoveryOnce: () => undefined,
    holdSessionForHandoff: () => false,
    accept: () => { throw new Error('must not accept after a lost claim') },
    programResumeHandle: {
      forReexec: () => capabilityV2,
      unsupportedReloadAccepted: () => { clears += 1 },
    },
  })
  assert.throws(() => failing(acceptedBase), /open Session claim disappeared/u)
  assert.equal(clears, 1, 'a failed claim check neither accepts nor clears')
})
