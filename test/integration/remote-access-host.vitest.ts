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

import assert from 'node:assert/strict'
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
  createLocalRemoteHostHandler,
  LOCAL_REMOTE_HOST_ROUTE,
  parseLocalRemoteHostIdentity,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import {
  PI_TUI_HOST_NETWORK_FACTS,
  type PiTuiHostNetworkFacts,
} from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const INSTANCE = '11111111-1111-4111-8111-111111111111'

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
  const unregister = host.ctx.connection.fetch.register({
    path: LOCAL_REMOTE_HOST_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: createLocalRemoteHostHandler(remoteHostIdentity(host.origin)),
  })
  try {
    const admitted = await fetch(`${host.origin}${LOCAL_REMOTE_HOST_ROUTE}`, { headers: { cookie } })
    assert.equal(admitted.status, 200)
    assert.ok(admitted.headers.get('cache-control')?.includes('no-store'))
    assert.deepEqual(parseLocalRemoteHostIdentity(await admitted.json()), remoteHostIdentity(host.origin))
    const refused = await fetch(`${host.origin}${LOCAL_REMOTE_HOST_ROUTE}`)
    assert.ok([401, 403].includes(refused.status), 'the exact route rejects a request with no admitted peer')
    await refused.body?.cancel()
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
