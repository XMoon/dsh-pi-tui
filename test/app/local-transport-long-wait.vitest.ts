/**
 * The Local official unary wait route (`POST /api/session/wait`) is carried by
 * a dedicated node:http request because the global fetch dispatcher's 300s
 * headers timeout truncates passive long waits. These tests use a REAL local
 * node:http server (no mocked transport) to exercise the selection boundary,
 * response fidelity, cancellation, premature close and 401 recovery.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-transport-long-wait
 */

import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { test, vi, type TestContext } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  cookieFetch,
  installLocalTransport,
  sendWithOperatorRecovery,
} from '../../src/app/remote-process/local-transport.ts'

const QUIET_DIAG = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never

interface LocalWaitServer {
  readonly origin: string
  readonly server: Server
  readonly sockets: Set<Socket>
  idle(): Promise<void>
}

/** Start one real local Host-shaped HTTP server on an ephemeral loopback port. */
async function startServer(
  t: Pick<TestContext, 'onTestFinished'>,
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<LocalWaitServer> {
  const sockets = new Set<Socket>()
  const idleWaiters: Array<() => void> = []
  const server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(error => { response.destroy(error as Error) })
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
      if (sockets.size === 0) {
        for (const resolve of idleWaiters.splice(0)) resolve()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    server,
    sockets,
    idle: () => sockets.size === 0 ? Promise.resolve() : new Promise<void>(resolve => { idleWaiters.push(resolve) }),
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    request.on('error', reject)
  })
}

function waitBody(marker: string): string {
  return JSON.stringify({
    type: 'client-request',
    rpcId: `rpc-${marker}`,
    method: 'session/wait',
    payload: { sessionId: marker, text: '等待' },
  })
}

function officialFetchFor(origin: string, cookie = 'session=cookie'): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return cookieFetch(origin, () => cookie, true, undefined, true)
}

test('a same-origin Local wait POST is carried over node:http with response fidelity', async t => {
  const seen: Array<{ readonly method: string | undefined; readonly url: string | undefined; readonly headers: IncomingMessage['headers']; readonly body: string }> = []
  const server = await startServer(t, async (request, response) => {
    const body = await readBody(request)
    seen.push({ method: request.method, url: request.url, headers: request.headers, body })
    response.setHeader('content-type', 'application/json')
    response.setHeader('x-multi', ['one', 'two'])
    response.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Path=/'])
    response.writeHead(200, 'Wait Complete')
    response.end('{"rpcId":"rpc-positive","result":{"ok":true}}')
  })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  t.onTestFinished(() => { fetchSpy.mockRestore() })
  const official = officialFetchFor(server.origin)
  const body = waitBody('positive')

  for (const input of ['api/session/wait', `${server.origin}/api/session/wait`]) {
    const response = await official(input, {
      method: 'post',
      headers: { 'content-type': 'application/json' },
      body,
    })
    assert.equal(response.status, 200)
    assert.equal(response.statusText, 'Wait Complete')
    assert.deepEqual(await response.json(), { rpcId: 'rpc-positive', result: { ok: true } })
    assert.deepEqual(response.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/'])
    assert.equal(response.headers.get('x-multi'), 'one, two')
    assert.equal(response.headers.get('content-type'), 'application/json')
  }

  assert.equal(fetchSpy.mock.calls.length, 0)
  assert.equal(seen.length, 2)
  for (const request of seen) {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/api/session/wait')
    assert.equal(request.body, body)
    assert.equal(request.headers.cookie, 'session=cookie')
    assert.equal(request.headers['content-length'], String(Buffer.byteLength(body, 'utf8')))
    assert.equal(request.headers['accept-encoding'], 'identity')
    assert.equal(request.headers['content-type'], 'application/json')
  }
  await server.idle()
})

test('HTTP error and redirect responses are returned verbatim without following redirects', async t => {
  const seen: string[] = []
  const server = await startServer(t, async (request, response) => {
    seen.push(request.url ?? '')
    await readBody(request)
    const status = Number(new URL(request.url ?? '/', 'http://dsh.internal').searchParams.get('case'))
    if (status === 302) response.setHeader('location', '/api/session/wait?followed=1')
    response.writeHead(status, status === 302 ? 'Found' : 'Wait Error')
    response.end(`case-${String(status)}`)
  })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  t.onTestFinished(() => { fetchSpy.mockRestore() })
  const official = officialFetchFor(server.origin)

  for (const status of [400, 500, 302]) {
    const response = await official(`api/session/wait?case=${String(status)}`, {
      method: 'POST',
      body: waitBody(`status-${String(status)}`),
    })
    assert.equal(response.status, status)
    assert.equal(response.statusText, status === 302 ? 'Found' : 'Wait Error')
    assert.equal(await response.text(), `case-${String(status)}`)
    if (status === 302) assert.equal(response.headers.get('location'), '/api/session/wait?followed=1')
  }
  assert.equal(seen.length, 3)
  assert.ok(seen.every(url => url.startsWith('/api/session/wait?case=')))
  assert.equal(fetchSpy.mock.calls.length, 0)
  await server.idle()
})

test('Fetch null-body statuses return a valid Response with a null body', async t => {
  const server = await startServer(t, async (request, response) => {
    await readBody(request)
    const status = Number(new URL(request.url ?? '/', 'http://dsh.internal').searchParams.get('case'))
    response.writeHead(status)
    response.end()
  })
  const official = officialFetchFor(server.origin)

  for (const status of [204, 205, 304]) {
    const response = await official(`api/session/wait?case=${String(status)}`, {
      method: 'POST',
      body: waitBody(`null-body-${String(status)}`),
    })
    assert.equal(response.status, status)
    assert.equal(response.body, null)
    assert.equal(await response.text(), '')
  }
  await server.idle()
})

test('protocol-upgrade and out-of-range statuses reject as transport failures and release the socket', async t => {
  const server = await startServer(t, async (request, response) => {
    await readBody(request)
    const kind = new URL(request.url ?? '/', 'http://dsh.internal').searchParams.get('case')
    if (kind === 'upgrade') {
      response.writeHead(101, { connection: 'Upgrade', upgrade: 'websocket' })
      response.flushHeaders()
      return
    }
    response.writeHead(Number(kind), 'Invalid Wait Status')
    response.end('invalid')
  })
  const official = officialFetchFor(server.origin)

  for (const status of [101, 600]) {
    await assert.rejects(
      official(`api/session/wait?case=${String(status)}`, {
        method: 'POST',
        body: waitBody(`invalid-${String(status)}`),
      }),
      (error: unknown) => error instanceof Error
        && !(error instanceof RangeError)
        && error.message.includes(`non-final HTTP status ${String(status)}`),
    )
    await server.idle()
  }
  await assert.rejects(
    official('api/session/wait?case=upgrade', { method: 'POST', body: waitBody('upgrade') }),
    /must not change protocol/u,
  )
  await server.idle()
})

test('a pre-aborted signal rejects with its reason before opening a connection', async t => {
  let connections = 0
  const server = await startServer(t, async (_request, response) => { response.end('never reached') })
  server.server.on('connection', () => { connections += 1 })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  t.onTestFinished(() => { fetchSpy.mockRestore() })
  const controller = new AbortController()
  const reason = new Error('pre-aborted wait')
  controller.abort(reason)

  await assert.rejects(
    officialFetchFor(server.origin)('api/session/wait', {
      method: 'POST',
      body: waitBody('pre-abort'),
      signal: controller.signal,
    }),
    (error: unknown) => error === reason,
  )
  // reason: bounded negative observation window — a wrongly opened socket would arrive here
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(connections, 0)
  assert.equal(fetchSpy.mock.calls.length, 0)
})

test('aborting before response headers rejects with the abort reason and disconnects the server request', async t => {
  let entered!: () => void
  const arrived = new Promise<void>(resolve => { entered = resolve })
  let closed!: (writableEnded: boolean) => void
  const responseClosed = new Promise<boolean>(resolve => { closed = resolve })
  const server = await startServer(t, (request, response) => {
    request.resume()
    request.on('end', () => { entered() })
    response.on('close', () => { closed(response.writableEnded) })
  })
  const controller = new AbortController()
  const reason = new Error('abort before headers')
  const call = officialFetchFor(server.origin)('api/session/wait', {
    method: 'POST',
    body: waitBody('abort-before-headers'),
    signal: controller.signal,
  })

  await arrived
  controller.abort(reason)
  await assert.rejects(call, (error: unknown) => error === reason)
  assert.equal(await responseClosed, false)
  await server.idle()
})

test('aborting mid-body destroys the socket and rejects with the abort reason', async t => {
  let entered!: () => void
  const bodyStarted = new Promise<void>(resolve => { entered = resolve })
  let closed!: (writableEnded: boolean) => void
  const responseClosed = new Promise<boolean>(resolve => { closed = resolve })
  const server = await startServer(t, (request, response) => {
    request.resume()
    request.on('end', () => {
      response.on('close', () => { closed(response.writableEnded) })
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
      response.write('{"partial":', () => { entered() })
    })
  })
  const controller = new AbortController()
  const reason = new Error('abort mid-body')
  const call = officialFetchFor(server.origin)('api/session/wait', {
    method: 'POST',
    body: waitBody('abort-mid-body'),
    signal: controller.signal,
  })

  await bodyStarted
  controller.abort(reason)
  await assert.rejects(call, (error: unknown) => error === reason)
  assert.equal(await responseClosed, false)
  await server.idle()
})

test('a premature response close rejects instead of returning a truncated body', async t => {
  const server = await startServer(t, (request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
      response.write('{"truncated":', () => { response.destroy() })
    })
  })

  await assert.rejects(
    officialFetchFor(server.origin)('api/session/wait', {
      method: 'POST',
      body: waitBody('premature-close'),
    }),
    (error: unknown) => error instanceof Error && error.message.includes('complete body'),
  )
  await server.idle()
})

test('the existing origin guard refuses a cross-origin wait before any carrier runs', async t => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  t.onTestFinished(() => { fetchSpy.mockRestore() })
  const official = officialFetchFor('http://127.0.0.1:1')
  for (const url of ['http://127.0.0.1:2/api/session/wait', 'https://127.0.0.1:1/api/session/wait']) {
    await assert.rejects(
      official(url, { method: 'POST', body: waitBody('cross-origin') }),
      /cross-origin/u,
    )
  }
  assert.equal(fetchSpy.mock.calls.length, 0)
})

test('non-wait routes, non-POST methods, non-string bodies and the borrowed fetch stay on global fetch', async t => {
  const seen: Array<{ readonly method: string | undefined; readonly url: string | undefined }> = []
  const server = await startServer(t, async (request, response) => {
    seen.push({ method: request.method, url: request.url })
    await readBody(request)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  t.onTestFinished(() => { fetchSpy.mockRestore() })
  const official = officialFetchFor(server.origin)
  const borrowed = cookieFetch(server.origin, () => 'session=cookie', true)

  const cases: Array<{ readonly label: string; readonly carrier: typeof official; readonly input: string; readonly init: RequestInit }> = [
    { label: 'non-wait route', carrier: official, input: 'api/session/list', init: { method: 'POST', body: waitBody('other-route') } },
    { label: 'non-POST method', carrier: official, input: 'api/session/wait', init: { method: 'GET' } },
    { label: 'non-string body', carrier: official, input: 'api/session/wait', init: { method: 'POST', body: new Uint8Array([1, 2, 3]) } },
    { label: 'borrowed fetch', carrier: borrowed, input: 'api/session/wait', init: { method: 'POST', body: waitBody('borrowed') } },
  ]
  for (const entry of cases) {
    const response = await entry.carrier(entry.input, entry.init)
    assert.equal(response.status, 200, entry.label)
    assert.deepEqual(await response.json(), { ok: true }, entry.label)
  }
  assert.equal(fetchSpy.mock.calls.length, cases.length)
  assert.equal(seen.length, cases.length)
  assert.deepEqual(seen.map(entry => entry.method), ['POST', 'GET', 'POST', 'POST'])
  assert.deepEqual(seen.map(entry => entry.url), ['/api/session/list', '/api/session/wait', '/api/session/wait', '/api/session/wait'])
})

test('a 401 from the wait carrier drives operator recovery and retries the same request once', async t => {
  const seenBodies: string[] = []
  const server = await startServer(t, async (request, response) => {
    seenBodies.push(await readBody(request))
    if (seenBodies.length === 1) {
      response.writeHead(401)
      response.end('expired')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"recovered":true}')
  })
  let recoveries = 0
  const response = await sendWithOperatorRecovery({
    send: officialFetchFor(server.origin),
    recoverOperator: async () => { recoveries += 1 },
    origin: server.origin,
  }, 'api/session/wait', { method: 'POST', body: waitBody('recover') })

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { recovered: true })
  assert.equal(recoveries, 1)
  assert.equal(seenBodies.length, 2)
  assert.equal(seenBodies[0], waitBody('recover'))
  assert.equal(seenBodies[1], waitBody('recover'))
  await server.idle()
})

test('a wait cancelled during operator recovery surfaces cancellation and is not replayed', async t => {
  const server = await startServer(t, async (_request, response) => {
    response.writeHead(401)
    response.end('expired')
  })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  t.onTestFinished(() => { release() })
  const controller = new AbortController()
  const reason = new Error('cancelled during auth recovery')
  let recoveries = 0
  const call = sendWithOperatorRecovery({
    send: officialFetchFor(server.origin),
    recoverOperator: async () => { recoveries += 1; entered(); await gate },
    origin: server.origin,
  }, 'api/session/wait', {
    method: 'POST',
    body: waitBody('cancel-recovery'),
    signal: controller.signal,
  })

  await started
  controller.abort(reason)
  await assert.rejects(call, (error: unknown) => error === reason)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recoveries, 1)
  await server.idle()
})

test('the installed official Connection unary carrier opts in to the node:http wait transport', async t => {
  const seen: IncomingMessage['headers'][] = []
  const server = await startServer(t, async (request, response) => {
    await readBody(request)
    seen.push(request.headers)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"wired":true}')
  })
  let officialFetch!: (input: string | URL, init?: RequestInit) => Promise<Response>
  const generation = { id: 1, host: { home: '/host' } }
  const connection = {
    state: { getSnapshot: () => 'connected' as const },
    generation: { getSnapshot: () => generation, subscribe: () => () => {} },
    reconnect: () => {},
  }
  const context = new Context()
  const handle = await installLocalTransport(context, {
    dshAnchor: '/nonexistent-anchor',
    modulesOverride: {
      typert: { apply: () => {} },
      connection: {
        apply: () => {},
        installConnection: (ctx: Context, options: {
          readonly transport: { readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response> }
        }) => {
          officialFetch = options.transport.fetch
          ctx.provide('connection', connection)
        },
      },
      gateway: { apply: () => {} },
    } as never,
    host: { record: { origin: server.origin }, identity: {}, cookie: 'session=cookie' } as never,
    scope: { dir: '/scope', profileRealpath: '/profile' } as never,
    diag: QUIET_DIAG,
  })
  t.onTestFinished(async () => {
    await handle.dispose()
    await context.fiber.dispose()
  })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  t.onTestFinished(() => { fetchSpy.mockRestore() })

  const response = await officialFetch('api/session/wait', { method: 'POST', body: waitBody('wiring') })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { wired: true })
  assert.equal(fetchSpy.mock.calls.length, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.['accept-encoding'], 'identity')
  assert.equal(seen[0]?.cookie, 'session=cookie')
  await server.idle()
})
