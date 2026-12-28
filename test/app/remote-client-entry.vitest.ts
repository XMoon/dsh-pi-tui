/**
 * Remote TUI Client process-entry contracts with injectable composition
 * boundaries: fail-closed missing lease namespace, current auth fatal during
 * Domain completion, Lease-before-surface gating, unwind ordering, full
 * implicit local-state isolation, single-line sanitized fatal output, and
 * observable env-derived diagnostics.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/remote-client-entry
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import type {
  LocalRemoteHostIdentity,
  LocalRemoteHostIdentityV2,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { RemoteAuthFailureError } from '../../src/app/remote-process/local-transport.ts'
import {
  REMOTE_CLIENT_LAUNCH_WORKSPACE,
  remoteRunnerStartupSettlement,
  runRemoteLocalClientEntry,
  type RemoteLocalClientEntryDeps,
} from '../../src/app/remote-process/local-client-entry.ts'

const ANCHOR = fileURLToPath(new URL('../../package.json', import.meta.url))
const BASE = 'http://127.0.0.1:9/'
const IDENTITY: LocalRemoteHostIdentity = {
  schema: 1,
  protocol: LOCAL_PROTOCOL,
  instanceId: '00000000-0000-4000-8000-000000000012',
  bundleVersion: '0.7.0',
  dshVersion: '0.3.0-rc.5',
  buildId: 'c'.repeat(64),
  hostPlatform: 'linux',
  advertisedBaseUrl: BASE,
}
const AUTH_401 = new RemoteAuthFailureError('expired', 401, 'remote transport: authentication expired — sign in again with --relogin')

class CaptureSink {
  text = ''
  write(text: string): boolean {
    this.text += text
    return true
  }
}

class FakeInput extends EventEmitter {
  pause(): void {}
}

async function waitUntil(label: string, predicate: () => boolean, turns = 2000): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    if (predicate()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function fakeHostModules(): NonNullable<RemoteLocalClientEntryDeps['hostModules']> {
  const PluginPackages = {
    name: 'fake-plugin-packages',
    apply(ctx: Context): void {
      ctx.provide('pluginPackages', {} as never)
      ctx.provide('typert', { contexts: { getClient: () => ({}) } } as never)
    },
  }
  const Loader = {
    name: 'fake-loader',
    apply(ctx: Context): void {
      ctx.provide('remote', { $on: () => () => {} } as never)
      ctx.provide('loader', {
        builtins: {} as Record<string, () => Promise<void>>,
        async create(): Promise<void> {},
      } as never)
    },
  }
  return {
    Context,
    PluginPackages,
    Loader,
    loadProfile: () => ({}),
    createRuntimeResolution: async () => ({}),
    resolveDshHome: () => '/fake-home',
    resolveProfileDir: () => '/fake-profile',
  } as never
}

interface FixtureOptions {
  readonly missingCapability?: boolean
  readonly completePending?: boolean
  readonly startError?: Error
  readonly handleDisposeError?: Error
  readonly stallStartForSignal?: boolean
  readonly logPath?: string
  readonly identity?: LocalRemoteHostIdentity | LocalRemoteHostIdentityV2
}

function makeFixture(options: FixtureOptions = {}) {
  const order: string[] = []
  const stderr = new CaptureSink()
  const state: {
    capturedComposition?: import('../../src/app/remote-process/client-bootstrap.ts').LocalClientComposition
    renewalOptions?: import('../../src/app/remote-process/remote-auth.ts').RemoteRenewalStartOptions
    authenticateOptions?: Record<string, unknown>
    installOptions?: Record<string, unknown>
  } = {}
  let onFatal: ((error: unknown) => void) | undefined
  let pendingReject: ((reason: unknown) => void) | undefined
  const mountedRemote = options.missingCapability
    ? {}
    : {
        piTuiRemoteClient: { open: () => { throw new Error('unused fake capability') } },
        piTuiRemoteAccess: {
          getLoginUrl: async () => ({ ok: true, value: { url: `${BASE}?token=fake-renewal` } }),
        },
      }
  const mountedDomains = {
    remote: mountedRemote,
    dispose: async (): Promise<void> => { order.push('domains-dispose') },
  }
  const generationSnapshot = { id: 1 }
  const generation = {
    getSnapshot: () => generationSnapshot,
    subscribe: () => () => {},
  }
  const transportHandle = {
    connection: { generation },
    status: () => ({ transport: 'connected' as const, generationId: 1, activeWrappers: 0, liveSockets: 0 }),
    authenticatedFetch: async (): Promise<Response> => new Response(null, { status: 204 }),
    dropWebSocketsForQualification: (): void => {},
    dispose: async (): Promise<void> => { order.push('transport-dispose') },
  }
  const authenticateRemoteClient = async (authOptions: Record<string, unknown>) => {
    order.push('auth-authenticate')
    state.authenticateOptions = authOptions
    let renewalController: { start(): void; dispose(): Promise<void> } | undefined
    let renewalDisposed = false
    return {
      baseUrl: BASE,
      identity: options.identity ?? IDENTITY,
      cookieSource: { current: () => ({ cookie: 'dsh-auth=entry-cookie', revision: 1 }) },
      store: {} as never,
      ownedCacheRevision: 'rev-entry-1',
      expiresAtMs: Date.now() + 60_000,
      maxAgeMs: 60_000,
      startRenewal(renewal: import('../../src/app/remote-process/remote-auth.ts').RemoteRenewalStartOptions) {
        order.push('renewal-start')
        state.renewalOptions = renewal
        renewalController = {
          start(): void {},
          async dispose(): Promise<void> {
            if (renewalDisposed) return
            renewalDisposed = true
            order.push('renewal-dispose')
          },
        }
        return renewalController
      },
      async dispose(): Promise<void> {
        order.push('session-dispose')
        await renewalController?.dispose()
      },
    }
  }
  const mountSurfaceClientDomainPrerequisites = async () => {
    order.push('domain-prereqs-mount')
    return {
      context: undefined,
      remote: mountedRemote,
      sessions: { scopeOf: () => undefined },
      complete: async ({ signal }: { signal: AbortSignal }) => {
        order.push('domain-complete')
        if (options.completePending === true) {
          return await new Promise<typeof mountedDomains>((_resolve, reject) => {
            pendingReject = reject
            order.push('complete-pending')
            if (signal.aborted) reject(signal.reason)
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
        return mountedDomains
      },
      dispose: async (): Promise<void> => { order.push('domain-prereqs-dispose') },
    }
  }
  const startLocalClient = async (
    ctx: Context,
    _startup: unknown,
    _identity: unknown,
    composition: import('../../src/app/remote-process/client-bootstrap.ts').LocalClientComposition,
  ) => {
    order.push('start-local-client')
    state.capturedComposition = composition
    if (options.startError !== undefined) throw options.startError
    if (options.stallStartForSignal === true) {
      await new Promise<never>((_resolve, reject) => {
        const signal = composition.signal
        if (signal?.aborted === true) reject(signal.reason)
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    let disposed = false
    return {
      status: () => ({}),
      dispose: async (): Promise<void> => {
        if (disposed) return
        disposed = true
        order.push('handle-dispose')
        await composition.disposeLeaseSource?.()
        await transportHandle.dispose()
        await mountedDomains.dispose()
        await ctx.fiber.dispose()
        if (options.handleDisposeError !== undefined) throw options.handleDisposeError
      },
    }
  }
  const installLocalTransport = async (_ctx: Context, installOptions: { onFatal?: (error: unknown) => void }) => {
    order.push('transport-install')
    state.installOptions = installOptions as Record<string, unknown>
    onFatal = installOptions.onFatal
    return transportHandle
  }
  const awaitLocalTransportReady = async () => {
    order.push('transport-ready')
    return transportHandle
  }
  const createRemoteLeaseOwner = (leaseOptions: { generation: typeof generation }) => ({
    ensureLease: async (signal?: AbortSignal) => {
      order.push('lease-ensure')
      if (signal?.aborted === true) throw signal.reason
      order.push('lease-acquired')
      return { generation: leaseOptions.generation.getSnapshot(), leaseId: 'lease-1' }
    },
    dispose: (): void => { order.push('lease-dispose') },
  })
  const modules: NonNullable<RemoteLocalClientEntryDeps['modules']> = {
    authenticateRemoteClient: authenticateRemoteClient as never,
    installLocalTransport: installLocalTransport as never,
    awaitLocalTransportReady: awaitLocalTransportReady as never,
    mountSurfaceClientDomainPrerequisites: mountSurfaceClientDomainPrerequisites as never,
    startLocalClient: startLocalClient as never,
    createRemoteLeaseOwner: createRemoteLeaseOwner as never,
  }
  const env = { ...process.env, DSH_PI_TUI_LOG: options.logPath ?? 'off' }
  const deps: RemoteLocalClientEntryDeps = {
    hostModules: fakeHostModules(),
    dshHome: '/fake-home',
    env,
    stdin: new FakeInput() as never,
    stderr,
    modules,
  }
  const promise = runRemoteLocalClientEntry({ dshAnchor: ANCHOR, profile: 'pi-tui', baseUrl: BASE }, deps)
  return {
    promise,
    order,
    stderr,
    state,
    fireFatal: (error: unknown): void => { onFatal?.(error) },
    fireRenewalAuthFailure: (error: unknown): void => { state.renewalOptions?.onAuthFailure(error as never) },
    rejectPending: (error: unknown): void => { pendingReject?.(error) },
  }
}

test('missing piTuiRemoteClient fails closed before surface mount and creates no Lease', async () => {
  const before = process.listenerCount('SIGTERM')
  const fixture = makeFixture({ missingCapability: true })
  const code = await fixture.promise
  assert.equal(code, 1)
  assert.equal(fixture.order.includes('start-local-client'), false, 'surface composition must not start')
  assert.equal(fixture.order.includes('lease-ensure'), false, 'no Lease can be acquired without the namespace')
  assert.equal(fixture.order.includes('lease-dispose'), false)
  assert.ok(fixture.order.includes('transport-install'))
  assert.ok(fixture.order.includes('domain-complete'))
  assert.ok(fixture.order.includes('transport-dispose'), 'installed transport is disposed on unwind')
  assert.ok(fixture.order.includes('domains-dispose'), 'completed domains are disposed on unwind')
  const lines = fixture.stderr.text.split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1, fixture.stderr.text)
  assert.match(lines[0]!, /piTuiRemoteClient/u)
  assert.doesNotMatch(lines[0]!, /dsh-auth=|entry-cookie|token=/u)
  assert.equal(process.listenerCount('SIGTERM'), before)
})

test('a current transport auth fatal during Domain completion aborts startup cleanly with --relogin', async () => {
  const fixture = makeFixture({ completePending: true })
  await waitUntil('Domain completion wait', () => fixture.order.includes('complete-pending'))
  fixture.fireFatal(AUTH_401)
  const code = await fixture.promise
  assert.equal(code, 1)
  assert.equal(fixture.order.includes('start-local-client'), false, 'no surface may mount after the fatal')
  assert.equal(fixture.order.includes('lease-ensure'), false)
  assert.ok(fixture.order.includes('transport-dispose'))
  assert.ok(fixture.order.includes('domain-prereqs-dispose'))
  const lines = fixture.stderr.text.split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1, fixture.stderr.text)
  assert.match(lines[0]!, /401|authentication expired/iu)
  assert.match(lines[0]!, /--relogin/u)
  assert.doesNotMatch(lines[0]!, /dsh-auth=|entry-cookie|token=/u)
})

test('a current renewal 401/403 during surface assembly also aborts startup instead of hanging', async () => {
  const fixture = makeFixture({ stallStartForSignal: true })
  await waitUntil('surface assembly entered', () => fixture.order.includes('start-local-client'))
  fixture.fireRenewalAuthFailure(new RemoteAuthFailureError(
    'access-denied',
    403,
    'remote access denied (HTTP 403) during background renewal; retry with --relogin',
  ))
  const code = await fixture.promise
  assert.equal(code, 1)
  assert.ok(fixture.order.indexOf('lease-dispose') < fixture.order.indexOf('renewal-dispose'))
  assert.ok(fixture.order.indexOf('renewal-dispose') < fixture.order.indexOf('transport-dispose'))
  assert.ok(fixture.order.indexOf('transport-dispose') < fixture.order.indexOf('domains-dispose'))
  const lines = fixture.stderr.text.split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1, fixture.stderr.text)
  assert.match(lines[0]!, /403|access denied/iu)
  assert.match(lines[0]!, /--relogin/u)
})

test('startup failure unwinds delivery/lease/renewal/transport/domains in trap-1 order', async () => {
  const fixture = makeFixture({ startError: new Error('surface assembly failed') })
  const code = await fixture.promise
  assert.equal(code, 1)
  const at = (label: string): number => fixture.order.indexOf(label)
  assert.ok(at('lease-ensure') >= 0 && at('lease-ensure') < at('start-local-client'))
  assert.ok(at('lease-dispose') >= 0 && at('lease-dispose') < at('renewal-dispose'))
  assert.ok(at('renewal-dispose') < at('transport-dispose'))
  assert.ok(at('transport-dispose') < at('domains-dispose'))
  assert.equal(fixture.order.filter(label => label === 'renewal-dispose').length, 1, 'renewal dispose is idempotent')
  const lines = fixture.stderr.text.split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1, fixture.stderr.text)
  assert.match(lines[0]!, /surface assembly failed/u)
})

test('successful composition awaits the Lease before mount and isolates every implicit local capability', async () => {
  const fixture = makeFixture()
  await waitUntil('surface assembly entered', () => fixture.order.includes('start-local-client'))
  await new Promise<void>(resolve => setImmediate(resolve))
  const composition = fixture.state.capturedComposition
  assert.ok(composition !== undefined)
  assert.ok(fixture.order.indexOf('lease-acquired') < fixture.order.indexOf('start-local-client'))
  assert.equal(composition.mode, 'surface')
  assert.deepEqual(composition.host, { kind: 'remote', identity: IDENTITY, baseUrl: BASE })
  assert.equal(fixture.state.authenticateOptions?.policy, 'tui')
  assert.deepEqual(fixture.state.installOptions?.expectedIdentity, IDENTITY)
  assert.equal(composition.leaseSource !== undefined, true)
  assert.equal(typeof composition.disposeLeaseSource, 'function')
  for (const key of ['profileDaemonAdmin', 'programResume', 'trustedHostOrigin', 'authenticatedBuilds']) {
    assert.equal(key in composition, false, `remote composition must not supply ${key}`)
  }
  const scope = {}
  let ready = 0
  let failed = 0
  const settlement = remoteRunnerStartupSettlement({
    surfaceReady: () => { ready += 1 },
    surfaceFailed: () => { failed += 1 },
    presencePeerScope: scope,
  })
  assert.deepEqual(Object.keys(settlement).sort(), ['presencePeerScope', 'surfaceFailed', 'surfaceReady'])
  assert.equal(settlement.presencePeerScope, scope)
  settlement.surfaceReady()
  settlement.surfaceFailed(new Error('failed'))
  assert.equal(ready, 1)
  assert.equal(failed, 1)
  for (const key of [
    'authenticatedBuilds', 'programResume', 'requestClientReload', 'companionLaunch',
    'normalPublicLaunch', 'registerRecoveryFacts', 'companionSubagent', 'companionSide',
  ]) {
    assert.equal(key in settlement, false, `remote runner settlement must not supply ${key}`)
  }
  assert.deepEqual(REMOTE_CLIENT_LAUNCH_WORKSPACE, {
    kind: 'unverified',
    reason: 'Remote TUI client cwd is not on the Host machine',
  })
  fixture.fireFatal(AUTH_401)
  const code = await fixture.promise
  assert.equal(code, 1)
  const at = (label: string): number => fixture.order.indexOf(label)
  assert.ok(at('handle-dispose') >= 0 && at('handle-dispose') < at('lease-dispose'))
  assert.ok(at('lease-dispose') < at('renewal-dispose'))
  assert.ok(at('renewal-dispose') < at('transport-dispose'))
  assert.ok(at('transport-dispose') < at('domains-dispose'))
  const lines = fixture.stderr.text.split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, /--relogin/u)
  assert.doesNotMatch(lines[0]!, /dsh-auth=|entry-cookie/u)
})

test('env-derived diagnostics record a sanitized cleanup warning outside the live TUI', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const logPath = join(life.tempDir('remote-entry-diag-'), 'client-runtime.log')
  const fixture = makeFixture({ logPath, handleDisposeError: new Error('cleanup boom') })
  await waitUntil('surface assembly entered', () => fixture.order.includes('start-local-client'))
  await new Promise<void>(resolve => setImmediate(resolve))
  fixture.fireFatal(AUTH_401)
  const code = await fixture.promise
  assert.equal(code, 1)
  const log = readFileSync(logPath, 'utf8')
  assert.match(log, /remote client entry cleanup failed/u)
  assert.match(log, /cleanup boom/u)
  assert.doesNotMatch(log, /dsh-auth=|entry-cookie|token=/u)
  const lines = fixture.stderr.text.split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1, 'cleanup warnings never add stray terminal lines')
})

test('a schema-2 authenticated remote identity is passed unchanged to the pinned transport', async () => {
  const identityV2: LocalRemoteHostIdentityV2 = {
    ...IDENTITY,
    schema: 2,
    scopeId: 'd'.repeat(64),
  }
  const fixture = makeFixture({ identity: identityV2 })
  await waitUntil('surface assembly entered', () => fixture.order.includes('start-local-client'))
  await new Promise<void>(resolve => setImmediate(resolve))
  const composition = fixture.state.capturedComposition
  assert.ok(composition !== undefined)
  assert.deepEqual(composition.host, { kind: 'remote', identity: identityV2, baseUrl: BASE })
  assert.equal(fixture.state.authenticateOptions?.policy, 'tui')
  assert.deepEqual(fixture.state.installOptions?.expectedIdentity, identityV2)
  fixture.fireFatal(AUTH_401)
  assert.equal(await fixture.promise, 1)
})
