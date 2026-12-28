/**
 * Component contracts for the audited Native Remote transport: schema-2
 * identity audit admission, cookie-revision restart, current fatal, and the
 * exact E1 renewal carrier lifetime merge.
 *
 * Uses a real loopback HTTP server and the real transport composition over a
 * structural Connection/Gateway module set. No live DSH Host or installed
 * artifact is claimed by this component test.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-transport-native-remote
 */

import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { installLocalTransport } from '../../src/app/remote-process/local-transport.ts'
import { RemoteAuthFailureError } from '../../src/app/remote-process/local-transport.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import type { LocalRemoteHostIdentityV2 } from '../../src/app/remote-process/local-remote-host-route.ts'

const QUIET_DIAG = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
const DSH_VERSION = '0.4.0-rc.1'
const SCOPE_ID = 'a'.repeat(64)
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'

function identityFor(baseUrl: string): LocalRemoteHostIdentityV2 {
  return {
    schema: 2,
    protocol: LOCAL_PROTOCOL,
    instanceId: INSTANCE_ID,
    bundleVersion: '0.8.0',
    dshVersion: DSH_VERSION,
    buildId: 'b'.repeat(64),
    hostPlatform: 'linux',
    advertisedBaseUrl: baseUrl,
    scopeId: SCOPE_ID,
  }
}

interface AuditServer {
  readonly baseUrl: string
  readonly identityRequests: Array<{ readonly cookie: string | undefined; closed: boolean; hold?: PromiseWithResolvers<void> }>
  readonly handler: (pathname: string) => AuditResult | Promise<AuditResult>
  close(): Promise<void>
}

interface AuditResult {
  readonly status: number
  readonly body?: unknown
  readonly hold?: PromiseWithResolvers<void>
}

async function startAuditServer(
  handler: AuditServer['handler'],
  onIdentity: (request: IncomingMessage) => void = () => {},
): Promise<AuditServer> {
  let baseUrl = ''
  const record: AuditServer['identityRequests'][number][] = []
  const sockets = new Set<import('node:stream').Duplex>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://audit.invalid')
      if (url.pathname === '/ui/api/pi-tui.remote-host') {
        const entry = { cookie: req.headers.cookie, closed: false, hold: undefined as PromiseWithResolvers<void> | undefined }
        record.push(entry)
        onIdentity(req)
        req.on('close', () => { entry.closed = true })
        const result: AuditResult = await handler(url.pathname)
        if (result.hold !== undefined) {
          entry.hold = result.hold
          await result.hold.promise
          if (entry.closed || res.destroyed) return
        }
        if (res.destroyed) return
        res.writeHead(result.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify(result.body ?? {}))
        return
      }
      const result: AuditResult = await Promise.resolve(handler(url.pathname))
      if (res.destroyed) return
      res.writeHead(result.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result.body ?? {}))
    })().catch(() => {
      try { res.destroy() } catch { /* already closed */ }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('audit server did not bind')
  baseUrl = `http://127.0.0.1:${String(address.port)}/ui/`
  return {
    get baseUrl() { return baseUrl },
    identityRequests: record,
    handler,
    async close() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

function fakeModules(capture: { fetch?: (input: string | URL, init?: RequestInit) => Promise<Response> }) {
  let current = { id: 1, host: { home: '/host' } }
  const listeners = new Set<() => void>()
  const generation = {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const connection = {
    state: { getSnapshot: () => 'connected' as const },
    generation,
    reconnect: () => {},
  }
  return {
    modules: {
      typert: { apply: () => {} },
      connection: {
        apply: () => {},
        installConnection: (ctx: Context, options: {
          readonly transport: { readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response> }
        }) => {
          capture.fetch = options.transport.fetch
          ctx.provide('connection', connection)
        },
      },
      gateway: { apply: () => {} },
    } as never,
    setGeneration(next: { id: number; host: { home: string } }): void {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

test('Native audited admission restarts on cookie revision and reports fatal only for the current identity', async ({ onTestFinished }) => {
  const firstHold = Promise.withResolvers<void>()
  const firstSeen = Promise.withResolvers<void>()
  const secondSeen = Promise.withResolvers<void>()
  const fatalSeen = Promise.withResolvers<void>()
  let identityCount = 0
  let identityStatus = 200
  let serverBase = ''
  const server = await startAuditServer(pathname => {
    if (pathname === '/ui/api/pi-tui.remote-host') {
      identityCount += 1
      if (identityCount === 1) {
        firstSeen.resolve()
        return { status: 200, body: identityFor(serverBase), hold: firstHold }
      }
      if (identityCount === 2) {
        secondSeen.resolve()
        return { status: identityStatus, body: identityStatus === 200 ? identityFor(serverBase) : { error: 'expired' } }
      }
      fatalSeen.resolve()
      return { status: identityStatus, body: identityStatus === 200 ? identityFor(serverBase) : { error: 'expired' } }
    }
    return { status: 404 }
  })
  serverBase = server.baseUrl
  onTestFinished(async () => { firstHold.resolve(); await server.close() })
  const capture: { fetch?: (input: string | URL, init?: RequestInit) => Promise<Response> } = {}
  const modules = fakeModules(capture)
  let cookieRevision = 1
  const cookieListeners = new Set<() => void>()
  const cookieSource = {
    current: () => ({ cookie: `dsh-auth=c${String(cookieRevision)}`, revision: cookieRevision }),
    subscribe: (listener: () => void) => {
      cookieListeners.add(listener)
      return () => { cookieListeners.delete(listener) }
    },
  }
  const fatal: unknown[] = []
  const fatalReported = Promise.withResolvers<void>()
  const rootLifetime = new AbortController()
  const context = new Context()
  const handle = await installLocalTransport(context, {
    mode: 'remote',
    baseUrl: server.baseUrl,
    cookieSource,
    dshVersion: DSH_VERSION,
    expectedIdentity: identityFor(server.baseUrl),
    admission: 'audited',
    rootLifetime: rootLifetime.signal,
    dshAnchor: '/nonexistent-anchor',
    modulesOverride: modules.modules,
    diag: QUIET_DIAG,
    onFatal: error => { fatal.push(error); fatalReported.resolve() },
  })
  onTestFinished(async () => {
    rootLifetime.abort()
    await handle.dispose().catch(() => undefined)
    await context.fiber.dispose()
  })

  const ready = handle.awaitReady()
  // Wait for the first schema-2 audit request to arrive and be held.
  await firstSeen.promise
  assert.equal(server.identityRequests.length, 1)
  assert.equal(server.identityRequests[0]?.cookie, 'dsh-auth=c1')
  assert.equal(handle.status().transport, 'connecting')
  assert.equal('generationId' in handle.status(), false)
  assert.equal(handle.auditedGeneration?.getSnapshot(), undefined)

  // A cookie revision change during the unfinished proof aborts the old
  // attempt and starts a new proof for the same raw generation.
  cookieRevision = 2
  for (const listener of cookieListeners) listener()
  await secondSeen.promise
  assert.equal(server.identityRequests.length, 2)
  assert.equal(server.identityRequests[1]?.cookie, 'dsh-auth=c2')
  await ready
  assert.equal(server.identityRequests[0]?.closed, true, 'the obsolete audit request is aborted')
  assert.equal(fatal.length, 0)
  assert.equal(handle.status().transport, 'connected')
  assert.equal(handle.status().generationId, 1)
  assert.ok(handle.auditedGeneration?.getSnapshot() !== undefined)

  // A new raw generation with a current 401 identity audit is fatal.
  identityStatus = 401
  modules.setGeneration({ id: 2, host: { home: '/host' } })
  await fatalSeen.promise
  await fatalReported.promise
  assert.equal(fatal.length, 1)
  assert.ok(fatal[0] instanceof RemoteAuthFailureError)
  assert.equal((fatal[0] as RemoteAuthFailureError).status, 401)
  assert.equal(handle.status().transport, 'connecting')
  assert.equal(handle.auditedGeneration?.getSnapshot(), undefined)
})

test('E1 exact renewal fetch merges root lifetime and disposal while other paths keep the caller signal', async ({ onTestFinished }) => {
  const renewalStarted = Promise.withResolvers<void>()
  const renewalClosed = Promise.withResolvers<void>()
  const stateStarted = Promise.withResolvers<void>()
  const stateClosed = Promise.withResolvers<void>()
  let serverBase = ''
  const rawServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://e1.invalid')
    if (url.pathname === '/ui/api/pi-tui.remote-host') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(identityFor(serverBase)))
      return
    }
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', () => {
      void body
      if (url.pathname === '/ui/api/piTuiRemoteAccess/getLoginUrl') {
        renewalStarted.resolve()
        req.on('close', () => { renewalClosed.resolve() })
      } else if (url.pathname === '/ui/api/session/state') {
        stateStarted.resolve()
        req.on('close', () => { stateClosed.resolve() })
      }
      // Hold the response open with no headers/body until the caller aborts.
      void res
    })
  })
  await new Promise<void>((resolve, reject) => {
    rawServer.once('error', reject)
    rawServer.listen(0, '127.0.0.1', () => resolve())
  })
  const address = rawServer.address()
  if (address === null || typeof address === 'string') throw new Error('E1 server did not bind')
  const baseUrl = `http://127.0.0.1:${String(address.port)}/ui/`
  serverBase = baseUrl
  onTestFinished(async () => {
    renewalStarted.resolve()
    stateStarted.resolve()
    renewalClosed.resolve()
    stateClosed.resolve()
    rawServer.closeAllConnections?.()
    await new Promise<void>(resolve => { rawServer.close(() => resolve()) })
  })
  const capture: { fetch?: (input: string | URL, init?: RequestInit) => Promise<Response> } = {}
  const modules = fakeModules(capture)
  const cookieListeners = new Set<() => void>()
  const cookieSource = {
    current: () => ({ cookie: 'dsh-auth=e1', revision: 1 }),
    subscribe: (listener: () => void) => {
      cookieListeners.add(listener)
      return () => { cookieListeners.delete(listener) }
    },
  }
  const rootLifetime = new AbortController()
  const fatal: unknown[] = []
  const context = new Context()
  const handle = await installLocalTransport(context, {
    mode: 'remote',
    baseUrl,
    cookieSource,
    dshVersion: DSH_VERSION,
    expectedIdentity: identityFor(baseUrl),
    admission: 'audited',
    rootLifetime: rootLifetime.signal,
    dshAnchor: '/nonexistent-anchor',
    modulesOverride: modules.modules,
    diag: QUIET_DIAG,
    onFatal: error => { fatal.push(error) },
  })
  onTestFinished(async () => {
    rootLifetime.abort()
    await handle.dispose().catch(() => undefined)
    await context.fiber.dispose()
  })
  assert.ok(capture.fetch !== undefined)
  const firstFetch = capture.fetch
  await handle.awaitReady()

  // A different POST route is not the renewal path: root lifetime abort does
  // not cancel it; only the caller's own signal does.
  const stateInner = new AbortController()
  const statePromise = firstFetch('api/session/state', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"method":"session/state"}',
    signal: stateInner.signal,
  })
  await Promise.race([
    stateStarted.promise,
    // bounded deadline window: await the real request event
    sleep(5_000).then(() => { throw new Error('the non-renewal POST was not received') }),
  ])
  rootLifetime.abort(new Error('root lifetime ended'))
  const stillPending = await Promise.race([
    statePromise.then(() => false, () => false),
    // bounded observation window: root lifetime must not abort an unrelated POST
    sleep(150).then(() => true),
  ])
  assert.equal(stillPending, true, 'root lifetime must not abort an unrelated POST')
  stateInner.abort(new Error('caller aborted state'))
  await assert.rejects(statePromise)
  await Promise.race([
    stateClosed.promise,
    // bounded deadline window: await the real abort event
    sleep(5_000).then(() => { throw new Error('the non-renewal request did not abort with its caller signal') }),
  ])
  assert.equal(fatal.length, 0)

  // Fresh transport: the exact renewal path merges root lifetime into the
  // official fetch even when the caller signal itself remains live.
  await handle.dispose()
  await context.fiber.dispose()
  const root2 = new AbortController()
  const context2 = new Context()
  const handle2 = await installLocalTransport(context2, {
    mode: 'remote',
    baseUrl,
    cookieSource: { current: () => ({ cookie: 'dsh-auth=e1', revision: 1 }) },
    dshVersion: DSH_VERSION,
    expectedIdentity: identityFor(baseUrl),
    admission: 'audited',
    rootLifetime: root2.signal,
    dshAnchor: '/nonexistent-anchor',
    modulesOverride: modules.modules,
    diag: QUIET_DIAG,
  })
  await handle2.awaitReady()
  const renewalFetch = capture.fetch!
  const renewalInner = new AbortController()
  const renewalPromise = renewalFetch('api/piTuiRemoteAccess/getLoginUrl', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"method":"piTuiRemoteAccess/getLoginUrl"}',
    signal: renewalInner.signal,
  })
  await Promise.race([
    renewalStarted.promise,
    // bounded deadline window: await the real renewal request event
    sleep(5_000).then(() => { throw new Error('the renewal POST was not received') }),
  ])
  root2.abort(new Error('root2 closed during renewal'))
  await assert.rejects(renewalPromise, (error: unknown) => {
    return error instanceof Error
  })
  await Promise.race([
    renewalClosed.promise,
    // bounded deadline window: await the real abort event
    sleep(5_000).then(() => { throw new Error('the renewal request was not aborted by root lifetime') }),
  ])
  assert.equal(renewalInner.signal.aborted, false, 'the caller signal itself was not aborted')
  await handle2.dispose()
  await context2.fiber.dispose()
})
