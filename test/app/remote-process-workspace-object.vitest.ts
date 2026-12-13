/**
 * The Host-owned read-only Workspace directory-object route contract.
 *
 * These tests exercise the handler and the Client observation
 * helper: exact request/response shapes, the request/path/response bounds, the
 * instance fence and the fail-closed mapping. The OFFICIAL Owner-only Cookie
 * admission and the real Host inode fact are proven by the packed macOS
 * smoke, not here.
 *
 * @module @xmoon76/dsh-pi-tui/remote-process-workspace-object.vitest
 */

import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  createWorkspaceObjectHandler,
  isBoundedWorkspaceObjectPath,
  LOCAL_WORKSPACE_OBJECT_ROUTE,
  observeHostWorkspaceObject,
} from '../../src/app/remote-process/local-workspace-object.ts'

const INSTANCE = '11111111-1111-4111-8111-111111111111'
const ORIGIN = 'http://127.0.0.1:41001'

function tempDir(t: TestContext): string {
  return testLifecycle({ after: t.onTestFinished }).tempDir('dsh-workspace-object-')
}

function request(body: unknown, init: { method?: string; contentType?: string | null; raw?: string } = {}): Request {
  const headers = new Headers()
  if (init.contentType !== null) headers.set('content-type', init.contentType ?? 'application/json')
  return new Request(`${ORIGIN}${LOCAL_WORKSPACE_OBJECT_ROUTE}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.raw ?? JSON.stringify(body),
  })
}

/** One authenticated-fetch stand-in with a fixed response. */
function fetchOf(response: () => Response): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async () => response()
}

test('the Client observes the exact Host directory object through the handler, including an alias', async t => {
  const root = tempDir(t)
  const dir = join(root, 'real')
  mkdirSync(dir)
  const alias = join(root, 'alias')
  symlinkSync(dir, alias, 'dir')
  const handler = createWorkspaceObjectHandler(INSTANCE)
  const stat = statSync(dir, { bigint: true })
  const expected = { device: stat.dev.toString(), inode: stat.ino.toString() }
  // Route admission and authenticated HTTP are the installed-process owner's
  // responsibility; this transport only carries the real Request/Response.
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init)
    assert.equal(req.url, ORIGIN + LOCAL_WORKSPACE_OBJECT_ROUTE)
    const response = await handler(req)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/u)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const body = await response.clone().text()
    assert.ok(Buffer.byteLength(body, 'utf8') <= 1024)
    assert.deepEqual(JSON.parse(body), { schema: 1, instanceId: INSTANCE, ...expected })
    return response
  }
  for (const path of [dir, alias]) {
    assert.deepEqual(await observeHostWorkspaceObject(fetch, ORIGIN, INSTANCE, path),
      { kind: 'observed', ...expected })
  }
  assert.deepEqual(readdirSync(dir), [], 'the observation must not write into the directory')
})

test('the handler refuses every method, body, instance and path shape outside its contract', async t => {
  const root = tempDir(t)
  const dir = join(root, 'dir')
  mkdirSync(dir)
  const file = join(root, 'file.txt')
  writeFileSync(file, 'x')
  const handler = createWorkspaceObjectHandler(INSTANCE)
  const status = async (req: Request): Promise<number> => {
    const response = await handler(req)
    assert.equal(await response.text(), '', 'a refused route must not disclose Host paths or errors')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.status
  }
  assert.equal(await status(new Request(`${ORIGIN}${LOCAL_WORKSPACE_OBJECT_ROUTE}`, { method: 'GET' })), 405)
  assert.equal(await status(request({ instanceId: INSTANCE, path: dir }, { contentType: 'text/plain' })), 400)
  assert.equal(await status(request(undefined, { raw: 'not-json' })), 400)
  assert.equal(await status(request({ instanceId: INSTANCE, path: dir, extra: 1 })), 400)
  assert.equal(await status(request({ instanceId: INSTANCE })), 400)
  assert.equal(await status(request({ instanceId: '22222222-2222-4222-8222-222222222222', path: dir })), 409)
  assert.equal(await status(request({ instanceId: INSTANCE, path: '' })), 400)
  assert.equal(await status(request({ instanceId: INSTANCE, path: 'relative/path' })), 400)
  assert.equal(await status(request({ instanceId: INSTANCE, path: `${dir}\0tail` })), 400)
  assert.equal(await status(request({ instanceId: INSTANCE, path: `/${'a'.repeat(4096)}` })), 400)
  assert.equal(await status(request({ instanceId: INSTANCE, path: file })), 404)
  assert.equal(await status(request({ instanceId: INSTANCE, path: join(root, 'missing') })), 404)
  // An oversize body is refused before JSON parsing.
  assert.equal(await status(request(undefined, { raw: JSON.stringify({ instanceId: INSTANCE, path: dir, pad: 'x'.repeat(9 * 1024) }) })), 413)
})

test('Windows path admission accepts only an ordinary drive-absolute spelling', () => {
  for (const accepted of ['C:\\Users\\x', 'c:/Users/x', 'D:\\ws A']) {
    assert.equal(isBoundedWorkspaceObjectPath(accepted, 'win32'), true, accepted)
  }
  for (const refused of ['C:foo', '\\Users', '\\\\server\\share', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '', '/home/x']) {
    assert.equal(isBoundedWorkspaceObjectPath(refused, 'win32'), false, refused)
  }
  // The POSIX contract is unchanged.
  assert.equal(isBoundedWorkspaceObjectPath('/home/x', 'linux'), true)
  assert.equal(isBoundedWorkspaceObjectPath('relative', 'linux'), false)
  assert.equal(isBoundedWorkspaceObjectPath('C:\\Users\\x', 'linux'), false)
})

test('the Client rejects invalid or non-current external route responses', async () => {
  const cases: readonly [string, Response][] = [
    ['a non-200 status', new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } })],
    ['a non-JSON content type', Response.json(
      { schema: 1, instanceId: INSTANCE, device: '1', inode: '2' },
      { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } },
    )],
    ['a missing no-store', Response.json({ schema: 1, instanceId: INSTANCE, device: '1', inode: '2' })],
    ['an extra response key', Response.json(
      { schema: 1, instanceId: INSTANCE, device: '1', inode: '2', path: '/leak' },
      { headers: { 'cache-control': 'no-store' } },
    )],
    ['another instance', Response.json(
      { schema: 1, instanceId: '22222222-2222-4222-8222-222222222222', device: '1', inode: '2' },
      { headers: { 'cache-control': 'no-store' } },
    )],
    ['a number instead of a decimal string', Response.json(
      { schema: 1, instanceId: INSTANCE, device: 1, inode: '2' },
      { headers: { 'cache-control': 'no-store' } },
    )],
    ['an oversized response', Response.json(
      { schema: 1, instanceId: INSTANCE, device: '1', inode: '2', pad: 'x'.repeat(2 * 1024) },
      { headers: { 'cache-control': 'no-store' } },
    )],
  ]
  for (const [label, response] of cases) {
    const verdict = await observeHostWorkspaceObject(fetchOf(() => response), ORIGIN, INSTANCE, '/tmp/workspace')
    assert.equal(verdict.kind, 'unverified', label)
  }
  const unreachable = await observeHostWorkspaceObject(async () => { throw new Error('connection lost') }, ORIGIN, INSTANCE, '/tmp/workspace')
  assert.equal(unreachable.kind, 'unverified')
})

test('a cancelled observation aborts the in-flight request instead of waiting for the route timeout', async () => {
  const controller = new AbortController()
  let entered!: () => void
  const enteredRequest = new Promise<void>(resolve => { entered = resolve })
  const pending = observeHostWorkspaceObject(
    async (_input, init) => {
      entered()
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason) }, { once: true })
      })
    },
    ORIGIN,
    INSTANCE,
    '/tmp/workspace',
    controller.signal,
  )
  await enteredRequest
  controller.abort(new Error('startup stopped'))
  const verdict = await pending
  assert.equal(verdict.kind, 'unverified')
  assert.match(verdict.kind === 'unverified' ? verdict.reason : '', /aborted/u)
})

test('an already-cancelled signal never dispatches the observation request', async () => {
  const controller = new AbortController()
  controller.abort(new Error('already stopped'))
  let calls = 0
  const verdict = await observeHostWorkspaceObject(
    async () => { calls += 1; return Response.json({}) },
    ORIGIN,
    INSTANCE,
    '/tmp/workspace',
    controller.signal,
  )
  assert.equal(calls, 0)
  assert.equal(verdict.kind, 'unverified')
})
