/**
 * Headless Integration: the private `piTuiRemoteAccess` Host service over the
 * real official WebServer + Connection + authentication-token stack.
 *
 * The official `authentication-token` row is mounted without any Web roster:
 * `/web` is OFF (no `webApp`/`clientModules`/`officeKit`) and the service still
 * produces the official process login URL. A real token exchange yields a
 * browser cookie, and the owner-only root Fetch admission protects the
 * `/api/pi-tui.remote-host` route.
 *
 * @module @xmoon76/dsh-pi-tui/test/integration/remote-access-host
 */

import { hostConnection } from '../support/host-connection.ts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import * as AuthenticationToken from '@deepseek-ai/dsh-host-authentication-token'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { PiTuiRemoteAccessHostService } from '../../src/app/host/features/remote-access.ts'
import type { LocalRemoteHostIdentity } from '../../src/app/remote-process/local-remote-host-route.ts'
import {
  createLocalRemoteControlHandler,
  LOCAL_REMOTE_CONTROL_ROUTE,
  parseLocalRemoteControlReply,
} from '../../src/app/remote-process/local-remote-control-route.ts'
import {
  createLocalRemoteHostHandler,
  LOCAL_REMOTE_HOST_ROUTE,
  parseLocalRemoteHostIdentity,
  parseLocalRemoteHostIdentityV2,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import {
  authenticateRemoteClient,
  type HiddenTtyInput,
} from '../../src/app/remote-process/remote-auth.ts'
import { createRemoteCredentialStore } from '../../src/app/remote-process/remote-credential-store.ts'
import {
  PI_TUI_HOST_NETWORK_FACTS,
  type PiTuiHostNetworkFacts,
} from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const INSTANCE = '11111111-1111-4111-8111-111111111111'
const SCOPE_ID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const ANCHOR = fileURLToPath(new URL('../../package.json', import.meta.url))
const DSH_VERSION = '0.3.0-rc.5'

class FakeTty extends EventEmitter implements HiddenTtyInput {
  isTTY = true
  isRaw = false
  paused = false
  readonly rawCalls: boolean[] = []
  setRawMode(value: boolean): void {
    this.rawCalls.push(value)
    this.isRaw = value
  }
  pause(): void { this.paused = true }
  resume(): void { this.paused = false }
}

class CaptureSink {
  text = ''
  write(text: string): boolean {
    this.text += text
    return true
  }
}

async function waitUntil(label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise<void>(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Minimum in-memory credential owner the mounted Connection plugin needs. */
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

/** One owner invocation record as the Gateway builds it. */
function ownerInvocation(): unknown {
  const signal = new AbortController().signal
  return { peer: { id: 'peer-owner', principal: { kind: 'owner' }, signal }, signal }
}

interface HostStack {
  readonly ctx: Context
  readonly origin: string
  readonly service: PiTuiRemoteAccessHostService
}

async function mountHost(
  life: TestLifecycle,
  options: {
    readonly bindHost?: string
    readonly publicUrl?: string
    readonly trustedHosts?: string[]
  } = {},
): Promise<HostStack> {
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: options.bindHost ?? '127.0.0.1', port: 0 })
  provideBrowserCredentialsFixture(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService, { websocketHeartbeatIntervalMs: 50 })
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  await ctx.plugin(AuthenticationToken)
  const origin = (ctx.get('webServer') as { getOrigin(): string }).getOrigin()
  const facts: PiTuiHostNetworkFacts = {
    publicUrl: options.publicUrl ?? '',
    trustedHosts: options.trustedHosts ?? [],
    webserverOverridden: false,
    advertisedBaseUrl: options.publicUrl === undefined || options.publicUrl === ''
      ? `${origin}/`
      : options.publicUrl.endsWith('/') ? options.publicUrl : `${options.publicUrl}/`,
  }
  ctx.provide(PI_TUI_HOST_NETWORK_FACTS, facts)
  Object.defineProperty(ctx, 'invocation', { configurable: true, value: ownerInvocation() })
  const service = new PiTuiRemoteAccessHostService(ctx)
  return { ctx, origin, service }
}

function remoteHostIdentity(origin: string, advertisedBaseUrl = `${origin}/`): LocalRemoteHostIdentity {
  return {
    schema: 1,
    protocol: LOCAL_PROTOCOL,
    instanceId: INSTANCE,
    bundleVersion: '0.0.0-test',
    dshVersion: '0.3.0-rc.5',
    buildId: 'a'.repeat(64),
    hostPlatform: 'linux',
    advertisedBaseUrl,
  }
}

test('with Web OFF the real AuthenticationToken stack yields the advertised login URL and cookie', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountHost(life)
  const port = new URL(host.origin).port
  assert.equal(host.ctx.reflect.get('webApp'), undefined, 'no Web SPA service is mounted')
  assert.equal(host.ctx.reflect.get('clientModules'), undefined)
  assert.equal(host.ctx.reflect.get('piTuiWebAccess'), undefined, 'the Web toggle is not involved')

  const status = await host.service.getStatus()
  assert.deepEqual(status, {
    bindHost: '127.0.0.1',
    port: Number(port),
    listenOrigin: host.origin,
    publicUrl: '',
    trustedHosts: [],
    advertisedBaseUrl: `${host.origin}/`,
    reachability: 'local-only',
    webserverOverridden: false,
  })
  assert.doesNotMatch(JSON.stringify(status), /token|secret/u)

  const login = await host.service.getLoginUrl(undefined)
  const loginUrl = new URL(login.url)
  assert.equal(loginUrl.origin, host.origin)
  assert.equal(loginUrl.pathname, '/')
  assert.equal(loginUrl.searchParams.getAll('token').length, 1)
  assert.notEqual(loginUrl.searchParams.get('token'), '')

  // A caller-supplied loopback base is trusted and yields the same link.
  assert.deepEqual(await host.service.getLoginUrl({ baseUrl: `${host.origin}/` }), login)
  await assert.rejects(
    host.service.getLoginUrl({ baseUrl: 'https://untrusted.example/' }),
    /not trusted/u,
  )

  // Exchange the login URL for the real browser cookie and prove the
  // owner-only exact remote-host route is live behind the official admission.
  const exchangeInit: RequestInit & { cache: 'no-store' } = { redirect: 'manual', cache: 'no-store' }
  const exchange = await fetch(login.url, exchangeInit)
  assert.equal(exchange.status, 303)
  const setCookie = exchange.headers.getSetCookie()[0]
  assert.ok(setCookie !== undefined && setCookie !== '', 'the exchange sets a browser cookie')
  await exchange.body?.cancel()
  const cookie = setCookie.split(';', 1)[0]!
  const unregister = hostConnection(host.ctx).fetch.register({
    path: LOCAL_REMOTE_HOST_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: createLocalRemoteHostHandler(remoteHostIdentity(host.origin), SCOPE_ID),
  })
  try {
    const admitted = await fetch(`${host.origin}${LOCAL_REMOTE_HOST_ROUTE}`, { headers: { cookie } })
    assert.equal(admitted.status, 200)
    assert.ok(admitted.headers.get('cache-control')?.includes('no-store'))
    assert.deepEqual(parseLocalRemoteHostIdentity(await admitted.json()), remoteHostIdentity(host.origin))
    const explicit = await fetch(`${host.origin}${LOCAL_REMOTE_HOST_ROUTE}?schema=2`, { headers: { cookie } })
    assert.equal(explicit.status, 200)
    assert.deepEqual(parseLocalRemoteHostIdentityV2(await explicit.json()), {
      ...remoteHostIdentity(host.origin),
      schema: 2,
      scopeId: SCOPE_ID,
    })
    const refused = await fetch(`${host.origin}${LOCAL_REMOTE_HOST_ROUTE}`)
    assert.ok([401, 403].includes(refused.status), 'the exact route rejects a request with no admitted peer')
    assert.equal((await refused.text()).includes(SCOPE_ID), false, 'a rejected response carries no scope metadata')
  } finally {
    await unregister()
  }

  // The non-owner gate runs before any network read or official URL emit.
  const viewerSignal = new AbortController().signal
  Object.defineProperty(host.ctx, 'invocation', {
    configurable: true,
    value: { peer: { id: 'peer-viewer', principal: { kind: 'viewer' }, signal: viewerSignal }, signal: viewerSignal },
  })
  await assert.rejects(host.service.getLoginUrl(undefined), /Owner peer/u)
  await assert.rejects(host.service.getStatus(), /Owner peer/u)
})

test('provided baseUrl respects bindHost/trustedHosts and the exact advertised entry path', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountHost(life, {
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example'],
  })
  const status = await host.service.getStatus()
  assert.equal(status.reachability, 'public-url')
  assert.equal(status.advertisedBaseUrl, 'https://proxy.example/ui/')
  assert.deepEqual(status.trustedHosts, ['proxy.example'])

  const login = await host.service.getLoginUrl(undefined)
  assert.match(login.url, /^https:\/\/proxy\.example\/ui\/\?token=.+/u)
  assert.deepEqual(await host.service.getLoginUrl({ baseUrl: 'https://proxy.example/ui/' }), login)
  const rootPath = await host.service.getLoginUrl({ baseUrl: 'https://proxy.example/' })
  assert.match(rootPath.url, /^https:\/\/proxy\.example\/\?token=.+/u,
    'an explicitly requested trusted base keeps its own exact entry pathname')
  await assert.rejects(
    host.service.getLoginUrl({ baseUrl: 'https://untracked.example/ui/' }),
    /not trusted/u,
  )
  await assert.rejects(
    host.service.getLoginUrl({ baseUrl: 'https://proxy.example/ui/?x=1' }),
    /publicUrl/u,
  )
})

test('an IPv6 loopback listener round-trips through status and the official login URL', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountHost(life, { bindHost: '::1' })
  const status = await host.service.getStatus()
  const port = new URL(host.origin).port
  assert.equal(status.bindHost, '::1')
  assert.equal(status.listenOrigin, `http://[::1]:${port}`)
  assert.equal(status.reachability, 'local-only')
  const login = await host.service.getLoginUrl(undefined)
  assert.match(login.url, new RegExp(`^http://\\[::1\\]:${port}/\\?token=.+$`, 'u'))
  const exchange = await fetch(login.url, { redirect: 'manual' })
  assert.equal(exchange.status, 303)
  await exchange.body?.cancel()
})

test('provided baseUrl trust follows the plaintext listener trustedHosts matrix', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const allowed = await mountHost(life, {
    publicUrl: 'https://dsh.example.com/',
    trustedHosts: ['dsh.example.com'],
  })
  const login = await allowed.service.getLoginUrl({ baseUrl: 'https://dsh.example.com/' })
  assert.match(login.url, /^https:\/\/dsh\.example\.com\/\?token=.+/u)

  const denied = await mountHost(life, {
    publicUrl: 'https://dsh.example.com/',
    trustedHosts: ['dsh.example.com:443'],
  })
  await assert.rejects(
    denied.service.getLoginUrl({ baseUrl: 'https://dsh.example.com/' }),
    /not trusted/u,
    'a plaintext Host cannot honor the explicit https-port entry; the port-less entry is the valid reverse-proxy form',
  )
})

test('the owner-only local remote-control route answers status and link with Web OFF', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountHost(life)
  const expectedStatus = await host.service.getStatus()
  const login = await host.service.getLoginUrl(undefined)
  const exchangeInit: RequestInit & { cache: 'no-store' } = { redirect: 'manual', cache: 'no-store' }
  const exchange = await fetch(login.url, exchangeInit)
  assert.equal(exchange.status, 303)
  const setCookie = exchange.headers.getSetCookie()[0]
  assert.ok(setCookie !== undefined && setCookie !== '')
  await exchange.body?.cancel()
  const cookie = setCookie.split(';', 1)[0]!

  const unregister = (host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }).fetch.register({
    path: LOCAL_REMOTE_CONTROL_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: createLocalRemoteControlHandler(INSTANCE, host.service),
  })
  life.defer(async () => { await unregister() })

  const post = async (op: 'status' | 'link', withCookie = true, instanceId = INSTANCE) => await fetch(
    `${host.origin}${LOCAL_REMOTE_CONTROL_ROUTE}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(withCookie ? { cookie } : {}) },
      body: JSON.stringify({ schema: 1, instanceId, op }),
    },
  )

  assert.equal(host.ctx.reflect.get('webApp'), undefined, 'Web OFF: no Web SPA service')
  assert.equal(host.ctx.reflect.get('piTuiWebAccess'), undefined, 'the route does not use the Web toggle')

  const refused = await post('status', false)
  assert.ok([401, 403].includes(refused.status), 'the route rejects a request with no owner peer')
  await refused.body?.cancel()

  const wrongInstance = await post('status', true, '22222222-2222-4222-8222-222222222222')
  assert.equal(wrongInstance.status, 409)
  assert.deepEqual(await wrongInstance.json(), { schema: 1, error: 'REMOTE_INSTANCE_MISMATCH' })

  // An exact-Fetch handler has no Typert Remote invocation on this Context; the
  // official Connection owner admission is the gate for these route entries.
  Object.defineProperty(host.ctx, 'invocation', { configurable: true, value: undefined })

  const statusResponse = await post('status')
  assert.equal(statusResponse.status, 200)
  assert.match(statusResponse.headers.get('cache-control') ?? '', /no-store/u)
  const statusReply = parseLocalRemoteControlReply(await statusResponse.text())
  assert.equal(statusReply.kind, 'status')
  if (statusReply.kind !== 'status') return
  assert.equal(statusReply.instanceId, INSTANCE)
  assert.deepEqual(statusReply.status, expectedStatus)

  const linkResponse = await post('link')
  assert.equal(linkResponse.status, 200)
  const linkReply = parseLocalRemoteControlReply(await linkResponse.text())
  assert.equal(linkReply.kind, 'link')
  if (linkReply.kind !== 'link') return
  assert.equal(linkReply.instanceId, INSTANCE)
  assert.equal(linkReply.advertisedBaseUrl, expectedStatus.advertisedBaseUrl)
  const parsed = new URL(linkReply.url)
  const advertised = new URL(expectedStatus.advertisedBaseUrl)
  assert.equal(parsed.origin, advertised.origin)
  assert.equal(parsed.pathname, advertised.pathname)
  assert.equal(parsed.searchParams.getAll('token').length, 1)
  assert.notEqual(parsed.searchParams.get('token'), '')
})

test('real interactive exchange and cached precheck authenticate against the official Host stack', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountHost(life)
  const identity = remoteHostIdentity(host.origin)
  const unregister = (host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }).fetch.register({
    path: LOCAL_REMOTE_HOST_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: createLocalRemoteHostHandler(identity, SCOPE_ID),
  })
  life.defer(async () => { await unregister() })
  const home = life.tempDir('remote-auth-real-')
  const baseUrl = `${host.origin}/`
  const login = await host.service.getLoginUrl(undefined)
  const tty = new FakeTty()
  const stderr = new CaptureSink()
  const auth = authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl,
    policy: 'tui',
    dshHome: home,
    stdin: tty,
    stderr,
  })
  await waitUntil('interactive credential prompt', () => tty.listenerCount('data') > 0)
  tty.emit('data', `${login.url}\r`)
  const session = await auth
  life.defer(() => session.dispose())
  const expectedIdentity = { ...identity, schema: 2 as const, scopeId: SCOPE_ID }
  assert.deepEqual(session.identity, expectedIdentity)
  assert.equal(session.cookieSource.current().revision, 1)
  assert.equal(stderr.text.includes(login.url) || stderr.text.includes('?token='), false)
  assert.deepEqual(tty.rawCalls, [true, false])
  const cachePath = `${home}/pi-tui-remote/credentials.json`
  if (process.platform !== 'win32') assert.equal(statSync(cachePath).mode & 0o777, 0o600)
  const stored = await session.store.read(baseUrl)
  assert.ok(stored !== undefined)
  assert.match(stored.cookie, /^[^=;]+=[^;]+$/u)
  assert.equal(stored.cookie, session.cookieSource.current().cookie)

  // A fresh Client with the same cache prechecks the real Host identity and
  // never prompts or alters the raw TTY.
  const cachedTty = new FakeTty()
  const cachedStderr = new CaptureSink()
  const cached = await authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl,
    policy: 'tui',
    dshHome: home,
    store: session.store,
    stdin: cachedTty,
    stderr: cachedStderr,
  })
  life.defer(() => cached.dispose())
  assert.deepEqual(cached.identity, expectedIdentity)
  assert.equal(cached.cookieSource.current().cookie, stored.cookie)
  assert.equal(cached.ownedCacheRevision, stored.revision)
  assert.deepEqual(cachedTty.rawCalls, [])
  assert.equal(cachedStderr.text, '')
})

test('background renewal exchanges a real Host login URL and conditionally updates the cache', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountHost(life)
  const identity = remoteHostIdentity(host.origin)
  const unregister = (host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }).fetch.register({
    path: LOCAL_REMOTE_HOST_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: createLocalRemoteHostHandler(identity, SCOPE_ID),
  })
  life.defer(async () => { await unregister() })
  const baseUrl = `${host.origin}/`
  const login = await host.service.getLoginUrl(undefined)
  const exchangeInit: RequestInit & { cache: 'no-store' } = { redirect: 'manual', cache: 'no-store' }
  const exchange = await fetch(login.url, exchangeInit)
  assert.equal(exchange.status, 303)
  const setCookie = exchange.headers.getSetCookie()[0]
  assert.ok(setCookie !== undefined)
  await exchange.body?.cancel()
  const cookie = setCookie.split(';', 1)[0]!
  const home = life.tempDir('remote-auth-renew-real-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const now = Date.now()
  const seeded = await store.commit({
    baseUrl,
    expected: { kind: 'absent' },
    fields: { cookie, expiresAtMs: now + 1_200, maxAgeMs: 1_200, updatedAtMs: now },
  })
  assert.equal(seeded.saved, true)
  const tty = new FakeTty()
  const session = await authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl,
    policy: 'tui',
    dshHome: home,
    store,
    stdin: tty,
    stderr: new CaptureSink(),
  })
  life.defer(() => session.dispose())
  assert.deepEqual(tty.rawCalls, [], 'fresh cached precheck does not prompt')
  assert.equal(session.cookieSource.current().cookie, cookie)
  const generationSnapshot = { id: 1 }
  const renewal = session.startRenewal({
    getLoginUrl: async request => ({ ok: true as const, value: await host.service.getLoginUrl({ baseUrl: request.baseUrl }) }),
    generation: { getSnapshot: () => generationSnapshot, subscribe: () => () => {} },
    onAuthFailure: error => { throw error },
  })
  life.defer(() => renewal.dispose())
  await waitUntil('real Host renewal advances the memory cookie', () => session.cookieSource.current().revision >= 2, 15_000)
  await waitUntil('real Host renewal updates the conditional cache', async () => {
    const current = await store.read(baseUrl)
    return current !== undefined && current.cookie !== cookie && current.revision === session.ownedCacheRevision
  })
  const renewed = await store.read(baseUrl)
  assert.ok(renewed !== undefined)
  assert.notEqual(renewed.cookie, cookie)
  assert.equal(renewed.cookie, session.cookieSource.current().cookie)
  assert.equal(renewed.revision, session.ownedCacheRevision)
  assert.ok(session.expiresAtMs > now + 1_000, 'the renewed cookie carries the Host Max-Age lifetime')
  assert.equal(tty.rawCalls.length, 0)
})
