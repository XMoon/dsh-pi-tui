import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, test, vi, type TestContext } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  buildHostInstanceRecord,
  readHostProcessIdentity,
  writeLocalRecord,
  type LocalInstanceRecord,
} from '../../../src/app/remote-process/local-discovery.ts'
import {
  LOCAL_PROTOCOL,
  inspectInstalledProfileScope as inspectScope,
  readInstalledDshVersion,
  scopeFromInstalledProfile,
} from '../../../src/app/remote-process/local-scope.ts'
// @ts-expect-error -- the architecture gate is an untyped .mjs script.
import { parseImportSpecifiers, resolveRelativeImport, staticImportCandidates } from '../../../scripts/application-architecture-gate.mjs'
import { testLifecycle } from '../../support/temp-lifecycle.ts'
import { installDarwinKoffiFixture } from '../../support/darwin-koffi-fixture.ts'
import {
  companionTeardownTimeout,
  isCompanionTeardownTimeout,
} from '../../../src/app/companion/teardown-deadline.ts'

vi.mock('../../../src/app/bootstrap.ts', () => {
  throw new Error('bootstrap module loaded before authentication')
})

const mocked = vi.hoisted(() => ({
  authIdentity: undefined as ((record: LocalInstanceRecord) => LocalInstanceRecord) | undefined,
  startTransport: undefined as
    | ((context: Context, options: {
        readonly signal?: AbortSignal
        readonly onFatal?: (error: unknown) => void
      }) => Promise<unknown>)
    | undefined,
}))

vi.mock('../../../src/app/remote-process/local-discovery.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/app/remote-process/local-discovery.ts')>()
  return {
    ...actual,
    authenticateLocalHost: async (record: LocalInstanceRecord, scope: unknown, signal?: AbortSignal, dshAnchor?: string) => {
      if (mocked.authIdentity !== undefined) {
        return { record, cookie: 'fake-cookie', identity: mocked.authIdentity(record) }
      }
      return await actual.authenticateLocalHost(record, scope as never, signal, dshAnchor)
    },
  }
})

vi.mock('../../../src/app/remote-process/local-transport.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/app/remote-process/local-transport.ts')>()
  return {
    ...actual,
    startLocalTransport: async (context: Context, options: {
      readonly signal?: AbortSignal
      readonly onFatal?: (error: unknown) => void
    }) => {
      if (mocked.startTransport !== undefined) return await mocked.startTransport(context, options)
      return await actual.startLocalTransport(context, options as never)
    },
  }
})

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const moduleAnchor = realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller/package.json'))

let kernelAnchor = ''
beforeAll(() => {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    let cleanup: (() => void | Promise<void>) | undefined
    const root = installDarwinKoffiFixture({ after: dispose => { cleanup = dispose } })
    kernelAnchor = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    return cleanup
  }
  return () => {}
})
afterEach(() => {
  mocked.authIdentity = undefined
  mocked.startTransport = undefined
})

interface Fixture {
  readonly dshHome: string
  readonly profileDir: string
  readonly packageRoot: string
}

function fixture(t: TestContext): Fixture {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-companion-entry-')
  const dshHome = join(root, 'dsh-home')
  const profileDir = join(root, 'profile')
  const packageRoot = join(root, 'package')
  mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true, mode: 0o700 })
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.7.0' })}\n`)
  writeFileSync(join(packageRoot, 'dist', 'index.mjs'), 'export const value = 1\n')
  return { dshHome, profileDir, packageRoot }
}

function payloadFor(f: Fixture, hostInstanceId: string, target: Record<string, unknown> = {
  kind: 'terminal',
  sessionId: 'session-1',
  terminalId: 'terminal-1',
}) {
  return {
    v: 1 as const,
    dshAnchor: anchorFor(f),
    dshHome: f.dshHome,
    profile: 'pi-tui',
    hostInstanceId,
    target: target as never,
  }
}

function anchorFor(f: Fixture): string {
  return process.platform === 'linux' ? join(f.packageRoot, 'package.json') : kernelAnchor
}

function recordFor(
  scope: { scopeId: string; profileRealpath: string; bundleVersion: string; dshVersion: string; buildId: string },
  instanceId: string,
  hostPid: number,
  overrides: Record<string, unknown> = {},
): LocalInstanceRecord {
  const shared = {
    scopeId: scope.scopeId,
    profileRealpath: scope.profileRealpath,
    instanceId,
    hostPid,
    origin: 'http://127.0.0.1:41001',
    protocol: LOCAL_PROTOCOL as typeof LOCAL_PROTOCOL,
    bundleVersion: scope.bundleVersion,
    dshVersion: scope.dshVersion,
    buildId: scope.buildId,
    ...overrides,
  }
  if (process.platform === 'linux') {
    return { schema: 1, ...shared, hostStarttime: '12345' }
  }
  if (process.platform === 'win32') {
    return {
      schema: 3,
      ...shared,
      hostKernelIdentity: { platform: 'win32', pid: hostPid, ownerSid: 'S-1-5-21-1', creationFiletime: '1' },
    }
  }
  return {
    schema: 2,
    ...shared,
    hostKernelIdentity: {
      platform: 'darwin',
      pid: hostPid,
      bootUUID: 'B24345D0-493C-461C-AB45-C3E6F55A40B5',
      uniqueId: '1',
      parentUniqueId: '2',
      processUUID: 'a'.repeat(32),
      startSec: '100',
      startUsec: '1',
      ppid: 1,
      pgid: hostPid,
      sid: hostPid,
      uid: 0,
      state: 0,
    },
  }
}

function writeLiveRecord(f: Fixture, instanceId: string): void {
  const scope = scopeFromInstalledProfile({
    dshHome: f.dshHome,
    profileDir: f.profileDir,
    packageRoot: f.packageRoot,
    dshVersion: readInstalledDshVersion(anchorFor(f)),
  })
  const identity = readHostProcessIdentity(process.pid)
  const record = buildHostInstanceRecord({
    scopeId: scope.scopeId,
    profileRealpath: scope.profileRealpath,
    instanceId,
    hostPid: process.pid,
    origin: 'http://127.0.0.1:41001',
    protocol: LOCAL_PROTOCOL,
    bundleVersion: scope.bundleVersion,
    dshVersion: scope.dshVersion,
    buildId: scope.buildId,
  }, identity)
  writeLocalRecord(scope, record)
}

function hostModulesSpy(
  f: Fixture,
  calls: string[],
  options: { readonly disposeContext?: () => Promise<void> } = {},
) {
  const hostModules = {
    resolveProfileDir: () => f.profileDir,
    loadProfileDirectory: () => {
      calls.push('loadProfileDirectory')
      return { loaded: true }
    },
    createRuntimeResolution: async () => {
      calls.push('createRuntimeResolution')
      return { resolution: true }
    },
    Context: class {
      readonly fiber = {
        dispose: options.disposeContext ?? (async () => { calls.push('context.dispose') }),
      }
      constructor() {
        calls.push('Context')
      }
      plugin(): Promise<void> {
        calls.push('PluginPackages')
        return Promise.resolve()
      }
    },
    PluginPackages: class {},
    Loader: class Loader {},
  }
  return hostModules as never
}

test('missing local Host record fails closed without creating a scope directory or loading the profile', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const { runCompanionLocalClientEntry } = await import('../../../src/app/remote-process/local-client-entry.ts')
  const payload = payloadFor(f, randomUUID())
  await assert.rejects(
    () => runCompanionLocalClientEntry(payload, {
      env: {},
      hostModules: hostModulesSpy(f, calls),
      packageRoot: f.packageRoot,
    }),
    /no local Host record/u,
  )
  assert.deepEqual(calls, [])
  const scope = inspectScope({
    dshHome: f.dshHome,
    profileDir: f.profileDir,
    packageRoot: f.packageRoot,
    dshVersion: readInstalledDshVersion(anchorFor(f)),
  }, anchorFor(f))
  assert.equal(existsSync(scope.dir), false, 'read-only discovery must never create the scope directory')
})

test('record.instanceId mismatch fails closed before inspectHostProcess/auth/profile loading', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const scope = scopeFromInstalledProfile({
    dshHome: f.dshHome,
    profileDir: f.profileDir,
    packageRoot: f.packageRoot,
    dshVersion: readInstalledDshVersion(anchorFor(f)),
  })
  const payload = payloadFor(f, randomUUID())
  writeLocalRecord(scope, recordFor(scope, randomUUID(), 999999))
  const { runCompanionLocalClientEntry } = await import('../../../src/app/remote-process/local-client-entry.ts')
  await assert.rejects(
    () => runCompanionLocalClientEntry(payload, {
      env: {},
      hostModules: hostModulesSpy(f, calls),
      packageRoot: f.packageRoot,
    }),
    /local Host instance does not match/u,
  )
  assert.deepEqual(calls, [])
})

test('a dead Host process (inspectHostProcess returns dead) fails closed before authentication/profile loading', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const scope = scopeFromInstalledProfile({
    dshHome: f.dshHome,
    profileDir: f.profileDir,
    packageRoot: f.packageRoot,
    dshVersion: readInstalledDshVersion(anchorFor(f)),
  })
  const instanceId = randomUUID()
  const payload = payloadFor(f, instanceId)
  writeLocalRecord(scope, recordFor(scope, instanceId, 999999))
  const { runCompanionLocalClientEntry } = await import('../../../src/app/remote-process/local-client-entry.ts')
  await assert.rejects(
    () => runCompanionLocalClientEntry(payload, {
      env: {},
      hostModules: hostModulesSpy(f, calls),
      packageRoot: f.packageRoot,
    }),
    /recorded Host process is not alive/u,
  )
  assert.deepEqual(calls, [])
})

test('an authenticated Host identity instance mismatch fails closed before profile loading', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const instanceId = randomUUID()
  writeLiveRecord(f, instanceId)
  mocked.authIdentity = record => ({ ...record, instanceId: randomUUID() })
  const payload = payloadFor(f, instanceId)
  const { runCompanionLocalClientEntry } = await import('../../../src/app/remote-process/local-client-entry.ts')
  await assert.rejects(
    () => runCompanionLocalClientEntry(payload, {
      env: {},
      hostModules: hostModulesSpy(f, calls),
      packageRoot: f.packageRoot,
    }),
    /authenticated Host instance does not match/u,
  )
  assert.deepEqual(calls, [])
})

test('runCompanionClientLaunch scrubs inherited identity and writes only one human stderr line on failure', async (t) => {
  const f = fixture(t)
  const env: NodeJS.ProcessEnv = {
    PATH: '/bin',
    HOME: '/home/dev',
    DSH_HOME: '/old/home',
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    DSH_PI_TUI_RENDERER: 'tsp',
    OSC7577_TOKEN: 'secret',
  }
  const payload = {
    v: 1 as const,
    dshAnchor: '/definitely/missing/dsh/package.json',
    dshHome: f.dshHome,
    profile: 'pi-tui',
    hostInstanceId: randomUUID(),
    target: { kind: 'terminal' as const, sessionId: 's', terminalId: 't' },
  }
  const { encodeCompanionLaunchPayload } = await import('../../../src/app/companion/launch-payload.ts')
  const { runCompanionClientLaunch } = await import('../../../src/app/remote-process/local-client-entry.ts')
  let stderr = ''
  const code = await runCompanionClientLaunch(encodeCompanionLaunchPayload(payload), {
    env,
    stderr: { write: (text: string) => { stderr += text } },
  })
  assert.equal(code, 1)
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/dev', DSH_HOME: f.dshHome })
  assert.equal(stderr.split('\n').filter(Boolean).length, 1)
  assert.match(stderr, /^companion client failed: /u)
  assert.equal(stderr.includes('"m4a0"'), false)
  assert.equal(stderr.includes('{'), false)
})

class FakeStdin {
  paused = 0
  private readonly listeners = new Map<string, Set<() => void>>()
  on(event: 'end' | 'close', listener: () => void): unknown {
    let set = this.listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return this
  }
  off(event: 'end' | 'close', listener: () => void): unknown {
    this.listeners.get(event)?.delete(listener)
    return this
  }
  emit(event: 'end' | 'close'): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener()
  }
  listenerCount(): number {
    let count = 0
    for (const set of this.listeners.values()) count += set.size
    return count
  }
  pause(): void { this.paused += 1 }
}

function fakeTransport(calls: string[], onDispose?: () => void | Promise<void>) {
  return {
    connection: {
      generation: {
        getSnapshot: () => undefined,
        subscribe: () => () => {},
      },
    },
    status: () => ({ transport: 'connected', activeWrappers: 0, liveSockets: 0 }),
    authenticatedFetch: async () => { throw new Error('unused') },
    dropWebSocketsForQualification: () => {},
    dispose: async () => {
      calls.push('transport.dispose')
      await onDispose?.()
    },
  } as unknown as import('../../../src/app/remote-process/local-transport.ts').LocalClientTransport
}

function sessionContext(
  calls: string[],
  options: {
    readonly missingRemote?: boolean
    readonly missingJobs?: boolean
    readonly companionPanel?: boolean | 'missing'
  } = {},
): Context {
  const services = new Map<string, unknown>()
  const plugin = (): Promise<void> & { dispose(): Promise<void> } => {
    calls.push('plugin')
    if (options.missingJobs !== true) services.set('jobs', {})
    return Object.assign(Promise.resolve(), {
      dispose: async () => { calls.push('jobsFiber.dispose') },
    })
  }
  const remote: Record<string, unknown> = {
    $mount: async (contribution?: { readonly descriptors: ReadonlyArray<{ readonly method: string }> }) => {
      calls.push('mount')
      if (options.companionPanel !== undefined && contribution !== undefined) {
        calls.push(`mounted:${contribution.descriptors.map(descriptor => descriptor.method).join(',')}`)
        if (options.companionPanel === true) remote.piTuiCompanionPanel = { fake: true }
      }
      return async () => { calls.push('contrib.dispose') }
    },
    terminal: undefined,
  }
  services.set('remote', remote)
  if (options.missingRemote === true) services.delete('remote')
  return {
    get: (name: string) => services.get(name),
    plugin,
    fiber: { dispose: async () => { calls.push('context.dispose') } },
  } as unknown as Context
}

function baseSessionOptions(
  f: Fixture,
  target: Record<string, unknown>,
  calls: string[],
  stdin: FakeStdin,
  loadBootstrapModule: () => Promise<unknown>,
) {
  return {
    payload: {
      v: 1 as const,
      dshAnchor: moduleAnchor,
      dshHome: f.dshHome,
      profile: 'pi-tui',
      hostInstanceId: 'host-1',
      target: target as never,
    },
    host: {} as never,
    scope: {} as never,
    context: sessionContext(calls),
    diag: {
      debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
    },
    startupAbort: new AbortController(),
    loadBootstrapModule: loadBootstrapModule as never,
    stdin,
  }
}

test('a terminal companion session mounts only terminal, lazily loads the host, and tears down in reverse order', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const options = baseSessionOptions(f, {
    kind: 'terminal',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
  }, calls, stdin, async () => {
    calls.push('bootstrap.load')
    return {
      runCompanionTerminalHost: async (hostOptions: { readonly signal?: AbortSignal }) => {
        calls.push('host.run')
        assert.ok(hostOptions.signal instanceof AbortSignal)
        return 0
      },
      runCompanionJobHost: async () => { throw new Error('job host must not run') },
    }
  })
  const { RemoteTerminalPort } = await import('../../../src/runtime/remote/terminal-remote.ts')
  const originalDispose = RemoteTerminalPort.prototype.dispose
  RemoteTerminalPort.prototype.dispose = function dispose(this: InstanceType<typeof RemoteTerminalPort>) {
    calls.push('port.dispose')
    return originalDispose.call(this)
  }
  try {
    const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
    const code = await runCompanionClientSession(options)
    assert.equal(code, 0)
    assert.deepEqual(calls, [
      'transport.start',
      'mount',
      'bootstrap.load',
      'host.run',
      'port.dispose',
      'contrib.dispose',
      'transport.dispose',
    ])
    assert.equal(calls.includes('context.dispose'), false, 'the caller owns Context disposal')
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.listenerCount(), 0)
  } finally {
    RemoteTerminalPort.prototype.dispose = originalDispose
  }
})

test('a job companion session mounts jobs, disposes jobsFiber before contributions and transport', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const options = baseSessionOptions(f, {
    kind: 'job',
    sessionId: 'session-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'bash · build', status: 'running' },
    theme: 'light',
  }, calls, stdin, async () => {
    calls.push('bootstrap.load')
    return {
      runCompanionTerminalHost: async () => { throw new Error('terminal host must not run') },
      runCompanionJobHost: async (hostOptions: {
        readonly sessionId: string
        readonly jobId: string
        readonly theme?: string
        readonly signal?: AbortSignal
        readonly jobObservation: unknown
      }) => {
        calls.push('host.run')
        assert.equal(hostOptions.sessionId, 'session-1')
        assert.equal(hostOptions.jobId, 'job-1')
        assert.equal(hostOptions.theme, 'light')
        assert.ok(hostOptions.jobObservation instanceof Object)
        assert.ok(hostOptions.signal instanceof AbortSignal)
        return 0
      },
    }
  })
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  const code = await runCompanionClientSession(options)
  assert.equal(code, 0)
  assert.deepEqual(calls, [
    'transport.start',
    'mount',
    'plugin',
    'bootstrap.load',
    'host.run',
    'jobsFiber.dispose',
    'contrib.dispose',
    'transport.dispose',
  ])
  assert.equal(calls.includes('context.dispose'), false)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a missing context.get("remote") fails closed and still releases transport and listeners', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  let bootstrapLoaded = 0
  const options = {
    ...baseSessionOptions(f, { kind: 'terminal', sessionId: 'session-1', terminalId: 'terminal-1' }, calls, stdin, async () => {
      bootstrapLoaded += 1
      return {}
    }),
    context: sessionContext(calls, { missingRemote: true }),
  }
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  await assert.rejects(() => runCompanionClientSession(options as never), /Client Remote service is not installed/u)
  assert.equal(bootstrapLoaded, 0)
  assert.deepEqual(calls, ['transport.start', 'transport.dispose'])
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a missing official Jobs Client service fails closed after mounting and still tears down', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const options = {
    ...baseSessionOptions(f, { kind: 'job', sessionId: 'session-1', jobId: 'job-1' }, calls, stdin, async () => {
      calls.push('bootstrap.load')
      return {}
    }),
    context: sessionContext(calls, { missingJobs: true }),
  }
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  await assert.rejects(() => runCompanionClientSession(options as never), /Jobs Client did not install/u)
  assert.equal(calls.includes('bootstrap.load'), false)
  assert.deepEqual(calls, [
    'transport.start',
    'mount',
    'plugin',
    'jobsFiber.dispose',
    'contrib.dispose',
    'transport.dispose',
  ])
})

test('TTY EOF, SIGTERM and SIGHUP abort the host and run the reverse teardown once', async (t) => {
  const f = fixture(t)
  for (const signal of ['SIGHUP', 'SIGTERM', 'EOF'] as const) {
    const calls: string[] = []
    const stdin = new FakeStdin()
    let started!: () => void
    const hostStarted = new Promise<void>(resolve => { started = resolve })
    mocked.startTransport = async () => {
      calls.push('transport.start')
      return fakeTransport(calls)
    }
    const options = baseSessionOptions(f, { kind: 'terminal', sessionId: 'session-1', terminalId: 'terminal-1' }, calls, stdin, async () => {
      calls.push('bootstrap.load')
      return {
        runCompanionTerminalHost: async (hostOptions: { readonly signal?: AbortSignal }) => {
          calls.push('host.run')
          started()
          return await new Promise<number>(resolve => {
            hostOptions.signal?.addEventListener('abort', () => resolve(0), { once: true })
          })
        },
        runCompanionJobHost: async () => 0,
      }
    })
    const before = new Set(signal === 'EOF' ? [] : process.listeners(signal))
    const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
    const pending = runCompanionClientSession(options)
    await hostStarted
    if (signal === 'EOF') {
      stdin.emit('end')
    } else {
      const added = process.listeners(signal).find(listener => !before.has(listener))
      assert.ok(added, `expected the companion session to register a ${signal} listener`)
      ;(added as () => void)()
    }
    assert.equal(await pending, 0)
    assert.ok(calls.includes('host.run'))
    assert.equal(calls.filter(call => call === 'transport.dispose').length, 1)
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.listenerCount(), 0)
  }
})

test('an aborted transport startup remains a clean cancellation for its own abort reason', async (t) => {
  const f = fixture(t)
  for (const shape of ['reason', 'wrapped-cause'] as const) {
    const calls: string[] = []
    const stdin = new FakeStdin()
    let waiting!: () => void
    const transportWaiting = new Promise<void>(resolve => { waiting = resolve })
    mocked.startTransport = async (_context, options) => {
      calls.push('transport.start')
      waiting()
      await new Promise<void>(resolve => {
        options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      if (shape === 'reason') throw options.signal?.reason
      throw new Error('remote client runtime: aborted before initial readiness', { cause: options.signal?.reason })
    }
    const options = baseSessionOptions(f, {
      kind: 'terminal',
      sessionId: 'session-1',
      terminalId: 'terminal-1',
    }, calls, stdin, async () => {
      throw new Error('bootstrap must not load after the abort')
    })
    const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
    const pending = runCompanionClientSession(options)
    await transportWaiting
    stdin.emit('end')
    assert.equal(await pending, 0, `${shape}: the signal's own abort cascade is a clean cancellation`)
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.listenerCount(), 0)
  }
})

test('a real transport startup failure after host abort is rejected instead of exiting 0', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let waiting!: () => void
  const transportWaiting = new Promise<void>(resolve => { waiting = resolve })
  mocked.startTransport = async (_context, options) => {
    calls.push('transport.start')
    waiting()
    await new Promise<void>(resolve => {
      options.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    throw new Error('companion terminal remote module is corrupt')
  }
  const options = baseSessionOptions(f, {
    kind: 'terminal',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
  }, calls, stdin, async () => {
    throw new Error('bootstrap must not load after the abort')
  })
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  const pending = runCompanionClientSession(options)
  await transportWaiting
  stdin.emit('end')
  await assert.rejects(pending, /companion terminal remote module is corrupt/u)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('an aborted startup still rejects a cleanup failure attached to the abort error', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let waiting!: () => void
  const transportWaiting = new Promise<void>(resolve => { waiting = resolve })
  mocked.startTransport = async (_context, options) => {
    calls.push('transport.start')
    waiting()
    await new Promise<void>(resolve => {
      options.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    throw Object.assign(new Error('local transport: startup unwind cleanup failed'), {
      name: 'AbortError',
      cleanupFailed: true,
    })
  }
  const options = baseSessionOptions(f, {
    kind: 'terminal',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
  }, calls, stdin, async () => {
    throw new Error('bootstrap must not load after the abort')
  })
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  const pending = runCompanionClientSession(options)
  await transportWaiting
  stdin.emit('end')
  await assert.rejects(pending, /startup unwind cleanup failed/u)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a runner failure after host abort is not reclassified as a clean cancellation', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let started!: () => void
  const hostStarted = new Promise<void>(resolve => { started = resolve })
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const options = baseSessionOptions(f, {
    kind: 'terminal',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
  }, calls, stdin, async () => {
    calls.push('bootstrap.load')
    return {
      runCompanionTerminalHost: async (hostOptions: { readonly signal?: AbortSignal }) => {
        calls.push('host.run')
        started()
        await new Promise<void>(resolve => {
          hostOptions.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        throw new Error('terminal screen failed to start')
      },
      runCompanionJobHost: async () => { throw new Error('job host must not run') },
    }
  })
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  const pending = runCompanionClientSession(options)
  await hostStarted
  stdin.emit('end')
  await assert.rejects(pending, /terminal screen failed to start/u)
  assert.equal(calls.filter(call => call === 'transport.dispose').length, 1)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a transport fatal aborts the host, returns exit code 1, and tears down in reverse order', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let transportOptions!: { readonly signal?: AbortSignal; readonly onFatal?: (error: unknown) => void }
  let started!: () => void
  const hostStarted = new Promise<void>(resolve => { started = resolve })
  mocked.startTransport = async (_context, options) => {
    transportOptions = options
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const options = baseSessionOptions(f, { kind: 'terminal', sessionId: 'session-1', terminalId: 'terminal-1' }, calls, stdin, async () => {
    calls.push('bootstrap.load')
    return {
      runCompanionTerminalHost: async (hostOptions: { readonly signal?: AbortSignal }) => {
        calls.push('host.run')
        started()
        return await new Promise<number>(resolve => {
          hostOptions.signal?.addEventListener('abort', () => resolve(0), { once: true })
        })
      },
      runCompanionJobHost: async () => 0,
    }
  })
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  const pending = runCompanionClientSession(options)
  await hostStarted
  transportOptions.onFatal?.(new Error('transport lost'))
  await assert.rejects(pending, error => error instanceof Error && error.message === 'transport lost')
  assert.ok(calls.includes('host.run'))
  assert.equal(calls.filter(call => call === 'transport.dispose').length, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a hung transport teardown rejects at the 10s deadline, removes listeners and carries the timeout marker', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let disposeStarted!: () => void
  const disposeGate = new Promise<void>(resolve => { disposeStarted = resolve })
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls, async () => {
      disposeStarted()
      await new Promise<never>(() => {})
    })
  }
  const options = baseSessionOptions(f, {
    kind: 'terminal',
    sessionId: 'session-1',
    terminalId: 'terminal-1',
  }, calls, stdin, async () => {
    calls.push('bootstrap.load')
    return {
      runCompanionTerminalHost: async () => {
        calls.push('host.run')
        return 0
      },
      runCompanionJobHost: async () => { throw new Error('job host must not run') },
    }
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
    const pending = runCompanionClientSession(options)
    await disposeGate
    let settled = false
    pending.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(9_999)
    assert.equal(settled, false, 'teardown must remain live before the deadline')
    await vi.advanceTimersByTimeAsync(1)
    await assert.rejects(pending, error =>
      isCompanionTeardownTimeout(error)
      && error instanceof Error
      && error.message === 'companion client: teardown deadline exceeded')
    assert.equal(calls.filter(call => call === 'transport.dispose').length, 1)
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.listenerCount(), 0)
    assert.equal(vi.getTimerCount(), 0)
  } finally {
    vi.useRealTimers()
  }
})

test('the companion entry bounds a hung Context disposal at the 10s deadline and marks the timeout', async (t) => {
  const f = fixture(t)
  const instanceId = randomUUID()
  writeLiveRecord(f, instanceId)
  mocked.authIdentity = record => record
  const calls: string[] = []
  let disposeCalls = 0
  let disposeStarted!: () => void
  const disposeGate = new Promise<void>(resolve => { disposeStarted = resolve })
  const hostModules = hostModulesSpy(f, calls, {
    disposeContext: async () => {
      disposeCalls += 1
      disposeStarted()
      await new Promise<never>(() => {})
    },
  })
  const payload = payloadFor(f, instanceId)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { runCompanionLocalClientEntry } = await import('../../../src/app/remote-process/local-client-entry.ts')
    const pending = runCompanionLocalClientEntry(payload, {
      env: {},
      hostModules,
      packageRoot: f.packageRoot,
      runCompanionSession: async () => 0,
    })
    await disposeGate
    let settled = false
    pending.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(9_999)
    assert.equal(settled, false, 'Context disposal must remain live before the deadline')
    await vi.advanceTimersByTimeAsync(1)
    await assert.rejects(pending, error =>
      isCompanionTeardownTimeout(error) && error instanceof Error
      && error.message === 'companion client: teardown deadline exceeded')
    assert.equal(disposeCalls, 1)
    assert.equal(vi.getTimerCount(), 0)
  } finally {
    vi.useRealTimers()
  }
})

test('a session teardown timeout skips an already-hung Context disposal and reaches the force-exit callback', async (t) => {
  const f = fixture(t)
  const instanceId = randomUUID()
  writeLiveRecord(f, instanceId)
  mocked.authIdentity = record => record
  const calls: string[] = []
  let disposeCalls = 0
  const hostModules = hostModulesSpy(f, calls, {
    disposeContext: async () => {
      disposeCalls += 1
      await new Promise<never>(() => {})
    },
  })
  const payload = payloadFor(f, instanceId)
  const timeout = companionTeardownTimeout('companion client: teardown deadline exceeded\nsecond line')
  const { runCompanionLocalClientEntry, runCompanionClientLaunch } = await import('../../../src/app/remote-process/local-client-entry.ts')
  await assert.rejects(
    () => runCompanionLocalClientEntry(payload, {
      env: {},
      hostModules,
      packageRoot: f.packageRoot,
      runCompanionSession: async () => { throw timeout },
    }),
    error => error === timeout && isCompanionTeardownTimeout(error),
  )
  assert.equal(disposeCalls, 0, 'the entry must not await the Context fiber already known to be stuck')

  let stderr = ''
  let forceExitCalls = 0
  const { encodeCompanionLaunchPayload } = await import('../../../src/app/companion/launch-payload.ts')
  const code = await runCompanionClientLaunch(encodeCompanionLaunchPayload(payload), {
    env: {},
    stderr: { write: (text: string) => { stderr += text } },
    deps: {
      hostModules,
      packageRoot: f.packageRoot,
      runCompanionSession: async () => { throw timeout },
    },
    onTeardownTimeout: () => { forceExitCalls += 1 },
  })
  assert.equal(code, 1)
  assert.equal(forceExitCalls, 1)
  assert.equal(stderr.split('\n').filter(Boolean).length, 1)
  assert.match(stderr, /^companion client failed: companion client: teardown deadline exceeded second line\n$/u)
  assert.equal(disposeCalls, 0)
})

test('companion-client-entry stays free of client-runtime and interaction-delivery imports', () => {
  const files = new Set<string>()
  const queue = [join(ROOT, 'src/app/remote-process/companion-client-entry.ts')]
  while (queue.length > 0) {
    const file = queue.pop()!
    const rel = relative(ROOT, file).split('\\').join('/')
    if (files.has(rel)) continue
    files.add(rel)
    const source = readFileSync(file, 'utf8')
    for (const edge of (parseImportSpecifiers(source, rel) as Array<{ specifier: string; moduleTypeOnly?: boolean }>)
      .filter(item => !item.moduleTypeOnly)) {
      const target = resolveRelativeImport(rel, edge.specifier)
      if (target === undefined) continue
      const resolved = [...staticImportCandidates(target), target]
        .map(candidate => join(ROOT, candidate))
        .find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      if (resolved !== undefined) queue.push(resolved)
    }
  }
  assert.equal(files.has('src/app/remote/client-runtime.ts'), false)
  assert.equal(files.has('src/app/remote-process/client-interaction-delivery.ts'), false)
  assert.equal(files.has('src/app/bootstrap.ts'), false)
  assert.equal(files.has('src/app/remote-process/client-bootstrap.ts'), false)
  assert.equal(files.has('src/runtime/remote/pi-tui-session-allocation-contract.ts'), false)
  assert.equal(files.has('src/runtime/remote/pi-tui-remote-contribution.ts'), false,
    'the companion entry mounts only the minimal panel contract, never the full roster')
  assert.equal(
    [...files].filter(rel => rel.endsWith('.ts')).some(rel =>
      /\.piTuiSessionAllocation\b|pi-tui-session-allocation-contract/u.test(readFileSync(join(ROOT, rel), 'utf8'))),
    false,
    'the companion static closure never imports or calls piTuiSessionAllocation',
  )
})

test('a plugin-panel companion session mounts only the minimal contract contribution and runs the panel host', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const channelId = '0123456789abcdef0123456789abcdef'
  const options = {
    ...baseSessionOptions(f, {
      kind: 'plugin-panel',
      channelId,
      panelId: 'ext:acme/release-notes',
      title: 'Release notes',
      slotClass: 'interactive',
      theme: 'light',
    }, calls, stdin, async () => {
      calls.push('bootstrap.load')
      return {
        runCompanionPluginPanelHost: async (hostOptions: {
          readonly channelId: string
          readonly panelId: string
          readonly title: string
          readonly slotClass: string
          readonly theme?: string
          readonly capability: unknown
          readonly signal?: AbortSignal
        }) => {
          calls.push('host.run')
          assert.equal(hostOptions.channelId, channelId)
          assert.equal(hostOptions.panelId, 'ext:acme/release-notes')
          assert.equal(hostOptions.title, 'Release notes')
          assert.equal(hostOptions.slotClass, 'interactive')
          assert.equal(hostOptions.theme, 'light')
          assert.deepEqual(hostOptions.capability, { fake: true })
          assert.ok(hostOptions.signal instanceof AbortSignal)
          return 0
        },
        runCompanionJobHost: async () => { throw new Error('job host must not run') },
        runCompanionTerminalHost: async () => { throw new Error('terminal host must not run') },
      }
    }),
    context: sessionContext(calls, { companionPanel: true }),
  }
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  assert.equal(await runCompanionClientSession(options as never), 0)
  assert.deepEqual(calls, [
    'transport.start',
    'mount',
    'mounted:attachCompanion,sendInput,closeChannel',
    'bootstrap.load',
    'host.run',
    'contrib.dispose',
    'transport.dispose',
  ])
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a plugin-panel companion session fails closed when the mounted namespace is absent and still tears down', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let bootstrapLoaded = 0
  mocked.startTransport = async () => {
    calls.push('transport.start')
    return fakeTransport(calls)
  }
  const options = {
    ...baseSessionOptions(f, {
      kind: 'plugin-panel',
      channelId: '0123456789abcdef0123456789abcdef',
      panelId: 'ext:acme/release-notes',
      title: 'Release notes',
      slotClass: 'readonly-inspector',
    }, calls, stdin, async () => {
      bootstrapLoaded += 1
      return {}
    }),
    context: sessionContext(calls, { companionPanel: 'missing' }),
  }
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  await assert.rejects(
    () => runCompanionClientSession(options as never),
    /private companion panel service did not mount/u,
  )
  assert.equal(bootstrapLoaded, 0)
  assert.deepEqual(calls, [
    'transport.start',
    'mount',
    'mounted:attachCompanion,sendInput,closeChannel',
    'contrib.dispose',
    'transport.dispose',
  ])
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a subagent companion session branches before its signal listeners and rejects a non-TTY with one stderr line', async (t) => {
  const f = fixture(t)
  const calls: string[] = []
  const stdin = new FakeStdin()
  let stderr = ''
  const before = {
    sigterm: process.listeners('SIGTERM').length,
    sigint: process.listeners('SIGINT').length,
    sighup: process.listeners('SIGHUP').length,
  }
  const options = {
    ...baseSessionOptions(f, {
      kind: 'subagent',
      parentSessionId: 'parent-1',
      childSessionId: 'child-1',
      mode: 'continuable',
      depth: 1,
    }, calls, stdin, async () => {
      calls.push('bootstrap.load')
      return {} as never
    }),
    stderr: { write: (text: string) => { stderr += text } },
  }
  const { runCompanionClientSession } = await import('../../../src/app/remote-process/companion-client-entry.ts')
  const code = await runCompanionClientSession(options as never)
  assert.equal(code, 1)
  assert.equal(stderr, 'companion subagent view requires an interactive TTY\n')
  assert.deepEqual(calls, [], 'the non-TTY guard runs before transport or profile work')
  assert.equal(stdin.listenerCount(), 0)
  assert.equal(process.listeners('SIGTERM').length, before.sigterm)
  assert.equal(process.listeners('SIGINT').length, before.sigint)
  assert.equal(process.listeners('SIGHUP').length, before.sighup)
})

test('the companion entry forwards profileDir and Loader into the subagent session runner', async (t) => {
  const f = fixture(t)
  const instanceId = randomUUID()
  writeLiveRecord(f, instanceId)
  mocked.authIdentity = record => record
  let received: Record<string, unknown> | undefined
  const { runCompanionLocalClientEntry } = await import('../../../src/app/remote-process/local-client-entry.ts')
  const code = await runCompanionLocalClientEntry(payloadFor(f, instanceId, {
    kind: 'subagent',
    parentSessionId: 'parent-1',
    childSessionId: 'child-1',
    mode: 'continuable',
    depth: 1,
  }), {
    env: {},
    hostModules: hostModulesSpy(f, []),
    packageRoot: f.packageRoot,
    runCompanionSession: async (options) => {
      received = options as unknown as Record<string, unknown>
      return 0
    },
  })
  assert.equal(code, 0)
  assert.equal(received?.profileDir, f.profileDir)
  assert.equal(typeof received?.Loader, 'function')
  assert.equal((received?.payload as { target: { kind: string } }).target.kind, 'subagent')
})
