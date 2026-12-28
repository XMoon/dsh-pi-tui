/**
 * Headless Integration: the REMOTE transport against a real reverse-proxy
 * subpath (`/ui/`), its 401/403 fatal semantics and its identity fence.
 *
 * The Host is the real official stack (WebServer + Connection + Typert Gateway
 * + authentication-token browser login + api-remotes). A real local HTTP/WS
 * proxy maps `/ui/*` to the Host root, so the official Node Client Connection
 * and the official mux run through a subpath for real.
 *
 * @module @xmoon76/dsh-pi-tui/test/integration/remote-transport-subpath
 */

import assert from 'node:assert/strict'
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import { test } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { apply as applyApiRemotes, inject as apiRemotesInject } from '@deepseek-ai/dsh-api-remotes'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import * as AuthenticationToken from '@deepseek-ai/dsh-host-authentication-token'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { PiTuiRemoteClientHostService } from '../../src/app/host/features/remote-client.ts'
import { PiTuiRemoteAccessHostService } from '../../src/app/host/features/remote-access.ts'
import {
  createLocalRemoteHostHandler,
  LOCAL_REMOTE_HOST_ROUTE,
  type LocalRemoteHostIdentity,
  type LocalRemoteHostIdentityV2,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import {
  installLocalTransport,
  RemoteAuthFailureError,
  type RemoteCookieSource,
} from '../../src/app/remote-process/local-transport.ts'
import { loadOfficialClientModulesOnce } from '../../src/app/remote/client-runtime.ts'
import { createRemoteLeaseOwner } from '../../src/app/remote/remote-lease-owner.ts'
import { PI_TUI_HOST_CONTRIBUTION, PI_TUI_CLIENT_CONTRIBUTION } from '../../src/runtime/remote/pi-tui-remote-contribution.ts'
import { PI_TUI_HOST_NETWORK_FACTS } from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const DSH_VERSION = '0.3.0-rc.5'
const INSTANCE = '33333333-3333-4333-8333-333333333333'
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

function waitUntil(label: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const tick = (): void => {
      if (predicate()) { resolve(); return }
      if (Date.now() - startedAt > timeoutMs) { reject(new Error(`timed out waiting for ${label}`)); return }
      setTimeout(tick, 10)
    }
    tick()
  })
}

interface SubpathHost {
  readonly ctx: Context
  readonly origin: string
  readonly identity: LocalRemoteHostIdentityV2
  readonly remoteAccess: PiTuiRemoteAccessHostService
  readonly leaseService: PiTuiRemoteClientHostService
  replaceIdentity(next: LocalRemoteHostIdentityV2): Promise<void>
}

async function mountSubpathHost(life: TestLifecycle): Promise<SubpathHost> {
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

  life.defer(ctx.typert.register(PI_TUI_HOST_CONTRIBUTION))
  const fibers: Fiber[] = []
  let leaseService!: PiTuiRemoteClientHostService
  const leaseFiber = ctx.inject(PiTuiRemoteClientHostService.inject, pluginCtx => {
    leaseService = new PiTuiRemoteClientHostService(pluginCtx)
  })
  fibers.push(leaseFiber)
  await leaseFiber
  let remoteAccess!: PiTuiRemoteAccessHostService
  const accessFiber = ctx.inject(PiTuiRemoteAccessHostService.inject, pluginCtx => {
    remoteAccess = new PiTuiRemoteAccessHostService(pluginCtx)
  })
  fibers.push(accessFiber)
  await accessFiber
  life.defer(async () => {
    for (const fiber of [...fibers].reverse()) await fiber.dispose()
  })

  ctx.provide(PI_TUI_HOST_NETWORK_FACTS, {
    publicUrl: '',
    trustedHosts: [],
    webserverOverridden: false,
    advertisedBaseUrl: `${origin}/`,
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
  const connection = ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  const registerIdentity = (current: LocalRemoteHostIdentityV2): () => void | Promise<void> =>
    connection.fetch.register({
      path: LOCAL_REMOTE_HOST_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: createLocalRemoteHostHandler({
        schema: 1,
        protocol: current.protocol,
        instanceId: current.instanceId,
        bundleVersion: current.bundleVersion,
        dshVersion: current.dshVersion,
        buildId: current.buildId,
        hostPlatform: current.hostPlatform,
        advertisedBaseUrl: current.advertisedBaseUrl,
      }, current.scopeId),
    })
  let unregisterIdentity = registerIdentity(identityV2)
  life.defer(async () => { await unregisterIdentity() })
  const replaceIdentity = async (next: LocalRemoteHostIdentityV2): Promise<void> => {
    await unregisterIdentity()
    unregisterIdentity = registerIdentity(next)
  }

  const priorInvocation = Object.getOwnPropertyDescriptor(ctx, 'invocation')
  Object.defineProperty(ctx, 'invocation', { configurable: true, value: ownerInvocation() })
  life.defer(() => {
    if (priorInvocation === undefined) delete (ctx as unknown as { invocation?: unknown }).invocation
    else Object.defineProperty(ctx, 'invocation', priorInvocation)
  })
  return { ctx, origin, identity: identityV2, remoteAccess, leaseService, replaceIdentity }
}

interface SubpathProxy {
  readonly baseUrl: string
  readonly requests: string[]
  readonly upgrades: string[]
}

function startSubpathProxy(life: TestLifecycle, origin: string): Promise<SubpathProxy> {
  const target = new URL(String(origin))
  const port = Number(target.port)
  const requests: string[] = []
  const upgrades: string[] = []
  const sockets = new Set<Duplex>()
  const server = createHttpServer((req, res) => {
    requests.push(req.url ?? '')
    if (!(req.url ?? '').startsWith('/ui/')) {
      res.writeHead(404)
      res.end('outside subpath')
      return
    }
    const path = (req.url ?? '').slice('/ui'.length)
    const upstream = httpRequest({
      hostname: target.hostname,
      port,
      path,
      method: req.method,
      headers: { ...req.headers, host: req.headers.host ?? target.host },
    }, upstreamRes => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
    })
    upstream.on('error', () => { try { res.destroy() } catch { /* closed */ } })
    req.pipe(upstream)
  })
  server.on('upgrade', (req, socket, head) => {
    requests.push(req.url ?? '')
    upgrades.push(req.url ?? '')
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    if (!(req.url ?? '').startsWith('/ui/')) {
      socket.destroy()
      return
    }
    const path = (req.url ?? '').slice('/ui'.length)
    const upstream = netConnect(port, target.hostname, () => {
      const lines = [`${req.method ?? 'GET'} ${path} HTTP/${req.httpVersion}`]
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  life.defer(() => new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy()
    server.close(() => resolve())
    server.closeAllConnections?.()
  }))
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') { reject(new Error('proxy did not bind')); return }
      resolve({ baseUrl: `http://127.0.0.1:${address.port}/ui/`, requests, upgrades })
    })
    server.once('error', reject)
  })
}

async function exchangeLoginUrl(loginUrl: string): Promise<string> {
  const response = await fetch(loginUrl, { redirect: 'manual' })
  assert.equal(response.status, 303)
  const setCookie = response.headers.getSetCookie()[0]
  assert.ok(setCookie !== undefined && setCookie !== '')
  await response.body?.cancel()
  return setCookie.split(';', 1)[0]!
}

interface RemoteClientHandle {
  readonly context: Context
  readonly transport: Awaited<ReturnType<typeof installLocalTransport>>
  readonly remote: { piTuiRemoteClient: never; piTuiRemoteAccess: never; piTuiCompanionDraft: never }
  readonly leaseOwner: ReturnType<typeof createRemoteLeaseOwner>
  readonly fatalErrors: unknown[]
  readonly cookieState: { revision: number }
}

async function mountSubpathClient(
  life: TestLifecycle,
  options: {
    readonly baseUrl: string
    readonly cookie: string
    readonly dshVersion?: string
    readonly identity: LocalRemoteHostIdentityV2
  },
): Promise<RemoteClientHandle> {
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const modules = await loadOfficialClientModulesOnce()
  const cookieState = { revision: 1 }
  const cookieSource: RemoteCookieSource = {
    current: () => ({ cookie: options.cookie, revision: cookieState.revision }),
  }
  const fatalErrors: unknown[] = []
  const transport = await installLocalTransport(context, {
    mode: 'remote',
    baseUrl: options.baseUrl,
    cookieSource,
    dshVersion: options.dshVersion ?? DSH_VERSION,
    expectedIdentity: options.identity,
    dshAnchor: '/nonexistent-anchor',
    modulesOverride: modules as never,
    diag: QUIET_DIAG,
    onFatal: error => { fatalErrors.push(error) },
  })
  life.defer(() => transport.dispose())
  await transport.awaitReady()
  const remote = context.get('remote') as unknown as {
    $mount(contribution: unknown): Promise<() => void>
  } & RemoteClientHandle['remote']
  await remote.$mount(PI_TUI_CLIENT_CONTRIBUTION)
  const leaseOwner = createRemoteLeaseOwner({
    capability: remote.piTuiRemoteClient,
    generation: transport.connection.generation,
    diag: QUIET_DIAG,
  })
  life.defer(() => leaseOwner.dispose())
  await waitUntil('lease owner admitted the first lease', () => leaseOwner.getSnapshot() !== undefined)
  return { context, transport, remote, leaseOwner, fatalErrors, cookieState }
}

test('a reverse-proxy /ui/ subpath carries RPC, WS mux, file upload, export ZIP and Markdown', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  assert.match(login.url, /^http:\/\/127\.0\.0\.1:\d+\/ui\/\?token=/u)
  const cookie = await exchangeLoginUrl(login.url)

  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  assert.equal(host.leaseService.activeLeaseCount(), 1)
  assert.ok(proxy.upgrades.includes('/ui/api/remote.mux'), 'the official mux upgrade stays under /ui/')
  assert.ok(proxy.requests.includes('/ui/api/pi-tui.remote-host?schema=2'), 'the identity probe stays under /ui/ and selects schema 2')

  // A real unary RPC through the Gateway over the subpath.
  const statusResult = await (client.remote.piTuiRemoteAccess as unknown as {
    getStatus(): Promise<{ ok: boolean; value?: { bindHost: string; port: number } }>
  }).getStatus()
  assert.equal(statusResult.ok, true)
  assert.equal(statusResult.value?.bindHost, '127.0.0.1')

  // Register the three Host exact-fetch routes the archive adapters address.
  const connection = host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  for (const [path, method] of [
    ['/api/session/uploadFileBinary', 'POST'],
    ['/api/session.export', 'GET'],
    ['/api/session.markdown', 'GET'],
  ] as const) {
    const unregister = connection.fetch.register({
      path,
      methods: [method],
      requestBody: 'buffered',
      fetch: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
    })
    life.defer(async () => { await unregister() })
  }
  const upload = await client.transport.authenticatedFetch('/api/session/uploadFileBinary', { method: 'POST', body: 'x' })
  assert.equal(upload.status, 200)
  await upload.body?.cancel()
  const exportZip = await client.transport.authenticatedFetch('/api/session.export')
  assert.equal(exportZip.status, 200)
  await exportZip.body?.cancel()
  const markdown = await client.transport.authenticatedFetch('/api/session.markdown')
  assert.equal(markdown.status, 200)
  await markdown.body?.cancel()
  for (const path of ['/api/session/uploadFileBinary', '/api/session.export', '/api/session.markdown']) {
    assert.ok(proxy.requests.includes(`/ui${path}`), `${path} stayed under the /ui/ subpath`)
  }
  assert.ok(proxy.requests.includes('/ui/api/piTuiRemoteAccess/getStatus'), 'the RPC was under /ui/')
  assert.ok(proxy.requests.every(url => url.startsWith('/ui/')), 'no request escaped the /ui/ subpath')

  // Escape attempts are refused before any network dispatch.
  const before = proxy.requests.length
  await assert.rejects(client.transport.authenticatedFetch('//evil.example/x'), /protocol-relative/u)
  await assert.rejects(client.transport.authenticatedFetch('/../escape'), /outside the authenticated base/u)
  await assert.rejects(client.transport.authenticatedFetch('https://evil.example/x'), /outside the authenticated base/u)
  assert.equal(proxy.requests.length, before, 'refused URLs never reached the proxy')
})

test('a CURRENT HTTP 401 is a synchronous fatal: all handles close and no request or reconnect follows', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  const cookie = await exchangeLoginUrl(login.url)
  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  const connection = host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  const unregister = connection.fetch.register({
    path: '/api/session.test401',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async () => new Response('unauthorized', { status: 401 }),
  })
  life.defer(async () => { await unregister() })

  const response = await client.transport.authenticatedFetch('/api/session.test401', { method: 'POST', body: 'write-once' })
  assert.equal(response.status, 401)
  await response.body?.cancel()
  assert.equal(client.fatalErrors.length, 1)
  const fatal = client.fatalErrors[0]
  assert.ok(fatal instanceof RemoteAuthFailureError)
  assert.equal(fatal.kind, 'expired')
  assert.equal(fatal.status, 401)
  assert.equal(fatal.code, 'HOST_AUTH_FAILED')

  await waitUntil('all wrappers and sockets close on the fatal', () => {
    const status = client.transport.status()
    return status.activeWrappers === 0 && status.liveSockets === 0
  })
  const afterFatal = proxy.requests.length
  await assert.rejects(client.transport.authenticatedFetch('/api/session.markdown'), /authentication expired|has failed|disposed/u)
  // Bounded negative observation window: a reconnect attempt would have hit
  // the proxy within this window if the fatal guard were not synchronous.
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(proxy.requests.length, afterFatal, 'no reconnect or write replay happens after the fatal')
  assert.equal(proxy.requests.filter(url => url === '/ui/api/session.test401').length, 1, 'the write request is never replayed')
})

test('a CURRENT HTTP 403 is distinguished as access-denied (not an expired login)', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  const cookie = await exchangeLoginUrl(login.url)
  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  const connection = host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  const unregister = connection.fetch.register({
    path: '/api/session.test403',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => new Response('forbidden', { status: 403 }),
  })
  life.defer(async () => { await unregister() })
  const response = await client.transport.authenticatedFetch('/api/session.test403')
  assert.equal(response.status, 403)
  await response.body?.cancel()
  const fatal = client.fatalErrors[0]
  assert.ok(fatal instanceof RemoteAuthFailureError)
  assert.equal(fatal.kind, 'access-denied')
  assert.equal(fatal.status, 403)
  assert.match(fatal.message, /access denied/u)
  assert.doesNotMatch(fatal.message, /expired/u)
})

test('a STALE-revision 401 does not kill a newer cookie revision', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  const cookie = await exchangeLoginUrl(login.url)
  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  const connection = host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  let entered!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const unregister = connection.fetch.register({
    path: '/api/session.stale401',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      entered()
      await gate
      return new Response('unauthorized', { status: 401 })
    },
  })
  life.defer(async () => { await unregister() })
  life.defer(release)

  const pending = client.transport.authenticatedFetch('/api/session.stale401')
  await enteredPromise
  client.cookieState.revision += 1 // a newer cookie revision landed during dispatch
  release()
  const response = await pending
  assert.equal(response.status, 401)
  await response.body?.cancel()
  assert.equal(client.fatalErrors.length, 0, 'a stale-revision 401 only fails its own call')
  // The transport is still live: a fresh request with the current revision works.
  const okRoute = connection.fetch.register({
    path: '/api/session.stale-ok',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => new Response('ok', { status: 200 }),
  })
  life.defer(async () => { await okRoute() })
  const markdown = await client.transport.authenticatedFetch('/api/session.stale-ok')
  assert.equal(markdown.status, 200)
  await markdown.body?.cancel()
})

test('a STALE-generation 401 does not kill the newer generation', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  const cookie = await exchangeLoginUrl(login.url)
  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  const connection = host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  let entered!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const unregister = connection.fetch.register({
    path: '/api/session.stalegen401',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      entered()
      await gate
      return new Response('unauthorized', { status: 401 })
    },
  })
  life.defer(async () => { await unregister() })
  life.defer(release)
  const pending = client.transport.authenticatedFetch('/api/session.stalegen401')
  await enteredPromise
  const before = client.transport.connection.generation.getSnapshot()
  client.transport.connection.reconnect()
  // The 401 must arrive only AFTER the NEW connected generation exists: a
  // plain disconnect no longer advances the dispatch fence.
  await waitUntil('the reconnected generation is live again', () => {
    const generation = client.transport.connection.generation.getSnapshot()
    return generation !== undefined && generation !== before
  })
  release()
  const response = await pending
  assert.equal(response.status, 401)
  await response.body?.cancel()
  assert.equal(client.fatalErrors.length, 0, 'a stale-generation 401 only fails its own call')
})

test('a reconnect whose Host instanceId changes fails closed', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  const cookie = await exchangeLoginUrl(login.url)
  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  assert.equal(client.fatalErrors.length, 0)

  await host.replaceIdentity({ ...host.identity, instanceId: '44444444-4444-4444-8444-444444444444' })
  client.transport.connection.reconnect()
  await waitUntil('the identity drift fatal fires', () => client.fatalErrors.length === 1, 10_000)
  const fatal = client.fatalErrors[0]
  assert.ok(fatal instanceof Error)
  assert.equal((fatal as { code?: string }).code, 'HOST_IDENTITY_MISMATCH')
  await assert.rejects(client.transport.authenticatedFetch('/api/session.markdown'), /identity does not match|has failed|disposed/u)
})

test('WS upgrade 401/403 is a synchronous fatal with zero further upgrade attempts', { timeout: 60_000 }, async t => {
  for (const status of [401, 403] as const) {
    const life = testLifecycle({ after: t.onTestFinished })
    let attempts = 0
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      if (url.pathname === '/api/pi-tui.remote-host' && url.searchParams.getAll('schema').length === 1
        && url.searchParams.get('schema') === '2') {
        const identity: LocalRemoteHostIdentity = {
          schema: 1,
          protocol: LOCAL_PROTOCOL,
          instanceId: INSTANCE,
          bundleVersion: '0.0.0-test',
          dshVersion: DSH_VERSION,
          buildId: 'a'.repeat(64),
          hostPlatform: 'linux',
          advertisedBaseUrl: 'http://127.0.0.1/',
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(identity))
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.on('upgrade', (req, socket) => {
      attempts += 1
      socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    })
    life.defer(() => new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    }))
    const origin = await new Promise<string>((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address === null || typeof address === 'string') { reject(new Error('no address')); return }
        resolve(`http://127.0.0.1:${address.port}/`)
      })
      server.once('error', reject)
    })
    const context = new Context()
    life.defer(() => context.fiber.dispose())
    const modules = await loadOfficialClientModulesOnce()
    const transport = await installLocalTransport(context, {
      mode: 'remote',
      baseUrl: origin,
      cookieSource: { current: () => ({ cookie: 'a=b', revision: 1 }) },
      dshVersion: DSH_VERSION,
      expectedIdentity: {
        schema: 1,
        protocol: LOCAL_PROTOCOL,
        instanceId: INSTANCE,
        bundleVersion: '0.0.0-test',
        dshVersion: DSH_VERSION,
        buildId: 'a'.repeat(64),
        hostPlatform: 'linux',
        advertisedBaseUrl: 'http://127.0.0.1/',
      },
      dshAnchor: '/nonexistent-anchor',
      modulesOverride: modules as never,
      diag: QUIET_DIAG,
    })
    life.defer(() => transport.dispose())
    const failure = await transport.awaitReady().then(
      () => undefined,
      (error: unknown) => error,
    )
    assert.ok(failure instanceof RemoteAuthFailureError)
    assert.equal(failure.status, status)
    assert.equal(failure.kind, status === 401 ? 'expired' : 'access-denied')
    // Bounded negative observation window: a retry would have reached the
    // upgrade handler within this window if the fatal guard leaked.
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(attempts, 1, `after a ${String(status)} upgrade fatal no further upgrade is attempted`)
  }
})


test('a CURRENT 401 arriving after the same-generation WS drops to undefined still triggers the 401 fatal', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await mountSubpathHost(life)
  const proxy = await startSubpathProxy(life, host.origin)
  const login = await host.remoteAccess.getLoginUrl({ baseUrl: proxy.baseUrl })
  const cookie = await exchangeLoginUrl(login.url)
  const client = await mountSubpathClient(life, { baseUrl: proxy.baseUrl, cookie, identity: host.identity })
  const connection = host.ctx.get('connection') as unknown as {
    fetch: { register(route: unknown): () => void | Promise<void> }
  }
  let entered!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const unregister = connection.fetch.register({
    path: '/api/session.disconnect401',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      entered()
      await gate
      return new Response('unauthorized', { status: 401 })
    },
  })
  life.defer(async () => { await unregister() })
  life.defer(release)

  const pending = client.transport.authenticatedFetch('/api/session.disconnect401')
  await enteredPromise
  client.transport.dropWebSocketsForQualification()
  await waitUntil('the connection generation drops to undefined after the WS loss', () =>
    client.transport.connection.generation.getSnapshot() === undefined)
  release()
  const response = await pending
  assert.equal(response.status, 401)
  await response.body?.cancel()
  assert.equal(client.fatalErrors.length, 1,
    'a plain disconnect (generation -> undefined) must not swallow the CURRENT 401 fatal')
  const fatal = client.fatalErrors[0]
  assert.ok(fatal instanceof RemoteAuthFailureError)
  assert.equal(fatal.kind, 'expired')
  assert.equal(fatal.status, 401)
})
