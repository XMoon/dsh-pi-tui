/**
 * Headless Integration: the private remote lease lifecycle over the REAL
 * official Host stack and official mux (WebServer + Connection + Typert
 * Gateway + authentication-token browser login + official Node Client
 * Connection over a real WebSocket socket).
 *
 * Two independent Client roots share ONE browser cookie (hence one shared
 * Browser Peer) but have their own physical sockets and their own leases.
 *
 * @module @xmoon76/dsh-pi-tui/test/integration/remote-client-lease-mux
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { apply as applyApiRemotes, inject as apiRemotesInject } from '@deepseek-ai/dsh-api-remotes'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import * as AuthenticationToken from '@deepseek-ai/dsh-host-authentication-token'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { PiTuiRemoteClientHostService } from '../../src/app/host/features/remote-client.ts'
import { PiTuiSessionAllocationHostService } from '../../src/app/host/features/session-allocation.ts'
import {
  PiTuiPromptPresenceHostService,
  type PromptPresenceAgentResolutionLike,
} from '../../src/app/host/features/prompt-presence.ts'
import { PiTuiCompanionDraftHostService } from '../../src/app/host/features/companion-draft.ts'
import { PiTuiRemoteAccessHostService } from '../../src/app/host/features/remote-access.ts'
import {
  createLocalRemoteHostHandler,
  LOCAL_REMOTE_HOST_ROUTE,
  type LocalRemoteHostIdentity,
  type LocalRemoteHostIdentityV2,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import { installLocalTransport } from '../../src/app/remote-process/local-transport.ts'
import { loadOfficialClientModulesOnce } from '../../src/app/remote/client-runtime.ts'
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'
import { createPromptPresenceClient } from '../../src/app/remote/prompt-presence-client.ts'
import { startCompanionDraftWatcher } from '../../src/app/remote/companion-draft-client.ts'
import { createRemoteLeaseOwner } from '../../src/app/remote/remote-lease-owner.ts'
import { PI_TUI_HOST_CONTRIBUTION, PI_TUI_CLIENT_CONTRIBUTION } from '../../src/runtime/remote/pi-tui-remote-contribution.ts'
import {
  PI_TUI_PROMPT_PRESENCE_NAMESPACE,
  parsePresenceSyncResult,
} from '../../src/runtime/remote/pi-tui-prompt-presence-contract.ts'
import { PI_TUI_HOST_NETWORK_FACTS } from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { hostConnection } from '../support/host-connection.ts'

const DSH_VERSION = '0.3.0-rc.5'
const INSTANCE = '22222222-2222-4222-8222-222222222222'
const SCOPE_ID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

const QUIET_DIAG = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never

function provideBrowserCredentialsFixture(ctx: Context): void {
  const records = new Map<unknown, unknown>()
  ctx.provide('credentials', {
    async modifyRecord(key: unknown, mutate: (current: unknown) => Promise<unknown>): Promise<unknown> {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return next ?? records.get(key)
    },
  } as never)
}

function ownerInvocation(): unknown {
  const signal = new AbortController().signal
  return { peer: { id: 'peer-owner', principal: { kind: 'owner' }, signal }, signal }
}

export interface LeaseHostStack {
  readonly ctx: Context
  readonly origin: string
  readonly identity: LocalRemoteHostIdentityV2
  readonly loginUrl: string
  readonly sessions: Map<string, { id: string; header: { origin?: string } }>
  readonly agents: Map<string, { session: { id: string; header: { origin?: string } } }>
  readonly service: PiTuiRemoteClientHostService
  readonly allocation: PiTuiSessionAllocationHostService
  readonly presence: PiTuiPromptPresenceHostService
  readonly draft: PiTuiCompanionDraftHostService
  readonly sessionController: {
    create(request: { workspaceId: string; sessionId?: string; agentPreset?: string }): Promise<{ sessionId: string }>
    resolveAgent(sessionId: string): Promise<PromptPresenceAgentResolutionLike>
  }
}

export async function mountLeaseHost(life: TestLifecycle): Promise<LeaseHostStack> {
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  provideBrowserCredentialsFixture(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService, { websocketHeartbeatIntervalMs: 50 })
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  await ctx.plugin(AuthenticationToken)
  await ctx.plugin({ inject: apiRemotesInject, apply: applyApiRemotes })
  const origin = (ctx.get('webServer') as { getOrigin(): string }).getOrigin()

  const sessions = new Map<string, { id: string; header: { origin?: string } }>()
  const agents = new Map<string, { session: { id: string; header: { origin?: string } } }>()
  const sessionController: LeaseHostStack['sessionController'] = {
    create: async (request: { workspaceId: string; sessionId?: string }) => ({
      sessionId: request.sessionId ?? `session-${randomUUID()}`,
    }),
    async resolveAgent(sessionId: string) {
      return { error: Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' }) }
    },
  }

  life.defer(ctx.typert.register(PI_TUI_HOST_CONTRIBUTION))

  const fibers: Fiber[] = []
  let service!: PiTuiRemoteClientHostService
  const leaseFiber = ctx.inject(PiTuiRemoteClientHostService.inject, pluginCtx => {
    service = new PiTuiRemoteClientHostService(pluginCtx)
  })
  fibers.push(leaseFiber)
  await leaseFiber

  let allocation!: PiTuiSessionAllocationHostService
  const allocationFiber = ctx.inject(PiTuiSessionAllocationHostService.inject, pluginCtx => {
    allocation = new PiTuiSessionAllocationHostService(pluginCtx, {
      sessionController: () => sessionController,
      leases: service,
    })
  })
  fibers.push(allocationFiber)
  await allocationFiber

  let presence!: PiTuiPromptPresenceHostService
  const presenceFiber = ctx.inject(PiTuiPromptPresenceHostService.inject, pluginCtx => {
    presence = new PiTuiPromptPresenceHostService(pluginCtx, {
      sessions: () => ({ get: (sessionId: string) => sessions.get(sessionId) }),
      agents: () => ({ get: (sessionId: string) => agents.get(sessionId) }),
      observeSessionHeader: async () => ({ origin: undefined }),
      resolveAgent: sessionId => sessionController.resolveAgent(sessionId),
      leases: service,
    })
  })
  fibers.push(presenceFiber)
  await presenceFiber

  let draft!: PiTuiCompanionDraftHostService
  const draftFiber = ctx.inject(PiTuiCompanionDraftHostService.inject, pluginCtx => {
    draft = new PiTuiCompanionDraftHostService(pluginCtx, {
      promptPresence: () => presence,
      leases: service,
    })
  })
  fibers.push(draftFiber)
  await draftFiber

  life.defer(async () => {
    for (const fiber of [...fibers].reverse()) await fiber.dispose()
  })

  const identity: LocalRemoteHostIdentity = {
    schema: 1,
    protocol: LOCAL_PROTOCOL,
    instanceId: INSTANCE,
    bundleVersion: '0.0.0-test',
    dshVersion: DSH_VERSION,
    buildId: 'a'.repeat(64),
    hostPlatform: 'linux',
    advertisedBaseUrl: `${origin}/`,
  }
  const identityV2: LocalRemoteHostIdentityV2 = { ...identity, schema: 2, scopeId: SCOPE_ID }
  const unregister = (ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }).fetch.register({
    path: LOCAL_REMOTE_HOST_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: createLocalRemoteHostHandler(identity, SCOPE_ID),
  })
  life.defer(async () => { await unregister() })

  ctx.provide(PI_TUI_HOST_NETWORK_FACTS, {
    publicUrl: '',
    trustedHosts: [],
    webserverOverridden: false,
    advertisedBaseUrl: `${origin}/`,
  })
  const priorInvocation = Object.getOwnPropertyDescriptor(ctx, 'invocation')
  Object.defineProperty(ctx, 'invocation', { configurable: true, value: ownerInvocation() })
  life.defer(() => {
    if (priorInvocation === undefined) delete (ctx as unknown as { invocation?: unknown }).invocation
    else Object.defineProperty(ctx, 'invocation', priorInvocation)
  })
  const remoteAccess = new PiTuiRemoteAccessHostService(ctx)
  const login = await remoteAccess.getLoginUrl(undefined)

  return {
    ctx,
    origin,
    identity: identityV2,
    loginUrl: login.url,
    sessions,
    agents,
    service,
    allocation,
    presence,
    draft,
    sessionController,
  }
}

export async function loginCookie(loginUrl: string): Promise<string> {
  const response = await fetch(loginUrl, { redirect: 'manual' })
  assert.equal(response.status, 303)
  const setCookie = response.headers.getSetCookie()[0]
  assert.ok(setCookie !== undefined && setCookie !== '')
  await response.body?.cancel()
  return setCookie.split(';', 1)[0]!
}

export interface LeaseClient {
  readonly context: Context
  readonly transport: Awaited<ReturnType<typeof installLocalTransport>>
  readonly remote: {
    piTuiRemoteClient: never
    piTuiSessionAllocation: never
    piTuiPromptPresence: never
    piTuiCompanionDraft: never
  }
  readonly leaseOwner: ReturnType<typeof createRemoteLeaseOwner>
  readonly allocation: ReturnType<typeof createSessionAllocationClient>
  readonly leaseId: string
  readonly generationId: string | number
  dispose(): Promise<void>
}

export async function mountLeaseClient(
  life: TestLifecycle,
  host: LeaseHostStack,
  cookie: string,
): Promise<LeaseClient> {
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const modules = await loadOfficialClientModulesOnce()
  const transport = await installLocalTransport(context, {
    mode: 'remote',
    baseUrl: `${host.origin}/`,
    cookieSource: { current: () => ({ cookie, revision: 1 }) },
    dshVersion: DSH_VERSION,
    expectedIdentity: host.identity,
    dshAnchor: '/nonexistent-anchor',
    modulesOverride: modules as never,
    diag: QUIET_DIAG,
  })
  life.defer(() => transport.dispose())
  await transport.awaitReady()
  const remote = context.get('remote') as unknown as {
    $mount(contribution: unknown): Promise<() => void>
  } & LeaseClient['remote']
  await remote.$mount(PI_TUI_CLIENT_CONTRIBUTION)
  const leaseOwner = createRemoteLeaseOwner({
    capability: remote.piTuiRemoteClient,
    generation: transport.connection.generation,
    diag: QUIET_DIAG,
  })
  life.defer(() => leaseOwner.dispose())
  // The owner auto-opens for the current generation.
  let lease = leaseOwner.getSnapshot()
  for (let i = 0; i < 200 && lease === undefined; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    lease = leaseOwner.getSnapshot()
  }
  assert.ok(lease !== undefined, 'the lease owner opened a lease')
  const allocation = createSessionAllocationClient({
    remote: (remote as unknown as { piTuiSessionAllocation: never }).piTuiSessionAllocation,
    generation: transport.connection.generation,
    leaseSource: leaseOwner,
    diag: QUIET_DIAG,
  })
  life.defer(() => allocation.dispose())
  return {
    context,
    transport,
    remote,
    leaseOwner,
    allocation,
    leaseId: lease.leaseId,
    generationId: lease.generation.id,
    dispose: async () => {
      await allocation.dispose()
      leaseOwner.dispose()
      await transport.dispose()
      await context.fiber.dispose()
    },
  }
}

test('two Client roots sharing one browser cookie obtain distinct physical sockets and leases', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const b = await mountLeaseClient(life, host, cookie)
  assert.notEqual(a.leaseId, b.leaseId)
  assert.equal(host.service.activeLeaseCount(), 2)
  a.leaseOwner.dispose()
  await waitUntil('A disposal invalidates its lease', () => host.service.activeLeaseCount() === 1)
  assert.equal(host.service.activeLeaseCount(), 1)
  b.leaseOwner.dispose()
  await waitUntil('B disposal invalidates its lease', () => host.service.activeLeaseCount() === 0)
  assert.equal(host.service.activeLeaseCount(), 0)
})

async function flushTaskQueue(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise<void>(resolve => setImmediate(resolve))
}

async function waitUntil(label: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeReference(sessionId: string): import('../../src/runtime/remote/session-reference.ts').MainSurfaceReference & {
  readonly releaseCount: () => number
} {
  const bindingIdentity = {}
  let releases = 0
  return {
    sessionId,
    bindingIdentity,
    ready: Promise.resolve(),
    openState: () => ({ openState: 'open' as const }),
    release: () => { releases += 1 },
    releaseCount: () => releases,
  }
}

interface Hold {
  readonly entered: Promise<void>
  readonly gate: Promise<void>
  markEntered(): void
  release(): void
}

function makeHold(): Hold {
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  return { entered, gate, markEntered: () => enter(), release: () => releaseGate() }
}

test('same Peer two leases isolate occupancy, votes and watchers; closing A keeps B intact and reconnect recovers A', { timeout: 90_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const session1 = { id: 's1', header: {} as { origin?: string } }
  host.sessions.set('s1', session1)
  host.agents.set('s1', { session: session1 })
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const b = await mountLeaseClient(life, host, cookie)
  const oldLeaseA = a.leaseId
  assert.notEqual(oldLeaseA, b.leaseId)
  assert.equal(host.service.activeLeaseCount(), 2)

  // A holds s1 via a bound main-surface reference.
  const scopeA = a.allocation.beginAcquisition()
  const grantA = await scopeA.reserve('s1')
  const referenceA = makeReference('s1')
  const boundA = scopeA.bind(grantA, referenceA)
  scopeA.end()
  await waitUntil('A allocation record has its claim', () =>
    [...(host.allocation.leaseRecordOf(oldLeaseA)?.claims.values() ?? [])].includes('s1'))
  assert.equal(host.allocation.leaseRecordOf(b.leaseId), undefined)

  // Presence: both A and B vote on s1, with A most recent.
  const viewA = { viewedSessionId: 's1' as string | null, displayPreset: 'focus' as const }
  const viewB = { viewedSessionId: 's1' as string | null, displayPreset: 'full' as const }
  const presenceA = createPromptPresenceClient({
    capability: a.remote.piTuiPromptPresence as never,
    localView: () => viewA,
    signal: new AbortController().signal,
    peerScope: a.context,
    leaseSource: a.leaseOwner,
    diag: QUIET_DIAG,
  })
  const presenceB = createPromptPresenceClient({
    capability: b.remote.piTuiPromptPresence as never,
    localView: () => viewB,
    signal: new AbortController().signal,
    peerScope: b.context,
    leaseSource: b.leaseOwner,
    diag: QUIET_DIAG,
  })
  assert.equal((await presenceB.ackCurrentView()).kind, 'confirmed')
  assert.equal((await presenceA.ackCurrentView()).kind, 'confirmed')
  assert.equal(host.presence.leaseRecordOf(oldLeaseA)?.displayPreset, 'focus')
  assert.equal(host.presence.leaseRecordOf(b.leaseId)?.displayPreset, 'full')
  assert.deepEqual(host.presence.snapshotVoters(session1), { eligible: true, focus: true })

  // Draft watchers: B and A both subscribe, and quote routing uses exact presence.
  const watcherB = startCompanionDraftWatcher({
    capability: b.remote.piTuiCompanionDraft as never,
    generation: b.transport.connection.generation,
    leaseSource: b.leaseOwner,
    currentSessionId: () => 's1',
    insertIntoLiveMainDraft: () => 'inserted',
    diag: QUIET_DIAG,
  })
  const watcherA = startCompanionDraftWatcher({
    capability: a.remote.piTuiCompanionDraft as never,
    generation: a.transport.connection.generation,
    leaseSource: a.leaseOwner,
    currentSessionId: () => 's1',
    insertIntoLiveMainDraft: () => 'inserted',
    diag: QUIET_DIAG,
  })
  life.defer(watcherA)
  life.defer(watcherB)
  await waitUntil('both lease watchers registered', () => host.draft.watcherCount() === 2)
  assert.ok(host.draft.watcherCount() === 2)

  // Closing A's physical socket invalidates A's exact lease only.
  const transportA = a.transport as unknown as { dropWebSocketsForQualification(): void }
  transportA.dropWebSocketsForQualification()
  await waitUntil('A lease record invalidation removes its occupancy', () =>
    host.allocation.leaseRecordOf(oldLeaseA) === undefined)
  await waitUntil('A lease record invalidation removes its vote', () =>
    host.presence.leaseRecordOf(oldLeaseA) === undefined)
  await waitUntil('A lease watcher removed', () => host.draft.watcherCount() === 1)

  // B is unaffected.
  assert.deepEqual([...(host.allocation.leaseRecordOf(b.leaseId)?.claims.values() ?? [])], [])
  assert.equal(host.presence.leaseRecordOf(b.leaseId)?.viewedSessionId, 's1')
  assert.deepEqual(host.presence.snapshotVoters(session1), { eligible: true, focus: false })

  // A reconnects on a new generation; the lease owner opens a new lease and
  // the held record is recovered with a NEW wire token while keeping the same
  // wrapper/reference.
  await waitUntil('A obtains a new lease after reconnect', () => {
    const snapshot = a.leaseOwner.getSnapshot()
    return snapshot !== undefined && snapshot.leaseId !== oldLeaseA
  }, 30_000)
  const newLeaseA = a.leaseOwner.getSnapshot()!.leaseId
  await waitUntil('A held record recovered on the new lease', () =>
    [...(host.allocation.leaseRecordOf(newLeaseA)?.claims.values() ?? [])].includes('s1'))
  assert.equal(a.allocation.hasBoundClaim('s1'), true)
  assert.equal(referenceA.releaseCount(), 0, 'the bound wrapper was not replaced or released')
  await waitUntil('A presence resampled on the new lease', () =>
    host.presence.leaseRecordOf(newLeaseA)?.viewedSessionId === 's1')
  await waitUntil('A draft watcher resubscribed on the new lease', () => host.draft.watcherCount() === 2)

  // Releasing the same wrapper removes the recovered claim through a sync cut.
  boundA.release()
  await waitUntil('A release removes the recovered claim', () =>
    ![...(host.allocation.leaseRecordOf(newLeaseA)?.claims.values() ?? [])].includes('s1'))
  assert.equal(a.allocation.hasBoundClaim('s1'), false)
  assert.deepEqual([...(host.allocation.leaseRecordOf(b.leaseId)?.claims.values() ?? [])], [],
    'B claim state stays untouched throughout')
  assert.equal(host.presence.leaseRecordOf(b.leaseId)?.viewedSessionId, 's1')
})

test('wrong-Peer lease calls are refused by the exact Peer object', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const session1 = { id: 's1', header: {} as { origin?: string } }
  host.sessions.set('s1', session1)
  host.agents.set('s1', { session: session1 })
  const firstCookie = await loginCookie(host.loginUrl)
  const secondCookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, firstCookie)
  const other = await mountLeaseClient(life, host, secondCookie)
  assert.notEqual(a.leaseId, other.leaseId)

  // Presence: the other Peer naming A's lease is refused with the closed code.
  const result = await (other.remote.piTuiPromptPresence as unknown as {
    syncRemoteView(leaseId: string, viewed: string | null, preset: string, rev: number, signal?: AbortSignal): Promise<{ ok: boolean; value?: unknown; error?: unknown }>
  }).syncRemoteView(a.leaseId, 's1', 'focus', 1, new AbortController().signal)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { kind: 'refused', reason: 'lease-invalid' })
  assert.equal(host.presence.leaseRecordOf(a.leaseId), undefined)

  // Allocation: the other Peer naming A's lease is refused owner-invalid.
  const allocationResult = await (other.remote.piTuiSessionAllocation as unknown as {
    reserveRemote(request: unknown, signal?: AbortSignal): Promise<{ ok: boolean; error?: { code?: string } }>
  }).reserveRemote({ leaseId: a.leaseId, revision: 1, keep: [], sessionId: 's1' }, new AbortController().signal)
  assert.equal(allocationResult.ok, false)
  assert.equal(allocationResult.error?.code, 'session/allocation-owner-invalid')
  assert.equal(host.allocation.leaseRecordOf(a.leaseId), undefined)
  assert.equal(host.allocation.leaseRecordOf(other.leaseId), undefined)
})

test('same-generation logical cancel during a real HTTP unary create keeps the receipt, binds tokenless and recovers via reserveRemote', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const oldLease = a.leaseId
  const originalCreate = host.sessionController.create
  const hold = makeHold()
  life.defer(() => hold.release())
  let creates = 0
  host.sessionController.create = async function (request) {
    creates += 1
    hold.markEntered()
    await hold.gate
    return await originalCreate.call(host.sessionController, request)
  }
  life.defer(() => { host.sessionController.create = originalCreate })

  const scope = a.allocation.beginAcquisition()
  const grantPromise = scope.allocate({ kind: 'fresh', workspaceId: 'ws-1', sessionId: 's-create' })
  await hold.entered
  // Same generation: a logical lease cancel, then a NEW lease ready BEFORE the
  // reply/end of the original HTTP unary create.
  a.leaseOwner.cancelLease()
  const fresh = await a.leaseOwner.ensureLease()
  assert.notEqual(fresh.leaseId, oldLease)
  assert.equal(fresh.generation.id, a.generationId, 'the logical cancel keeps the same connection generation')
  hold.release()
  const grant = await grantPromise
  assert.equal(grant.sessionId, 's-create')
  assert.equal(creates, 1)
  // The allocate receipt has no claim token (the captured lease was invalid),
  // yet the allocate-origin grant still binds cleanly.
  const reference = makeReference('s-create')
  const bound = scope.bind(grant, reference)
  scope.end()
  await waitUntil('tokenless receipt recovered via reserveRemote(actualId) on the new lease', () =>
    [...(host.allocation.leaseRecordOf(fresh.leaseId)?.claims.values() ?? [])].includes('s-create'))
  assert.equal(host.allocation.leaseRecordOf(oldLease), undefined)
  assert.equal(a.allocation.hasBoundClaim('s-create'), true)
  // The same wrapper remains the holder of the recovered claim.
  bound.release()
  await waitUntil('recovered claim removed after releasing the same wrapper', () =>
    ![...(host.allocation.leaseRecordOf(fresh.leaseId)?.claims.values() ?? [])].includes('s-create'))
})

test('a tokenless receipt released before the pending scope settles never resurrects', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const originalCreate = host.sessionController.create
  const hold = makeHold()
  life.defer(() => hold.release())
  host.sessionController.create = async function (request) {
    hold.markEntered()
    await hold.gate
    return await originalCreate.call(host.sessionController, request)
  }
  life.defer(() => { host.sessionController.create = originalCreate })

  const scope = a.allocation.beginAcquisition()
  const grantPromise = scope.allocate({ kind: 'fresh', workspaceId: 'ws-1', sessionId: 's-early-release' })
  await hold.entered
  a.leaseOwner.cancelLease()
  const fresh = await a.leaseOwner.ensureLease()
  hold.release()
  const grant = await grantPromise
  const reference = makeReference('s-early-release')
  const bound = scope.bind(grant, reference)
  // Release BEFORE the acquisition scope ends: the record is gone before the
  // deferred recovery at scope end runs.
  bound.release()
  scope.end()
  // bounded negative observation window: deferred recovery would have landed
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal([...(host.allocation.leaseRecordOf(fresh.leaseId)?.claims.values() ?? [])].includes('s-early-release'), false,
    'a released record is never resurrected by recovery')
  assert.equal(a.allocation.hasBoundClaim('s-early-release'), false)
})

test('an unbound explicit reserve grant whose lease drops is refused and never binds a new main view', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const oldLease = a.leaseId

  const scope = a.allocation.beginAcquisition()
  const grant = await scope.reserve('s1')
  a.leaseOwner.cancelLease()
  assert.throws(() => scope.bind(grant, makeReference('s1')), /reserved lease was invalidated/u)
  scope.abort(grant)
  scope.end()
  assert.equal(a.allocation.hasBoundClaim('s1'), false)
  await waitUntil('the cancelled lease record is invalidated', () =>
    host.allocation.leaseRecordOf(oldLease) === undefined)

  // A stale reserveRemote reply (the lease dropped while the unary was in
  // flight) yields no usable grant for a new open.
  const second = await a.leaseOwner.ensureLease()
  const originalReserve = host.allocation.reserveRemote
  const hold = makeHold()
  life.defer(() => hold.release())
  host.allocation.reserveRemote = async function (request, signal) {
    hold.markEntered()
    await hold.gate
    return await originalReserve.call(this, request, signal)
  }
  life.defer(() => { host.allocation.reserveRemote = originalReserve })
  const scope2 = a.allocation.beginAcquisition()
  const reservePromise = scope2.reserve('s1')
  await hold.entered
  a.leaseOwner.cancelLease()
  hold.release()
  await assert.rejects(reservePromise, /reserved lease was invalidated/u)
  scope2.end()
  assert.equal(a.allocation.hasBoundClaim('s1'), false)
  await waitUntil('the second cancelled lease is invalidated', () =>
    host.allocation.leaseRecordOf(second.leaseId) === undefined)
})

test('remote dispose releases occupancy by exact lease invalidation without a terminal syncRemote', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const leaseId = a.leaseId
  const scope = a.allocation.beginAcquisition()
  const grant = await scope.reserve('s1')
  const bound = scope.bind(grant, makeReference('s1'))
  scope.end()
  await waitUntil('claim recorded', () =>
    [...(host.allocation.leaseRecordOf(leaseId)?.claims.values() ?? [])].includes('s1'))

  const originalSync = host.allocation.syncRemote
  let syncCalls = 0
  host.allocation.syncRemote = async function (request, signal) {
    syncCalls += 1
    return await originalSync.call(this, request, signal)
  }
  life.defer(() => { host.allocation.syncRemote = originalSync })

  await a.allocation.dispose()
  a.leaseOwner.dispose()
  await waitUntil('lease invalidation releases occupancy', () =>
    host.allocation.leaseRecordOf(leaseId) === undefined)
  assert.equal(syncCalls, 0, 'remote dispose dispatches no terminal syncRemote')
  assert.equal(a.leaseOwner.getSnapshot(), undefined)
  assert.equal(a.leaseOwner.getSnapshot() === undefined, true)
  // The bound wrapper stays valid — lease invalidation only clears wire tokens.
  bound.release()
})

test('presence: lease invalidation clears commitment, null view resamples through a new lease, and a stale null-view ACK is rejected', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const session1 = { id: 's1', header: {} as { origin?: string } }
  host.sessions.set('s1', session1)
  host.agents.set('s1', { session: session1 })
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const oldLease = a.leaseId
  let view: { viewedSessionId: string | null; displayPreset: 'focus' } = { viewedSessionId: 's1', displayPreset: 'focus' }
  const controller = new AbortController()
  life.defer(() => controller.abort())
  const presence = createPromptPresenceClient({
    capability: a.remote.piTuiPromptPresence as never,
    localView: () => view,
    signal: controller.signal,
    peerScope: a.context,
    leaseSource: a.leaseOwner,
    diag: QUIET_DIAG,
  })
  assert.equal((await presence.ackCurrentView()).kind, 'confirmed')
  assert.notEqual(presence.committed(), undefined)
  assert.equal(host.presence.leaseRecordOf(oldLease)?.viewedSessionId, 's1')
  assert.deepEqual(host.presence.snapshotVoters(session1), { eligible: true, focus: true })

  // A lease invalidation IMMEDIATELY clears the old commitment.
  a.leaseOwner.cancelLease()
  assert.equal(presence.committed(), undefined)
  await waitUntil('old lease record cleared', () => host.presence.leaseRecordOf(oldLease) === undefined)

  // A null-view explicit submit opens a new lease on demand and re-samples the
  // CURRENT view (null withdraw) through the same coalescing chain.
  view = { viewedSessionId: null, displayPreset: 'focus' }
  assert.equal((await presence.ackCurrentView()).kind, 'confirmed')
  const fresh = a.leaseOwner.getSnapshot()
  assert.ok(fresh !== undefined && fresh.leaseId !== oldLease)
  assert.equal(host.presence.leaseRecordOf(fresh.leaseId)?.viewedSessionId, null)
  assert.deepEqual(host.presence.snapshotVoters(session1), { eligible: false, focus: false })

  // A null-view ACK held across a lease invalidation must NOT confirm the new
  // lease (or leave a stale commitment).
  const originalSync = host.presence.syncRemoteView
  const hold = makeHold()
  life.defer(() => hold.release())
  host.presence.syncRemoteView = async function (leaseId, viewedSessionId, displayPreset, revision, signal) {
    hold.markEntered()
    await hold.gate
    return await originalSync.call(this, leaseId, viewedSessionId, displayPreset, revision, signal)
  }
  life.defer(() => { host.presence.syncRemoteView = originalSync })
  const stale = presence.sync()
  await hold.entered
  a.leaseOwner.cancelLease()
  hold.release()
  const outcome = await stale
  assert.notEqual(outcome.kind, 'applied')
  assert.equal(presence.committed(), undefined)
  await waitUntil('stale null-view lease record cleared', () => host.presence.leaseRecordOf(fresh.leaseId) === undefined)
  assert.deepEqual(host.presence.snapshotVoters(session1), { eligible: false, focus: false })
})

test('presence awaits an in-flight Host Agent resolution before committing the viewed Session', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const session = { id: 'cold-presence-s1', header: {} as { origin?: string } }
  const agent = { session }
  const hold = makeHold()
  life.defer(() => hold.release())
  const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
  life.defer(() => peer.dispose())
  host.sessionController.resolveAgent = async sessionId => {
    assert.equal(sessionId, session.id)
    hold.markEntered()
    await hold.gate
    host.sessions.set(sessionId, session)
    host.agents.set(sessionId, agent)
    return { agent }
  }
  const invoke = async (viewedSessionId: string | null, displayPreset: 'focus' | 'full', revision: number) =>
    parsePresenceSyncResult(await host.ctx.typertGateway.invoke({
      namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
      method: 'syncView',
      args: { viewedSessionId, displayPreset, revision },
      peer,
      signal: new AbortController().signal,
    }))

  const view = invoke(session.id, 'focus', 1)
  await hold.entered
  await flushTaskQueue()
  assert.equal(host.presence.recordOf(peer.id), undefined, 'no record commits while the Agent is still resolving')
  hold.release()
  assert.deepEqual(await view, { kind: 'applied', revision: 1 })
  const record = host.presence.recordOf(peer.id)
  assert.equal(record?.session, session, 'the committed record carries the exact live Session object')
  assert.equal(record?.agent, agent, 'the committed record carries the exact live Agent object')
  assert.deepEqual(host.presence.snapshotVoters(session), { eligible: true, focus: true })
})

test('presence revalidates revision and lease after awaiting Host Agent resolution', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
  life.defer(() => peer.dispose())
  const invoke = async (viewedSessionId: string | null, displayPreset: 'focus' | 'full', revision: number) =>
    parsePresenceSyncResult(await host.ctx.typertGateway.invoke({
      namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
      method: 'syncView',
      args: { viewedSessionId, displayPreset, revision },
      peer,
      signal: new AbortController().signal,
    }))

  const sessionA = { id: 'cold-presence-a', header: {} as { origin?: string } }
  const agentA = { session: sessionA }
  const holdA = makeHold()
  life.defer(() => holdA.release())
  host.sessionController.resolveAgent = async sessionId => {
    holdA.markEntered()
    await holdA.gate
    host.sessions.set(sessionId, sessionA)
    host.agents.set(sessionId, agentA)
    return { agent: agentA }
  }
  const stale = invoke(sessionA.id, 'focus', 1)
  await holdA.entered
  assert.deepEqual(await invoke(null, 'focus', 2), { kind: 'applied', revision: 2 },
    'a newer withdrawn view commits while the older resolution is still pending')
  holdA.release()
  assert.deepEqual(await stale, { kind: 'refused', reason: 'stale-revision' },
    'the late resolution cannot overwrite the newer revision')
  assert.equal(host.presence.recordOf(peer.id)?.viewedSessionId, null)
  assert.equal(host.presence.recordOf(peer.id)?.revision, 2)

  const cookie = await loginCookie(host.loginUrl)
  const client = await mountLeaseClient(life, host, cookie)
  const sessionB = { id: 'cold-presence-b', header: {} as { origin?: string } }
  const agentB = { session: sessionB }
  const holdB = makeHold()
  life.defer(() => holdB.release())
  host.sessionController.resolveAgent = async sessionId => {
    holdB.markEntered()
    await holdB.gate
    host.sessions.set(sessionId, sessionB)
    host.agents.set(sessionId, agentB)
    return { agent: agentB }
  }
  const sync = (client.remote.piTuiPromptPresence as unknown as {
    syncRemoteView(
      leaseId: string,
      viewed: string | null,
      preset: string,
      rev: number,
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; value?: unknown; error?: unknown }>
  }).syncRemoteView(client.leaseId, sessionB.id, 'focus', 1, new AbortController().signal)
  await holdB.entered
  client.leaseOwner.cancelLease()
  await waitUntil('the lease is invalidated while the Agent resolves', () => host.service.activeLeaseCount() === 0)
  holdB.release()
  assert.deepEqual(await sync, { ok: true, value: { kind: 'refused', reason: 'lease-invalid' } },
    'an invalidated lease cannot commit after the resolution settles')
  assert.equal(host.presence.leaseRecordOf(client.leaseId), undefined)
})

test('presence collapses expected resolver refusals and propagates an internal resolution failure', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
  life.defer(() => peer.dispose())
  const invoke = async (viewedSessionId: string, revision: number) =>
    parsePresenceSyncResult(await host.ctx.typertGateway.invoke({
      namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
      method: 'syncView',
      args: { viewedSessionId, displayPreset: 'focus', revision },
      peer,
      signal: new AbortController().signal,
    }))

  host.sessionController.resolveAgent = async () => ({
    error: Object.assign(new Error('the Session is writer-held'), { code: 'session/writer-held' }),
  })
  assert.deepEqual(await invoke('cold-presence-writer-held', 1), { kind: 'refused', reason: 'session-not-live' },
    'an expected resolver refusal stays a session-not-live refusal')
  assert.equal(host.presence.recordOf(peer.id), undefined)

  host.sessionController.resolveAgent = async () => ({
    error: new RemoteError('gateway/internal', 'resume failed for cold-presence-internal', {}),
  })
  await assert.rejects(
    () => invoke('cold-presence-internal', 2),
    (error: unknown) => (error as { code?: unknown }).code === 'gateway/internal'
      && (error as { message?: unknown }).message === 'resume failed for cold-presence-internal',
    'an internal resolver failure surfaces with its real code instead of becoming session-not-live',
  )
  assert.equal(host.presence.recordOf(peer.id), undefined)
})

test('presence stops waiting for Host Agent resolution on invocation abort or Peer disposal', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  life.defer(() => { process.off('unhandledRejection', onUnhandled) })
  const run = async (mode: 'signal' | 'peer', outcome: 'resolve' | 'reject', id: string): Promise<void> => {
    const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
    life.defer(() => peer.dispose())
    const session = { id, header: {} as { origin?: string } }
    const agent = { session }
    const hold = makeHold()
    life.defer(() => hold.release())
    let lateFinished = false
    host.sessionController.resolveAgent = async sessionId => {
      hold.markEntered()
      await hold.gate
      lateFinished = true
      if (outcome === 'reject') throw new Error(`late resolver failure ${id}`)
      host.sessions.set(sessionId, session)
      host.agents.set(sessionId, agent)
      return { agent }
    }
    const abort = new AbortController()
    life.defer(() => abort.abort())
    const invocation = host.ctx.typertGateway.invoke({
      namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
      method: 'syncView',
      args: { viewedSessionId: id, displayPreset: 'focus', revision: 1 },
      peer,
      signal: abort.signal,
    })
    await hold.entered
    await flushTaskQueue()
    if (mode === 'signal') abort.abort(new Error('caller cancelled'))
    else await peer.dispose()
    const settled = await Promise.race([
      invocation.then(() => 'settled', () => 'settled'),
      // bounded negative observation window: cancellation must settle while the resolver hold is closed
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 1_000)),
    ])
    assert.equal(settled, 'settled', `${mode}: the cancelled invocation stops waiting for the resolver`)
    hold.release()
    await waitUntil(`${mode}/${outcome}: the late resolver settled`, () => lateFinished)
    await flushTaskQueue()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(host.presence.recordOf(peer.id), undefined, `${mode}: the late resolution commits nothing`)
    assert.equal(unhandled.length, 0, `${mode}/${outcome}: no unhandled rejection from the late resolver`)
  }
  await run('signal', 'resolve', 'cold-presence-abort-signal')
  await run('peer', 'resolve', 'cold-presence-abort-peer')
  await run('signal', 'reject', 'cold-presence-abort-reject-signal')
  await run('peer', 'reject', 'cold-presence-abort-reject-peer')
})

test('same-Peer second window cannot claim the pending draft ack; only the exact lease target and exact live watcher acknowledges', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const session1 = { id: 's1', header: {} as { origin?: string } }
  host.sessions.set('s1', session1)
  host.agents.set('s1', { session: session1 })
  const cookie = await loginCookie(host.loginUrl)
  const companionCookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const b = await mountLeaseClient(life, host, cookie)
  const companion = await mountLeaseClient(life, host, companionCookie)

  // Both windows view s1; A is the most recently accepted.
  const presenceB = createPromptPresenceClient({
    capability: b.remote.piTuiPromptPresence as never,
    localView: () => ({ viewedSessionId: 's1', displayPreset: 'focus' }),
    signal: new AbortController().signal,
    peerScope: b.context,
    leaseSource: b.leaseOwner,
    diag: QUIET_DIAG,
  })
  const presenceA = createPromptPresenceClient({
    capability: a.remote.piTuiPromptPresence as never,
    localView: () => ({ viewedSessionId: 's1', displayPreset: 'focus' }),
    signal: new AbortController().signal,
    peerScope: a.context,
    leaseSource: a.leaseOwner,
    diag: QUIET_DIAG,
  })
  assert.equal((await presenceB.ackCurrentView()).kind, 'confirmed')
  assert.equal((await presenceA.ackCurrentView()).kind, 'confirmed')

  const watcherAbort = new AbortController()
  life.defer(() => watcherAbort.abort())
  const draftA = a.remote.piTuiCompanionDraft as unknown as {
    watchRemote(leaseId: string, signal?: AbortSignal): AsyncIterable<unknown> & { dispose(): void }
    ackRemote(leaseId: string, requestId: string, outcome: string, signal?: AbortSignal): Promise<{ ok: boolean }>
  }
  const draftB = b.remote.piTuiCompanionDraft as unknown as typeof draftA
  const streamA = draftA.watchRemote(a.leaseId, watcherAbort.signal)
  const streamB = draftB.watchRemote(b.leaseId, watcherAbort.signal)
  const iterA = streamA[Symbol.asyncIterator]()
  const iterB = streamB[Symbol.asyncIterator]()
  const nextA = iterA.next()
  const nextB = iterB.next()
  nextA.catch(() => {})
  nextB.catch(() => {})
  await waitUntil('both raw lease watchers registered', () => host.draft.watcherCount() === 2)

  const quote = companion.remote.piTuiCompanionDraft as unknown as {
    insertQuote(request: unknown, signal?: AbortSignal): Promise<{ ok: boolean; value?: { outcome: string } }>
  }
  const quoteResult = quote.insertQuote({
    requestId: 'req-cross-window',
    targetSessionId: 's1',
    sourceSessionId: 's2',
    text: 'quoted text',
  })
  let settled = false
  void quoteResult.then(() => { settled = true }) // allowlist: test-local settlement flag only
  const delivery = await nextA
  assert.equal(delivery.done, false)
  assert.equal((delivery.value as { requestId: string }).requestId, 'req-cross-window')

  // B (same Peer, its own distinct lease) tries to claim A's pending ack. The
  // exact pending target is lease A, so B's lease can never claim it.
  await draftB.ackRemote(b.leaseId, 'req-cross-window', 'inserted')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(settled, false, 'a same-Peer second window cannot claim another lease ack')

  // The exact target lease acknowledges — now the relay settles.
  await draftA.ackRemote(a.leaseId, 'req-cross-window', 'inserted')
  const result = await quoteResult
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { outcome: 'inserted' })
  streamA.dispose()
  streamB.dispose()
})

test('a tokenless receipt bound after an empty reconcile recovers from live claims without another ready event', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountLeaseHost(life)
  const cookie = await loginCookie(host.loginUrl)
  const a = await mountLeaseClient(life, host, cookie)
  const initialLease = a.leaseId
  const originalCreate = host.sessionController.create
  const hold = makeHold()
  life.defer(() => hold.release())
  host.sessionController.create = async function (request) {
    hold.markEntered()
    await hold.gate
    return await originalCreate.call(host.sessionController, request)
  }
  life.defer(() => { host.sessionController.create = originalCreate })

  const scope = a.allocation.beginAcquisition()
  const grantPromise = scope.allocate({ kind: 'fresh', workspaceId: 'ws-empty', sessionId: 's-empty-reconcile' })
  await hold.entered

  // The old captured lease is invalidated and a NEW lease becomes ready; the
  // acquisition scope ends before the reply so the new-lease reconciliation is
  // empty (the allocation record does not exist yet).
  a.leaseOwner.cancelLease()
  const fresh = await a.leaseOwner.ensureLease()
  assert.notEqual(fresh.leaseId, initialLease)
  scope.end()
  await flushTaskQueue()

  hold.release()
  const grant = await grantPromise
  assert.equal(grant.sessionId, 's-empty-reconcile')
  const bound = scope.bind(grant, makeReference('s-empty-reconcile'))
  scope.end()

  await waitUntil('tokenless receipt recovered on the live lease from derived claims', () =>
    [...(host.allocation.leaseRecordOf(fresh.leaseId)?.claims.values() ?? [])].includes('s-empty-reconcile'))
  assert.equal(host.allocation.leaseRecordOf(initialLease), undefined)
  assert.equal(a.allocation.hasBoundClaim('s-empty-reconcile'), true)
  bound.release()
})
