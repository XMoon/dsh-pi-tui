/**
 * Headless Host-entry publication on an IPv6 bind origin: the real
 * `publishLocalHost` writes `instance.json` with the concrete IPv6 origin,
 * registers the owner-only remote-host route and tears every route down on
 * shutdown; a failed publication rolls the same routes back symmetrically.
 *
 * The test owns a real HTTP listener on `::1` (the `/connect` refusal probe)
 * and the real local scope/private-file publication. Full OS-process Host
 * cold-start/packed qualification is the PR-2 split-process lane.
 *
 * @module @xmoon76/dsh-pi-tui/test/integration/local-host-network-publish
 */

import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  ensureInstalledProfileScopeDirectory,
  inspectInstalledProfileScope,
  materializeBuild,
  type LocalScope,
} from '../../src/app/remote-process/local-scope.ts'
import { publishLocalHost, type PublishedLocalHost } from '../../src/app/remote-process/local-host-entry.ts'
import { readHostProcessIdentity, readLocalRecord } from '../../src/app/remote-process/local-discovery.ts'
import type { AcpControlController } from '../../src/app/remote-process/local-host-entry.ts'
import {
  LOCAL_REMOTE_HOST_ROUTE,
  parseLocalRemoteHostIdentity,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { LOCAL_REMOTE_CONTROL_ROUTE } from '../../src/app/remote-process/local-remote-control-route.ts'
import { PI_TUI_WEB_ACCESS_NAMESPACE } from '../../src/runtime/remote/pi-tui-web-access-contract.ts'
import {
  PI_TUI_REMOTE_ACCESS_NAMESPACE,
  type PiTuiHostNetworkFacts,
} from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'

const DSH_VERSION = '0.3.0-rc.5'

interface RecordedRoute {
  readonly path: string
  readonly methods: readonly string[]
  readonly fetch: (request: Request) => Promise<Response>
  unregistered: boolean
}

interface HostPublishScene {
  readonly scope: LocalScope
  readonly origin: string
  readonly instanceId: string
  readonly context: Context
  readonly routes: RecordedRoute[]
  readonly networkFacts: PiTuiHostNetworkFacts
  readonly seat: { assertCurrent(): void; close(): Promise<void> }
}

async function listenOnIpv6(t: TestContext): Promise<{ server: Server; origin: string; port: number }> {
  const server = createServer((_request, response) => {
    response.writeHead(401)
    response.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '::1', () => resolve())
  })
  t.onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the IPv6 listener has no TCP address')
  return { server, origin: `http://[::1]:${String(address.port)}`, port: address.port }
}

async function scene(t: TestContext): Promise<HostPublishScene> {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('pr1a-local-host-publish-')
  const dshHome = join(root, 'dsh-home')
  const profileDir = join(root, 'profile')
  const packageRoot = join(root, 'package')
  const anchor = join(root, 'dsh', 'package.json')
  mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true, mode: 0o700 })
  mkdirSync(join(root, 'dsh'), { recursive: true, mode: 0o700 })
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.7.0' })}\n`)
  writeFileSync(join(packageRoot, 'dist', 'index.mjs'), 'export {}\n')
  writeFileSync(anchor, `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION })}\n`)
  const scope = ensureInstalledProfileScopeDirectory(materializeBuild(
    inspectInstalledProfileScope({ dshHome, profileDir, packageRoot, dshVersion: DSH_VERSION }),
    packageRoot,
  ))

  const { origin, port } = await listenOnIpv6(t)
  const webServer = { host: '::1', port, protocol: 'http:', getOrigin: () => origin }
  const routes: RecordedRoute[] = []
  const connection = {
    fetch: {
      register(route: {
        path: string
        methods: readonly string[]
        requestBody: 'buffered'
        fetch: (request: Request) => Promise<Response>
      }): () => Promise<void> {
        const record: RecordedRoute = { path: route.path, methods: route.methods, fetch: route.fetch, unregistered: false }
        routes.push(record)
        return async () => { record.unregistered = true }
      },
    },
  }
  const webAccess = {
    getStatus: async () => ({ state: 'disabled' }),
    setEnabled: async () => ({ state: 'disabled' }),
    getAuthenticatedUrl: async () => ({ url: `${origin}/?token=fixture-token` }),
  }
  const remoteAccess = {
    getStatusForOwnerRoute: async () => ({
      bindHost: '::1',
      port,
      listenOrigin: origin,
      publicUrl: '',
      trustedHosts: [],
      advertisedBaseUrl: `${origin}/`,
      reachability: 'local-only' as const,
      webserverOverridden: false,
    }),
    getLoginUrlForOwnerRoute: async () => ({ url: `${origin}/?token=fixture-token` }),
  }
  const context = {
    get(name: string): unknown {
      if (name === 'connection') return connection
      if (name === 'webServer') return webServer
      if (name === PI_TUI_WEB_ACCESS_NAMESPACE) return webAccess
      if (name === PI_TUI_REMOTE_ACCESS_NAMESPACE) return remoteAccess
      return undefined
    },
    reflect: {
      get(name: string): unknown {
        if (name === 'webServer') return webServer
        return undefined
      },
    },
    emit(_subject: unknown, event: string, baseUrl: string, entries: unknown[]): void {
      if (event === 'webserver/entry-url') entries.push({ label: 'fixture', url: `${baseUrl}?token=fixture-token` })
    },
  } as unknown as Context
  const instanceId = randomUUID()
  const networkFacts: PiTuiHostNetworkFacts = {
    publicUrl: '',
    trustedHosts: [],
    webserverOverridden: false,
    advertisedBaseUrl: `${origin}/`,
  }
  const seat = { assertCurrent() {}, async close(): Promise<void> {} }
  return { scope, origin, instanceId, context, routes, networkFacts, seat }
}

function acpControllerStub(): AcpControlController {
  return {
    getStatus: async () => ({ state: 'disabled' }),
    setEnabled: async () => ({ state: 'disabled' }),
    quiesce() {},
    close: async () => {},
    cleanupSync() {},
  } as unknown as AcpControlController
}

test('publishLocalHost publishes an IPv6 origin and registers/unregisters the remote-host route', async t => {
  const host = await scene(t)
  const published: PublishedLocalHost = await publishLocalHost(
    host.context,
    host.scope,
    readHostProcessIdentity(),
    host.seat as never,
    host.instanceId,
    acpControllerStub(),
    host.networkFacts,
  )
  try {
    const record = readLocalRecord(host.scope)
    assert.ok(record !== undefined)
    assert.equal(record.origin, host.origin)
    assert.equal(record.protocol, 'dsh-pi-tui/local/3')
    assert.equal(record.instanceId, host.instanceId)

    const remoteHost = host.routes.find(route => route.path === LOCAL_REMOTE_HOST_ROUTE)
    assert.ok(remoteHost !== undefined, 'the remote-host route is registered with the other exact routes')
    assert.deepEqual(remoteHost.methods, ['GET'])
    const response = await remoteHost.fetch(new Request(`${host.origin}${LOCAL_REMOTE_HOST_ROUTE}`))
    assert.equal(response.status, 200)
    const identity = parseLocalRemoteHostIdentity(await response.json())
    assert.equal(identity.advertisedBaseUrl, `${host.origin}/`)
    assert.equal(identity.protocol, 'dsh-pi-tui/local/3')
    assert.equal(identity.instanceId, host.instanceId)

    const remoteControl = host.routes.find(route => route.path === LOCAL_REMOTE_CONTROL_ROUTE)
    assert.ok(remoteControl !== undefined, 'the remote-control route is registered with the other exact routes')
    assert.deepEqual(remoteControl.methods, ['POST'])
    const controlResponse = await remoteControl.fetch(new Request(`${host.origin}${LOCAL_REMOTE_CONTROL_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schema: 1, instanceId: host.instanceId, op: 'status' }),
    }))
    assert.equal(controlResponse.status, 200)
    const controlBody = await controlResponse.json() as { schema: number; instanceId: string; status: unknown }
    assert.equal(controlBody.schema, 1)
    assert.equal(controlBody.instanceId, host.instanceId)
    assert.equal((controlBody.status as { bindHost: string }).bindHost, '::1')
  } finally {
    await published.unregisterRoutes()
  }
  assert.equal(host.routes.every(route => route.unregistered), true,
    'unregisterRoutes releases every exact route including remote-host and remote-control')
})

test('a failed publication rolls back every route including the remote-host route', async t => {
  const host = await scene(t)
  const losingSeat = {
    assertCurrent(): void { throw new Error('qualification seat lost before publication') },
    async close(): Promise<void> {},
  }
  await assert.rejects(
    publishLocalHost(
      host.context,
      host.scope,
      readHostProcessIdentity(),
      losingSeat as never,
      host.instanceId,
      acpControllerStub(),
      host.networkFacts,
    ),
    /seat lost before publication/u,
  )
  assert.equal(host.routes.some(route => route.path === LOCAL_REMOTE_HOST_ROUTE), true)
  assert.equal(host.routes.some(route => route.path === LOCAL_REMOTE_CONTROL_ROUTE), true)
  assert.equal(host.routes.every(route => route.unregistered), true,
    'the publication catch block unregisters every route symmetrically')
})
