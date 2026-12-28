/**
 * Remote Client target contracts: strict zero-credential launch envelope,
 * remote Host platform dialect projection and remote status host facts with
 * zero fabricated local PID/profile fields.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/remote-client-target
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import {
  hostShellPathLiteralDialectOf,
  startLocalClient,
  type ClientHostTarget,
  type RemoteClientHostFacts,
} from '../../src/app/remote-process/client-bootstrap.ts'
import { decodeRemoteLaunchEnvelope } from '../../src/app/remote-process/local-client-entry.ts'

const IDENTITY = {
  schema: 1 as const,
  protocol: LOCAL_PROTOCOL as typeof LOCAL_PROTOCOL,
  instanceId: '00000000-0000-4000-8000-000000000002',
  bundleVersion: '0.7.0',
  dshVersion: '0.3.0-rc.5',
  buildId: 'b'.repeat(64),
  hostPlatform: 'win32' as const,
  advertisedBaseUrl: 'https://proxy.example/ui/',
}

test('the remote launch envelope is strict and carries no credential fields', () => {
  assert.deepEqual(
    decodeRemoteLaunchEnvelope(JSON.stringify({
      version: 1,
      baseUrl: 'https://proxy.example/ui',
      relogin: true,
      sessionLaunch: { kind: 'lookup', query: ' mysql ' },
      presetId: 'minimal',
    })),
    {
      baseUrl: 'https://proxy.example/ui/',
      relogin: true,
      sessionLaunch: { kind: 'lookup', query: 'mysql' },
      presetId: 'minimal',
    },
  )
  for (const raw of [
    '{',
    JSON.stringify({ version: 2, baseUrl: 'https://proxy.example/ui/' }),
    JSON.stringify({ version: 1, baseUrl: 'https://proxy.example/ui/?token=secret' }),
    JSON.stringify({ version: 1, baseUrl: 'https://proxy.example/ui/', token: 'secret' }),
    JSON.stringify({ version: 1, baseUrl: 'https://proxy.example/ui/', sessionLaunch: { kind: 'continue' } }),
    JSON.stringify({ version: 1, baseUrl: 'https://proxy.example/ui/', relogin: 'yes' }),
  ]) {
    assert.throws(() => decodeRemoteLaunchEnvelope(raw))
  }
  assert.throws(
    () => decodeRemoteLaunchEnvelope(JSON.stringify({
      version: 1,
      baseUrl: 'https://proxy.example/ui/',
      sessionLaunch: { kind: 'unknown' },
    })),
    (error: unknown) => error instanceof Error
      && error.message.startsWith('remote client entry:')
      && !error.message.includes('local client entry:'),
    'invalid remote sessionLaunch errors keep the remote entry classification',
  )
})

test('the remote Host platform decides the shell literal dialect, never the Client OS', () => {
  assert.equal(hostShellPathLiteralDialectOf({ kind: 'remote', identity: IDENTITY, baseUrl: 'https://proxy.example/ui/' }), 'powershell')
  assert.equal(hostShellPathLiteralDialectOf({
    kind: 'remote',
    identity: { ...IDENTITY, hostPlatform: 'linux' },
    baseUrl: 'https://proxy.example/ui/',
  }), 'bash')
})

test('remote Client status projects remote-only Host facts with no fake PID, scope or local path', async () => {
  const context = new Context()
  const transport = {
    status: () => ({ transport: 'not-connected', activeWrappers: 0, liveSockets: 0 }),
    dispose: async () => {},
  }
  const host: ClientHostTarget = {
    kind: 'remote',
    identity: IDENTITY,
    baseUrl: 'https://proxy.example/ui/',
  }
  const handle = await startLocalClient(context, {
    sessionLaunch: { kind: 'lookup', query: 'mysql' },
    presetId: 'minimal',
  }, undefined, { transport: transport as never, host })
  try {
    const facts = handle.status.host as RemoteClientHostFacts
    assert.deepEqual(facts, {
      kind: 'remote',
      baseUrl: 'https://proxy.example/ui/',
      instanceId: IDENTITY.instanceId,
      protocol: LOCAL_PROTOCOL,
      bundleVersion: IDENTITY.bundleVersion,
      dshVersion: IDENTITY.dshVersion,
      buildId: IDENTITY.buildId,
      hostPlatform: 'win32',
    })
    for (const forbidden of ['hostPid', 'scopeId', 'hostKernelIdentity', 'profileRealpath', 'origin', 'hostStarttime']) {
      assert.equal(Object.hasOwn(facts, forbidden), false, `remote host facts never fabricate ${forbidden}`)
    }
    assert.deepEqual(handle.status.startupFacts, {
      sessionLaunch: { kind: 'lookup', query: 'mysql' },
      presetId: 'minimal',
    })
    assert.equal(handle.status.extensionService.present, true)
  } finally {
    await handle.dispose()
  }
})

test('schema-2 remote identity projects only common Host facts and never leaks scopeId', async () => {
  const identityV2 = {
    ...IDENTITY,
    schema: 2 as const,
    scopeId: 'c'.repeat(64),
  }
  const context = new Context()
  const transport = {
    status: () => ({ transport: 'not-connected', activeWrappers: 0, liveSockets: 0 }),
    dispose: async () => {},
  }
  const host: ClientHostTarget = {
    kind: 'remote',
    identity: identityV2,
    baseUrl: 'https://proxy.example/ui/',
  }
  const handle = await startLocalClient(context, { sessionLaunch: { kind: 'lookup', query: 'mysql' } }, undefined, {
    transport: transport as never,
    host,
  })
  try {
    const facts = handle.status.host as RemoteClientHostFacts
    assert.deepEqual(handle.status.host, {
      kind: 'remote',
      baseUrl: 'https://proxy.example/ui/',
      instanceId: identityV2.instanceId,
      protocol: LOCAL_PROTOCOL,
      bundleVersion: identityV2.bundleVersion,
      dshVersion: identityV2.dshVersion,
      buildId: identityV2.buildId,
      hostPlatform: 'win32',
    })
    assert.equal(Object.hasOwn(facts, 'scopeId'), false)
    assert.equal(Object.hasOwn(facts, 'advertisedBaseUrl'), false)
    assert.equal(JSON.stringify(handle.status).includes(identityV2.scopeId), false)
    assert.equal(hostShellPathLiteralDialectOf(host), 'powershell')
  } finally {
    await handle.dispose()
  }
})
