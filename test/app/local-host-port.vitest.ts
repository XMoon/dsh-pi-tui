/**
 * Daemon Host port policy resolution, the one default-port TCP probe, and the
 * official StartupError bind classifier.
 *
 * The probe cases use real Node sockets on test-owned dynamic loopback ports.
 * Actual Host and public-CLI behavior is proved separately by the packed
 * split-process lane.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-host-port
 */

import assert from 'node:assert/strict'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { test } from 'vitest'
import {
  BASE_WEBSERVER_CONFIG,
  DEFAULT_HOST_PORT,
  DEFAULT_HOST_BIND_HOST,
  HOST_PORT_PREFERENCE_ID,
  WEBSERVER_ID,
  WEBSERVER_PACKAGE,
  analyzeHostNetworkStack,
  HostPortConfigurationError,
  analyzeHostPortStack,
  bundleLayerOverridesWebserver,
  hostPortStackOverridden,
  isJsConfigExpression,
  isPreferredPortProbeFallback,
  layerOverridesPreferenceConfig,
  patchAffectsWebserver,
  probePreferredHostPort,
  selectHostStartupPort,
  webserverBindFailure,
  type StartupErrorConstructor,
} from '../../src/app/remote-process/local-host-port.ts'

function composeRow(overrides: {
  readonly profilePatch?: Record<string, unknown>
  readonly webserver?: Record<string, unknown>
  readonly preferenceName?: string
}) {
  const config = overrides.profilePatch?.config
  return {
    id: HOST_PORT_PREFERENCE_ID,
    name: overrides.preferenceName ?? '@xmoon76/dsh-pi-tui/web-preferences',
    ...(config === undefined ? {} : { config }),
  }
}

function webserverRow(overrides: {
  readonly profilePatch?: Record<string, unknown>
  readonly webserver?: Record<string, unknown>
  readonly preferenceName?: string
}) {
  return {
    id: WEBSERVER_ID,
    name: WEBSERVER_PACKAGE,
    config: { ...BASE_WEBSERVER_CONFIG },
    ...(overrides.webserver ?? {}),
  }
}

function rowsFor(overrides: {
  readonly profilePatch?: Record<string, unknown>
  readonly webserver?: Record<string, unknown>
  readonly preferenceName?: string
}) {
  const preference = composeRow(overrides)
  const webserver = webserverRow(overrides)
  return [preference, webserver]
}

function patchesFor(overrides: {
  readonly profilePatch?: Record<string, unknown>
  readonly webserver?: Record<string, unknown>
  readonly preferenceName?: string
}) {
  const preferenceName = overrides.preferenceName ?? '@xmoon76/dsh-pi-tui/web-preferences'
  return [
    {
      insert: [
        { id: HOST_PORT_PREFERENCE_ID, name: preferenceName },
        { id: WEBSERVER_ID, name: WEBSERVER_PACKAGE, config: { ...BASE_WEBSERVER_CONFIG } },
      ],
    },
    ...(overrides.profilePatch === undefined ? [] : [overrides.profilePatch]),
  ]
}

test('default and literal port policies resolve from the raw preference row', () => {
  for (const [config, expected] of [
    [undefined, 'auto'],
    [{}, 'auto'],
    [{ port: 'auto' }, 'auto'],
    [{ port: 0 }, 0],
    [{ port: 1 }, 1],
    [{ port: 65535 }, 65535],
  ] as const) {
    const overrides = config === undefined ? {} : { profilePatch: { id: HOST_PORT_PREFERENCE_ID, config } }
    const resolved = analyzeHostPortStack(patchesFor(overrides), rowsFor(overrides))
    assert.equal(resolved.kind, 'policy')
    if (resolved.kind === 'policy') assert.equal(resolved.policy, expected)
  }
})

test('a legacy whole-row expression keeps auto instead of deriving a port from its result', () => {
  const expression = { __jsExpr: '({ autoStart: true, port: 8080 })' }
  const overrides = { profilePatch: { id: HOST_PORT_PREFERENCE_ID, config: expression } }
  assert.equal(isJsConfigExpression(expression), true)
  const resolved = analyzeHostPortStack(patchesFor(overrides), rowsFor(overrides))
  assert.equal(resolved.kind, 'policy')
  if (resolved.kind === 'policy') {
    assert.equal(resolved.policy, 'auto')
    assert.deepEqual(resolved.rawConfig, expression)
  }
})

test('an explicit expression or non-integer port field is invalid configuration', () => {
  for (const port of [
    { __jsExpr: '8080' },
    1.5,
    -1,
    65536,
    '8080',
    null,
    true,
  ]) {
    const overrides = { profilePatch: { id: HOST_PORT_PREFERENCE_ID, config: { port } } }
    assert.throws(
      () => analyzeHostPortStack(patchesFor(overrides), rowsFor(overrides)),
      /invalid pi-tui-web-preferences\.port/u,
      `port=${JSON.stringify(port)} must be rejected`,
    )
  }
})

test('missing or duplicate carrier and webserver rows fail closed', () => {
  const patches = patchesFor({})
  const [preference, webserver] = rowsFor({})
  assert.throws(() => analyzeHostPortStack(patches, [preference]), /exactly one webserver/u)
  assert.throws(() => analyzeHostPortStack(patches, [webserver]), /exactly one pi-tui-web-preferences/u)
  assert.throws(() => analyzeHostPortStack(patches, [preference, preference, webserver]), /exactly one pi-tui-web-preferences/u)
  assert.throws(() => analyzeHostPortStack(patches, [preference, webserver, webserver]), /exactly one webserver/u)
})

test('an explicit webserver config override wins even when it equals the shipped base', () => {
  const patch = { id: WEBSERVER_ID, config: { host: '127.0.0.1', port: 0 } }
  const patches = patchesFor({ profilePatch: patch })
  const rows = rowsFor({})
  assert.equal(hostPortStackOverridden(patches, rows), true)
  assert.deepEqual(analyzeHostPortStack(patches, rows), { kind: 'overridden' })
})

test('a non-shipped package or changed webserver config is an advanced override', () => {
  const patches = patchesFor({})
  assert.equal(hostPortStackOverridden(patches, rowsFor({ webserver: { name: 'custom-webserver' } })), true)
  assert.equal(hostPortStackOverridden(patches, rowsFor({ webserver: { config: { host: '127.0.0.1', port: 8080 } } })), true)
  assert.equal(hostPortStackOverridden(patches, rowsFor({ webserver: { config: { host: '127.0.0.1', port: 0, extra: true } } })), true)
})

test('a webserver insert or config patch is recognized for source attribution', () => {
  assert.equal(patchAffectsWebserver({ id: WEBSERVER_ID, config: {} }), true)
  assert.equal(patchAffectsWebserver({ insert: [{ id: WEBSERVER_ID, name: WEBSERVER_PACKAGE }] }), true)
  assert.equal(patchAffectsWebserver({ id: WEBSERVER_ID, inject: [] }), false)
  assert.equal(patchAffectsWebserver({ insert: [{ id: 'other' }] }), false)
})

test('bundle source attribution ignores the shipped base insert but recognizes an advanced bundle', () => {
  const shipped = [{ insert: [{ id: WEBSERVER_ID, name: WEBSERVER_PACKAGE, config: { ...BASE_WEBSERVER_CONFIG } }] }]
  assert.equal(bundleLayerOverridesWebserver(shipped), false)
  assert.equal(bundleLayerOverridesWebserver([
    { insert: [{ id: WEBSERVER_ID, name: WEBSERVER_PACKAGE, config: { host: '127.0.0.1', port: 8080 } }] },
  ]), true)
  assert.equal(bundleLayerOverridesWebserver([
    { insert: [{ id: WEBSERVER_ID, name: 'custom-webserver', config: { ...BASE_WEBSERVER_CONFIG } }] },
  ]), true)
  assert.equal(bundleLayerOverridesWebserver([
    { id: WEBSERVER_ID, config: { host: '127.0.0.1', port: 0 } },
  ]), true)
  assert.equal(bundleLayerOverridesWebserver([
    { id: WEBSERVER_ID, name: 'different-name', config: { host: '127.0.0.1', port: 0 } },
  ]), false)
})

test('preference config override matching follows the official id/no-insert/name rule', () => {
  const rowName = '@xmoon76/dsh-pi-tui/web-preferences'
  assert.equal(layerOverridesPreferenceConfig([{ id: HOST_PORT_PREFERENCE_ID, config: {} }], rowName), true)
  assert.equal(layerOverridesPreferenceConfig([{ id: HOST_PORT_PREFERENCE_ID, name: rowName, config: {} }], rowName), true)
  assert.equal(layerOverridesPreferenceConfig([{ id: HOST_PORT_PREFERENCE_ID, name: 'other', config: {} }], rowName), false)
  assert.equal(layerOverridesPreferenceConfig([{ id: HOST_PORT_PREFERENCE_ID, insert: [], config: {} }], rowName), false)
  assert.equal(layerOverridesPreferenceConfig([{ id: HOST_PORT_PREFERENCE_ID, disabled: true }], rowName), false)
})

async function listen(server: Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return (server.address() as AddressInfo).port
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })
}

test('the production probe closes a free port and reports an occupied one without stealing its blocker', async () => {
  const owner = createServer()
  const port = await listen(owner, 0)
  await close(owner)
  assert.equal(await probePreferredHostPort(port), true, 'a free dynamic loopback port must probe available')

  const blocker = createServer()
  await listen(blocker, port)
  try {
    assert.equal(await probePreferredHostPort(port), false, 'an occupied port must resolve unavailable')
    assert.equal(blocker.listening, true, 'the probe must not close the owner blocker')
    assert.equal((blocker.address() as AddressInfo).port, port)
    const selected = await selectHostStartupPort('auto', () => probePreferredHostPort(port))
    assert.deepEqual(selected, { port: 0, fallback: true })
  } finally {
    await close(blocker)
  }
  assert.equal(await probePreferredHostPort(port), true, 'after the blocker closes the same port probes free again')
})

test('auto selects the product default when free while fixed and zero never probe', async () => {
  let probes = 0
  const free = await selectHostStartupPort('auto', async port => {
    probes += 1
    assert.equal(port, DEFAULT_HOST_PORT)
    return true
  })
  assert.deepEqual(free, { port: DEFAULT_HOST_PORT, fallback: false })
  assert.equal(probes, 1)
  for (const policy of [0, 1, 8080, 65535] as const) {
    const selected = await selectHostStartupPort(policy, async () => {
      throw new Error('fixed and zero policies must not run the default-port probe')
    })
    assert.deepEqual(selected, { port: policy, fallback: false })
  }
})

test('only EADDRINUSE on every platform and Windows EACCES authorize fallback', async () => {
  assert.equal(isPreferredPortProbeFallback({ code: 'EADDRINUSE' }, 'linux'), true)
  assert.equal(isPreferredPortProbeFallback({ code: 'EADDRINUSE' }, 'darwin'), true)
  assert.equal(isPreferredPortProbeFallback({ code: 'EADDRINUSE' }, 'win32'), true)
  assert.equal(isPreferredPortProbeFallback({ code: 'EACCES' }, 'win32'), true)
  assert.equal(isPreferredPortProbeFallback({ code: 'EACCES' }, 'darwin'), false)
  assert.equal(isPreferredPortProbeFallback({ code: 'EACCES' }, 'linux'), false)
  assert.equal(isPreferredPortProbeFallback({ code: 'EADDRNOTAVAIL' }, 'win32'), false)
  assert.equal(isPreferredPortProbeFallback(new Error('not an errno object'), 'linux'), false)
  await assert.rejects(
    selectHostStartupPort('auto', async () => {
      throw Object.assign(new Error('address not available'), { code: 'EADDRNOTAVAIL' })
    }),
    /address not available/u,
    'a non-fallback probe failure must not be swallowed',
  )
})

class FakeStartupError extends Error {
  readonly entries: readonly Record<string, unknown>[]
  constructor(entries: readonly Record<string, unknown>[]) {
    super('fake startup failure')
    this.entries = entries
  }
}

const FakeStartupErrorConstructor = FakeStartupError as unknown as StartupErrorConstructor

function officialBindEntry(error: unknown = { code: 'EADDRINUSE' }): Record<string, unknown> {
  return {
    id: WEBSERVER_ID,
    module: WEBSERVER_PACKAGE,
    required: true,
    outcome: { kind: 'failed', error },
  }
}

test('the official StartupError entry proves only webserver bind errno values', () => {
  assert.equal(webserverBindFailure(new FakeStartupError([officialBindEntry()]), FakeStartupErrorConstructor), 'EADDRINUSE')
  assert.equal(
    webserverBindFailure(new FakeStartupError([officialBindEntry({ code: 'EADDRNOTAVAIL' })]), FakeStartupErrorConstructor),
    'EADDRNOTAVAIL',
  )
  assert.equal(
    webserverBindFailure(new FakeStartupError([officialBindEntry({ code: 'EACCES' })]), FakeStartupErrorConstructor),
    'EACCES',
  )
  assert.equal(
    webserverBindFailure(
      new AggregateError([
        new FakeStartupError([officialBindEntry()]),
        new Error('cleanup failed'),
      ]),
      FakeStartupErrorConstructor,
    ),
    'EADDRINUSE',
    'the official cleanup AggregateError wrapper still exposes the entry-proven bind errno',
  )
})

test('the network stack resolves the bind/port listen axis plus the always-effective public/trust axis', () => {
  const defaults = analyzeHostNetworkStack(patchesFor({}), rowsFor({}))
  assert.deepEqual(defaults, {
    listen: { kind: 'policy', bindHost: DEFAULT_HOST_BIND_HOST, port: 'auto' },
    publicUrl: '',
    trustedHosts: [],
  })

  const overrides = {
    profilePatch: {
      id: HOST_PORT_PREFERENCE_ID,
      config: {
        bindHost: '::1',
        port: 8080,
        publicUrl: 'https://proxy.example/ui',
        trustedHosts: ['proxy.example', '127.0.0.1:3081'],
      },
    },
  }
  assert.deepEqual(analyzeHostNetworkStack(patchesFor(overrides), rowsFor(overrides)), {
    listen: { kind: 'policy', bindHost: '::1', port: 8080 },
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example', '127.0.0.1:3081'],
  })
})

test('a malformed network field fails the network stack closed while daemon port stays independently readable', () => {
  for (const bindHost of ['0.0.0.0', '::', '::ffff:0.0.0.0', 'fe80::1%en0', 'localhost', '', 123]) {
    const overrides = { profilePatch: { id: HOST_PORT_PREFERENCE_ID, config: { bindHost } } }
    assert.throws(
      () => analyzeHostNetworkStack(patchesFor(overrides), rowsFor(overrides)),
      (error: unknown) => error instanceof HostPortConfigurationError && /bindHost/u.test(error.message),
      `bindHost=${JSON.stringify(bindHost)}`,
    )
  }
  for (const publicUrl of ['https://proxy.example/?x=1', 'https://proxy.example/#f', 'proxy.example/ui', 'https://user@proxy.example']) {
    const overrides = { profilePatch: { id: HOST_PORT_PREFERENCE_ID, config: { publicUrl } } }
    assert.throws(
      () => analyzeHostNetworkStack(patchesFor(overrides), rowsFor(overrides)),
      (error: unknown) => error instanceof HostPortConfigurationError && /publicUrl/u.test(error.message),
      `publicUrl=${publicUrl}`,
    )
  }
  for (const trustedHosts of [['user@example.com'], ['example.com/path'], ['example.com:3081 '], ['example.com:080'], 'example.com']) {
    const overrides = { profilePatch: { id: HOST_PORT_PREFERENCE_ID, config: { trustedHosts } } }
    assert.throws(
      () => analyzeHostNetworkStack(patchesFor(overrides), rowsFor(overrides)),
      /trustedHosts/u,
      `trustedHosts=${JSON.stringify(trustedHosts)}`,
    )
  }
  // A bad network field never blocks the independent `daemon port` read.
  const broken = {
    profilePatch: {
      id: HOST_PORT_PREFERENCE_ID,
      config: { port: 'auto', bindHost: '0.0.0.0', publicUrl: 'not a url', trustedHosts: ['bad host'] },
    },
  }
  assert.equal(analyzeHostPortStack(patchesFor(broken), rowsFor(broken)).kind, 'policy')
})

test('the webserver override yields the listen axis while publicUrl and trustedHosts stay effective', () => {
  const overrides = {
    profilePatch: {
      id: HOST_PORT_PREFERENCE_ID,
      config: {
        bindHost: '0.0.0.0',
        port: 99999,
        publicUrl: 'https://proxy.example/ui',
        trustedHosts: ['proxy.example'],
      },
    },
  }
  const patches = [
    ...patchesFor(overrides),
    { id: WEBSERVER_ID, config: { host: '192.168.1.4', port: 9000 } },
  ]
  const rows = rowsFor({ ...overrides, webserver: { config: { host: '192.168.1.4', port: 9000 } } })
  assert.deepEqual(analyzeHostNetworkStack(patches, rows), {
    listen: { kind: 'overridden' },
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example'],
  })
})

test('the preferred-port probe binds the configured IPv6 loopback address', async () => {
  const owner = createServer()
  const port = await new Promise<number>((resolve, reject) => {
    owner.once('error', reject)
    owner.listen(0, '::1', () => resolve((owner.address() as AddressInfo).port))
  })
  await close(owner)
  assert.equal(await probePreferredHostPort(port, '::1'), true)
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(port, '::1', () => resolve())
  })
  try {
    assert.equal(await probePreferredHostPort(port, '::1'), false)
  } finally {
    await close(blocker)
  }
})

test('unrelated entries, non-webserver packages, other outcomes and message text are not bind proof', () => {
  for (const error of [
    new FakeStartupError([{ ...officialBindEntry(), id: 'other' }]),
    new FakeStartupError([{ ...officialBindEntry(), module: 'custom-webserver' }]),
    new FakeStartupError([{ ...officialBindEntry(), outcome: { kind: 'pending', missing: ['x'] } }]),
    new FakeStartupError([officialBindEntry({ code: 'EPERM' })]),
    new Error('EADDRINUSE: guessed from text only'),
    new AggregateError([new Error('nested EADDRINUSE text')], 'aggregate'),
  ]) {
    assert.equal(webserverBindFailure(error, FakeStartupErrorConstructor), undefined)
  }
  assert.equal(
    webserverBindFailure(
      new AggregateError([
        new Error('outer'),
        new AggregateError([new FakeStartupError([officialBindEntry()])]),
      ]),
      FakeStartupErrorConstructor,
    ),
    undefined,
    'arbitrary nested error trees are not searched',
  )
})
