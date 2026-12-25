/**
 * The ONE private Owner-only HTTP adapter of the headless remote CLI
 * (`remote status` / `remote link`).
 *
 * Evidence level: structural. These exercise the real handler module and the
 * shared strict wire parser; the real Connection owner admission and the real
 * Host service are proven by the Headless Integration lane.
 *
 * @module @xmoon76/dsh-pi-tui/local-remote-control-route.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createLocalRemoteControlHandler,
  LOCAL_REMOTE_CONTROL_MAX_REQUEST_BYTES,
  LOCAL_REMOTE_CONTROL_ROUTE,
  parseLocalRemoteControlReply,
  type LocalRemoteControlService,
} from '../../src/app/remote-process/local-remote-control-route.ts'
import {
  parsePiTuiRemoteAccessStatus,
  type PiTuiRemoteAccessStatus,
} from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'

const INSTANCE = '11111111-1111-4111-8111-111111111111'
const ORIGIN = 'http://127.0.0.1:4517'

const STATUS: PiTuiRemoteAccessStatus = {
  bindHost: '127.0.0.1',
  port: 4517,
  listenOrigin: ORIGIN,
  publicUrl: '',
  trustedHosts: [],
  advertisedBaseUrl: `${ORIGIN}/`,
  reachability: 'local-only',
  webserverOverridden: false,
}

interface ServiceCalls {
  status: number
  links: number
}

function serviceOf(options: {
  status?: PiTuiRemoteAccessStatus
  getStatusForOwnerRoute?: () => Promise<PiTuiRemoteAccessStatus>
  getLoginUrlForOwnerRoute?: () => Promise<{ readonly url: string }>
} = {}): { service: LocalRemoteControlService; calls: ServiceCalls } {
  const calls: ServiceCalls = { status: 0, links: 0 }
  const service: LocalRemoteControlService = {
    async getStatusForOwnerRoute() {
      calls.status += 1
      return await (options.getStatusForOwnerRoute?.() ?? Promise.resolve(options.status ?? STATUS))
    },
    async getLoginUrlForOwnerRoute() {
      calls.links += 1
      return await (options.getLoginUrlForOwnerRoute?.() ?? Promise.resolve({ url: `${ORIGIN}/?token=secret-token` }))
    },
  }
  return { service, calls }
}

function requestOf(options: {
  method?: string
  body?: string
  contentType?: string | null
} = {}): Request {
  const headers = new Headers()
  if (options.contentType !== null) headers.set('content-type', options.contentType ?? 'application/json')
  return new Request(`${ORIGIN}${LOCAL_REMOTE_CONTROL_ROUTE}`, {
    method: options.method ?? 'POST',
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  })
}

function postBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ schema: 1, instanceId: INSTANCE, op: 'status', ...overrides })
}

async function json(response: Response): Promise<unknown> {
  return await response.json() as unknown
}

test('POST status returns the exact live status DTO and no token or query', async () => {
  const { service, calls } = serviceOf()
  const response = await createLocalRemoteControlHandler(INSTANCE, service)(requestOf({ body: postBody() }))
  assert.equal(response.status, 200)
  const text = await response.text()
  const body = JSON.parse(text) as { schema: number; instanceId: string; status: unknown }
  assert.equal(body.schema, 1)
  assert.equal(body.instanceId, INSTANCE)
  assert.deepEqual(parsePiTuiRemoteAccessStatus(body.status), STATUS)
  assert.doesNotMatch(text, /token|\?/iu)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(calls.status, 1)
  assert.equal(calls.links, 0)
})

test('POST link returns the official login URL and advertised base without any Web toggle', async () => {
  const url = `${ORIGIN}/?token=secret-token`
  const { service, calls } = serviceOf({ getLoginUrlForOwnerRoute: async () => ({ url }) })
  const response = await createLocalRemoteControlHandler(INSTANCE, service)(requestOf({ body: postBody({ op: 'link' }) }))
  assert.equal(response.status, 200)
  assert.deepEqual(await json(response), {
    schema: 1,
    instanceId: INSTANCE,
    url,
    advertisedBaseUrl: STATUS.advertisedBaseUrl,
  })
  assert.equal(calls.status, 1)
  assert.equal(calls.links, 1)
})

test('an advertised-base link keeps its exact entry path', async () => {
  const advertisedBaseUrl = 'https://proxy.example/ui/'
  const url = `${advertisedBaseUrl}?token=opaque`
  const { service } = serviceOf({
    status: { ...STATUS, advertisedBaseUrl, reachability: 'public-url' },
    getLoginUrlForOwnerRoute: async () => ({ url }),
  })
  const response = await createLocalRemoteControlHandler(INSTANCE, service)(requestOf({ body: postBody({ op: 'link' }) }))
  assert.equal(response.status, 200)
  const reply = parseLocalRemoteControlReply(await response.text())
  assert.equal(reply.kind, 'link')
  if (reply.kind !== 'link') return
  assert.equal(reply.url, url)
  assert.equal(reply.advertisedBaseUrl, advertisedBaseUrl)
})

test('a wrong instance is refused before any remote-access read', async () => {
  const { service, calls } = serviceOf()
  const response = await createLocalRemoteControlHandler(INSTANCE, service)(requestOf({
    body: postBody({ instanceId: '22222222-2222-4222-8222-222222222222' }),
  }))
  assert.equal(response.status, 409)
  assert.deepEqual(await json(response), { schema: 1, error: 'REMOTE_INSTANCE_MISMATCH' })
  assert.equal(calls.status, 0)
  assert.equal(calls.links, 0)
})

test('a status or link service throw maps to a fixed code with no message', async () => {
  for (const op of ['status', 'link'] as const) {
    const failure = op === 'status'
      ? { getStatusForOwnerRoute: async () => { throw new Error('raw /home/secret http://secret/?token=x') } }
      : { getLoginUrlForOwnerRoute: async () => { throw new Error('raw /home/secret http://secret/?token=x') } }
    const { service } = serviceOf(failure)
    const response = await createLocalRemoteControlHandler(INSTANCE, service)(requestOf({ body: postBody({ op }) }))
    assert.equal(response.status, 503, op)
    const text = await response.text()
    assert.deepEqual(JSON.parse(text), { schema: 1, error: 'REMOTE_CLI_UNAVAILABLE' })
    assert.doesNotMatch(text, /secret|token|\/home/u, op)
  }
})

test('a non-JSON content type is refused with 415 and zero side effects', async () => {
  const { service, calls } = serviceOf()
  const response = await createLocalRemoteControlHandler(INSTANCE, service)(
    requestOf({ contentType: 'text/plain', body: postBody() }),
  )
  assert.equal(response.status, 415)
  assert.deepEqual(await json(response), { schema: 1, error: 'REMOTE_INVALID_REQUEST' })
  assert.equal(calls.status, 0)
  assert.equal(calls.links, 0)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
})

test('malformed JSON, unknown fields and unknown ops are refused with 400', async () => {
  const { service, calls } = serviceOf()
  const handler = createLocalRemoteControlHandler(INSTANCE, service)
  for (const body of [
    '{not json',
    postBody({ extra: true }),
    JSON.stringify({ schema: 2, instanceId: INSTANCE, op: 'status' }),
    JSON.stringify({ schema: 1, instanceId: INSTANCE, op: 'destroy' }),
    JSON.stringify({ schema: 1, instanceId: INSTANCE }),
  ]) {
    const response = await handler(requestOf({ body }))
    assert.equal(response.status, 400, `body ${body} must be a 400`)
    assert.deepEqual(await json(response), { schema: 1, error: 'REMOTE_INVALID_REQUEST' })
  }
  assert.equal(calls.status, 0)
  assert.equal(calls.links, 0)
})

test('an oversized request body is refused before any remote-access read', async () => {
  const { service, calls } = serviceOf()
  const oversized = JSON.stringify({
    schema: 1,
    instanceId: INSTANCE,
    op: 'status',
    padding: 'x'.repeat(LOCAL_REMOTE_CONTROL_MAX_REQUEST_BYTES),
  })
  const response = await createLocalRemoteControlHandler(INSTANCE, service)(requestOf({ body: oversized }))
  assert.equal(response.status, 400)
  assert.deepEqual(await json(response), { schema: 1, error: 'REMOTE_INVALID_REQUEST' })
  assert.equal(calls.status, 0)
})

test('the route is POST-only', async () => {
  const { service, calls } = serviceOf()
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await createLocalRemoteControlHandler(INSTANCE, service)(
      requestOf({ method, body: undefined, contentType: null }),
    )
    assert.equal(response.status, 405, method)
    assert.deepEqual(await json(response), { schema: 1, error: 'REMOTE_INVALID_REQUEST' })
  }
  assert.equal(calls.status, 0)
})

test('parseLocalRemoteControlReply accepts all exact success and error shapes', () => {
  assert.deepEqual(parseLocalRemoteControlReply(JSON.stringify({ schema: 1, instanceId: INSTANCE, status: STATUS })),
    { kind: 'status', instanceId: INSTANCE, status: STATUS })
  assert.deepEqual(parseLocalRemoteControlReply(JSON.stringify({
    schema: 1, instanceId: INSTANCE, url: `${ORIGIN}/?token=x`, advertisedBaseUrl: `${ORIGIN}/`,
  })), { kind: 'link', instanceId: INSTANCE, url: `${ORIGIN}/?token=x`, advertisedBaseUrl: `${ORIGIN}/` })
  assert.deepEqual(parseLocalRemoteControlReply(JSON.stringify({ schema: 1, error: 'REMOTE_CLI_UNAVAILABLE' })),
    { kind: 'error', error: 'REMOTE_CLI_UNAVAILABLE' })
})

test('parseLocalRemoteControlReply rejects stray fields, bad status and wrong schema', () => {
  for (const value of [
    { schema: 1, instanceId: INSTANCE, status: { ...STATUS, token: 'leak' } },
    { schema: 1, instanceId: INSTANCE, status: { ...STATUS, advertisedBaseUrl: `${ORIGIN}/?token=x` } },
    { schema: 1, instanceId: INSTANCE, status: { ...STATUS, reachability: 'unknown' } },
    { schema: 1, instanceId: INSTANCE, url: `${ORIGIN}/?token=x` },
    { schema: 1, instanceId: INSTANCE, url: `${ORIGIN}/?token=x`, advertisedBaseUrl: `${ORIGIN}/`, extra: 1 },
    { schema: 1, instanceId: INSTANCE, url: '', advertisedBaseUrl: `${ORIGIN}/` },
    { schema: 1, instanceId: INSTANCE, url: `${ORIGIN}/?token=x`, advertisedBaseUrl: `${ORIGIN}/?query=1` },
    { schema: 1, error: 'NOT_A_CODE' },
    { schema: 2, instanceId: INSTANCE, status: STATUS },
    { schema: 1, instanceId: '', status: STATUS },
  ]) {
    assert.throws(() => parseLocalRemoteControlReply(JSON.stringify(value)), TypeError)
  }
  assert.throws(() => parseLocalRemoteControlReply('not json'), TypeError)
})
