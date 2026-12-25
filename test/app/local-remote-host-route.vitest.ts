/**
 * The narrow owner-only remote-host identity DTO: strict parser, no local
 * path/PID/kernel identity, and the exact JSON response headers.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-remote-host-route
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createLocalRemoteHostHandler,
  hostPlatformOf,
  LOCAL_REMOTE_HOST_ROUTE,
  parseLocalRemoteHostIdentity,
  type LocalRemoteHostIdentity,
} from '../../src/app/remote-process/local-remote-host-route.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'

const IDENTITY: LocalRemoteHostIdentity = {
  schema: 1,
  protocol: LOCAL_PROTOCOL,
  instanceId: '11111111-1111-4111-8111-111111111111',
  bundleVersion: '0.7.0',
  dshVersion: '0.3.0-rc.5',
  buildId: 'a'.repeat(64),
  hostPlatform: 'linux',
  advertisedBaseUrl: 'https://proxy.example/ui/',
}

test('the remote-host identity carries no local path, PID or kernel identity', () => {
  assert.equal(LOCAL_REMOTE_HOST_ROUTE, '/api/pi-tui.remote-host')
  assert.deepEqual(Object.keys(IDENTITY).sort(), [
    'advertisedBaseUrl', 'buildId', 'bundleVersion', 'dshVersion',
    'hostPlatform', 'instanceId', 'protocol', 'schema',
  ])
  assert.deepEqual(parseLocalRemoteHostIdentity(IDENTITY), IDENTITY)
  assert.equal(hostPlatformOf('darwin'), 'darwin')
  assert.throws(() => hostPlatformOf('aix'), /unsupported host platform/u)
})

test('the strict parser refuses extra local identity fields and malformed values', () => {
  for (const value of [
    { ...IDENTITY, profileRealpath: '/home/user/.dsh/profile' },
    { ...IDENTITY, hostPid: 4242 },
    { ...IDENTITY, hostKernelIdentity: { pid: 4242 } },
    { ...IDENTITY, schema: 2 },
    { ...IDENTITY, protocol: 'dsh-pi-tui/local/2' },
    { ...IDENTITY, instanceId: '' },
    { ...IDENTITY, hostPlatform: 'freebsd' },
    { ...IDENTITY, advertisedBaseUrl: 'https://proxy.example/ui' },
    { ...IDENTITY, advertisedBaseUrl: 'https://proxy.example/ui/?x=1' },
  ]) {
    assert.throws(() => parseLocalRemoteHostIdentity(value), TypeError)
  }
  assert.throws(() => parseLocalRemoteHostIdentity(null), TypeError)
})

test('the handler answers the exact identity JSON with no-store headers', async () => {
  const response = await createLocalRemoteHostHandler(IDENTITY)(new Request('http://127.0.0.1:3081/api/pi-tui.remote-host'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await response.json(), IDENTITY)
})
