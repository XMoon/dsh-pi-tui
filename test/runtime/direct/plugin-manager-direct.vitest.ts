/**
 * Contract tests for the Direct Plugin Manager adapter (P1-A): the only layer
 * that knows the official `pluginManager` Host service. It must map official
 * records onto detached TUI facts, forward semantic operations unchanged, and
 * correlate install events by request id without exposing a Host object.
 * @module @xmoon76/dsh-pi-tui/plugin-manager-direct.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import {
  DirectPluginManagerPort,
  type PluginManagerHostContextLike,
  type PluginManagerServiceLike,
} from '../../../src/runtime/direct/plugin-manager-direct.ts'

function change(overrides: Record<string, unknown> = {}): never {
  return {
    changed: true,
    application: 'applied',
    stage: 'enable',
    target: 'x',
    ...overrides,
  } as never
}

function fakeService(overrides: Partial<PluginManagerServiceLike> = {}): PluginManagerServiceLike {
  return {
    listBundles: async () => [],
    listPlugins: async () => [],
    registries: async () => ({ registry: null, fallbackRegistries: [], resolved: null }),
    listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
    inspect: async () => ({ status: 'refused', problem: 'unknown', reason: 'nope' }),
    setBundleEnabled: async () => change(),
    setPluginEnabled: async () => change(),
    removeBundle: async () => change({ stage: 'remove' }),
    installBundle: async () => change({ stage: 'install' }),
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    listVersions: async () => ({
      status: 'listed',
      installed: '1.0.0',
      registry: 'https://registry.example/',
      attempts: [{ registry: 'https://registry.example/' }],
      versions: [{ version: '1.1.0', tags: ['latest'], prerelease: false, bundle: true }],
      omitted: 0,
    }),
    updateBundle: async (_name, version) => ({
      from: '1.0.0',
      to: version,
      step: 'install',
      result: { changed: true, application: 'applied', stage: 'install', target: 'pkg', version },
    }),
    ...overrides,
  } as PluginManagerServiceLike
}

function host(service: unknown): { ctx: PluginManagerHostContextLike; listeners: Map<string, Set<(payload: unknown) => void>> } {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const ctx: PluginManagerHostContextLike = {
    get: (name: string) => name === 'pluginManager' ? service : undefined,
    // The recording double for the framework's typed `on`: the map is keyed by
    // the official event name so the tests can fan one payload out.
    on: ((name: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => { set.delete(listener); return true }
    }) as PluginManagerHostContextLike['on'],
  }
  return { ctx, listeners }
}

test('snapshot maps bundles/plugins/registries/exemptions onto frozen detached facts', async () => {
  const port = new DirectPluginManagerPort(host(fakeService({
    listBundles: async () => [
      {
        name: '@xmoon76/dsh-pi-tui',
        version: '0.4.8',
        official: false,
        availability: 'profile',
        source: 'file:/home/user/plugins/dsh-pi-tui',
        meta: { title: { en: 'TUI' }, description: 'the surface' },
        description: 'manifest description',
        enabled: true,
        installed: true,
        optional: false,
        removable: true,
        rows: [{ rowId: 'tui-app', moduleName: '@xmoon76/dsh-pi-tui', meta: { title: 'App' }, entryId: 'e-app' as never }],
        overrides: ['tool-bash'],
      },
    ],
    listPlugins: async () => [
      { entryId: 'e-app' as never, moduleName: '@xmoon76/dsh-pi-tui', meta: { description: 'app row' }, enabled: true, fiberPhase: 'active', patchId: 'tui-app' },
      { entryId: 'e-ro' as never, moduleName: 'locked', enabled: false, fiberPhase: 'failed', readOnlyReason: 'unaddressable' },
    ],
    registries: async () => ({ registry: 'https://r', fallbackRegistries: ['https://f'], resolved: 'https://r' }),
    listVersionExemptions: () => ({ exemptions: { 'pkg@1.0.0': ['0.1.7-rc.1'] }, warnings: ['bad record'] }),
  })).ctx)

  const snapshot = await port.snapshot()
  assert.equal(snapshot.bundles.length, 1)
  const bundle = snapshot.bundles[0]!
  assert.equal(bundle.name, '@xmoon76/dsh-pi-tui')
  assert.equal(bundle.title, 'TUI')
  assert.equal(bundle.description, 'manifest description')
  // rc.2 catalog/source facts survive the shared mapping unchanged.
  assert.equal(bundle.official, false)
  assert.equal(bundle.availability, 'profile')
  assert.equal(bundle.source, 'file:/home/user/plugins/dsh-pi-tui')
  assert.equal(bundle.installTarget, undefined)
  // A Host bundle always carries the declared update capability…
  assert.equal(bundle.update, undefined)
  // …while an absent default-listing decision stays ABSENT (never `false`).
  assert.equal('listedByDefault' in bundle, false)
  assert.equal(bundle.rows[0]!.title, 'App')
  assert.equal(bundle.rows[0]!.entryId, 'e-app')
  assert.deepEqual([...bundle.overrides], ['tool-bash'])
  assert.equal(snapshot.plugins[0]!.patchId, 'tui-app')
  assert.equal(snapshot.plugins[0]!.title, undefined)
  assert.equal(snapshot.plugins[0]!.description, 'app row')
  assert.equal(snapshot.plugins[1]!.readOnlyReason, 'unaddressable')
  assert.deepEqual(snapshot.registries, { registry: 'https://r', fallbackRegistries: ['https://f'], resolved: 'https://r' })
  assert.equal(snapshot.exemptions[0]!.packageVersion, 'pkg@1.0.0')
  assert.deepEqual([...snapshot.exemptions[0]!.runtimeVersions], ['0.1.7-rc.1'])
  assert.deepEqual([...snapshot.exemptionWarnings], ['bad record'])
  assert.ok(Object.isFrozen(snapshot))
  assert.ok(Object.isFrozen(bundle))
  assert.ok(Object.isFrozen(snapshot.plugins))
  // No Host object leaks: the mapped bundle carries only primitive arrays.
  assert.equal((snapshot.bundles[0] as { error?: unknown }).error, undefined)
})

test('inspect/mutations forward the exact spec, registry and request id', async () => {
  const calls: unknown[] = []
  const port = new DirectPluginManagerPort(host(fakeService({
    inspect: async (spec, options, signal) => {
      calls.push({ spec, options, aborted: signal?.aborted })
      return { status: 'accepted', kind: 'registry', name: 'pkg', version: '1.0.0', bundle: true, registry: 'https://r' }
    },
    setBundleEnabled: async (name, enabled) => { calls.push({ name, enabled }); return change() },
    setPluginEnabled: async (id, enabled) => { calls.push({ id, enabled }); return change() },
    installBundle: async (spec, options) => { calls.push({ spec, options }); return change({ stage: 'install' }) },
    waitForInstall: async (requestId) => { calls.push({ waitFor: String(requestId) }); return null },
    cancelInstall: async (requestId) => { calls.push({ cancelFor: String(requestId) }); return { status: 'too-late' } },
  })).ctx)

  const signal = new AbortController().signal
  const inspection = await port.inspect('pkg', 'https://r', signal)
  assert.equal(inspection.status, 'accepted')
  assert.deepEqual(calls[0], { spec: 'pkg', options: { registry: 'https://r' }, aborted: false })

  await port.setBundleEnabled('@xmoon76/dsh-pi-tui', false)
  assert.deepEqual(calls[1], { name: '@xmoon76/dsh-pi-tui', enabled: false })
  await port.setPluginEnabled('e1', true)
  assert.deepEqual(calls[2], { id: 'e1', enabled: true })

  await port.startInstall({ requestId: 'req-1', spec: 'pkg', registry: 'https://r', enabled: true })
  assert.equal((calls[3] as { spec: string }).spec, 'pkg')
  assert.deepEqual(calls[3], { spec: 'pkg', options: { requestId: 'req-1', registry: 'https://r', enabled: true } })
  await port.waitForInstall('req-1')
  assert.deepEqual(calls[4], { waitFor: 'req-1' })
  const cancellation = await port.cancelInstall('req-1')
  assert.deepEqual(cancellation, { status: 'too-late' })
  assert.deepEqual(calls[5], { cancelFor: 'req-1' })
})

test('subscribeInstall delivers detached phase/log events and unsubscribes', () => {
  const { ctx, listeners } = host(fakeService())
  const port = new DirectPluginManagerPort(ctx)
  const received: unknown[] = []
  const off = port.subscribeInstall(event => received.push(event))

  const state = [...listeners.get('plugin-manager/install-state')!][0]!
  state({ requestId: 'req-1', phase: 'installing', attempt: { registry: 'https://r', index: 1, total: 2 } })
  const log = [...listeners.get('plugin-manager/install-log')!][0]!
  log({ requestId: 'req-1', jobId: 'job-1', argv: ['pnpm'], cwd: '/p', stream: 'stderr', text: 'boom', exitCode: 1 })

  assert.deepEqual(received[0], {
    kind: 'phase',
    phase: { requestId: 'req-1', phase: 'installing', attempt: { registry: 'https://r', index: 1, total: 2 } },
  })
  assert.deepEqual(received[1], {
    kind: 'log',
    log: { requestId: 'req-1', jobId: 'job-1', stream: 'stderr', text: 'boom' },
  })
  off()
  assert.equal([...listeners.get('plugin-manager/install-state')!].length, 0)
  assert.equal([...listeners.get('plugin-manager/install-log')!].length, 0)
})

test('subscribeInvalidation maps the official plugin-manager/changed and unsubscribes', () => {
  const { ctx, listeners } = host(fakeService())
  const port = new DirectPluginManagerPort(ctx)
  let invalidations = 0
  const off = port.subscribeInvalidation(() => { invalidations += 1 })

  const changed = [...listeners.get('plugin-manager/changed')!][0]!
  changed({ reason: 'bundle' })
  assert.equal(invalidations, 1, 'the Host change is one invalidation hint, not business truth')

  off()
  assert.equal([...listeners.get('plugin-manager/changed')!].length, 0, 'dispose releases the subscription')
})

test('a missing pluginManager service fails loud, never silently', async () => {
  const port = new DirectPluginManagerPort({ get: () => undefined, on: () => () => false })
  await assert.rejects(() => port.snapshot(), /pluginManager service unavailable/)
})

test('a missing official catalog entry keeps official/availability/installTarget exactly', async () => {
  const port = new DirectPluginManagerPort(host(fakeService({
    listBundles: async () => [{
      name: '@deepseek-ai/dsh-experimental-auto-review',
      official: true,
      availability: 'missing',
      installTarget: { spec: '@deepseek-ai/dsh-experimental-auto-review@0.2.1-rc.2', version: '0.2.1-rc.2' },
      enabled: false,
      installed: false,
      optional: true,
      removable: false,
      rows: [],
      overrides: [],
    }],
  })).ctx)

  const snapshot = await port.snapshot()
  const bundle = snapshot.bundles[0]!
  assert.equal(bundle.official, true)
  assert.equal(bundle.availability, 'missing')
  assert.deepEqual(bundle.installTarget, {
    spec: '@deepseek-ai/dsh-experimental-auto-review@0.2.1-rc.2',
    version: '0.2.1-rc.2',
  })
  assert.equal(bundle.installed, false)
  assert.equal(bundle.optional, true)
})

test('the rc.1 default-listing, update capability and platform refusal survive the shared mapping', async () => {
  const port = new DirectPluginManagerPort(host(fakeService({
    listBundles: async () => [
      {
        name: '@fixture/platform-limited-bundle',
        official: true,
        availability: 'missing',
        installTarget: { spec: '@fixture/platform-limited-bundle@0.2.2-rc.1', version: '0.2.2-rc.1' },
        listedByDefault: false,
        enabled: false,
        installed: false,
        optional: false,
        removable: false,
        error: { code: 'unsupported-platform', diagnostic: 'This package supports darwin only.' },
        rows: [],
        overrides: [],
      },
      {
        name: '@deepseek-ai/dsh-shipped',
        official: true,
        availability: 'installation',
        enabled: false,
        installed: true,
        optional: true,
        removable: false,
        rows: [],
        overrides: [],
      },
      {
        name: 'profile-owned',
        official: false,
        availability: 'profile',
        source: 'https://registry.example/profile-owned',
        listedByDefault: true,
        enabled: true,
        installed: true,
        optional: false,
        removable: true,
        update: 'registry',
        rows: [],
        overrides: [],
      },
    ],
  })).ctx)

  const snapshot = await port.snapshot()
  const platformRefused = snapshot.bundles[0]!
  assert.equal(platformRefused.listedByDefault, false, 'the Host default-listing decision is carried verbatim')
  assert.equal(platformRefused.update, undefined)
  // The official code AND its diagnostic text survive; nothing is normalized.
  assert.deepEqual(platformRefused.error, {
    code: 'unsupported-platform',
    diagnostic: 'This package supports darwin only.',
  })
  assert.equal(platformRefused.installTarget?.spec, '@fixture/platform-limited-bundle@0.2.2-rc.1')
  // An ABSENT Host decision is never masked with a fabricated default.
  assert.equal('listedByDefault' in snapshot.bundles[1]!, false)
  assert.equal('update' in snapshot.bundles[1]!, false, 'a shipped bundle declares no update source unless the Host says so')
  assert.equal(snapshot.bundles[2]!.listedByDefault, true)
  assert.equal(snapshot.bundles[2]!.update, 'registry', 'the Host-declared update source is preserved')
  assert.ok(Object.isFrozen(snapshot.bundles[2]))
})

test('the detached change result preserves the rc.2 restart/version/build facts', async () => {
  const port = new DirectPluginManagerPort(host(fakeService({
    installBundle: async () => change({
      stage: 'install',
      application: 'restart-required',
      restartReason: 'no-hmr',
      bundle: 'pkg',
      version: '2.3.4',
      pendingBuilds: ['esbuild'],
      approvedBuilds: ['sharp'],
      registries: ['https://r', null],
      failedAt: 'registry',
      packageResult: {
        exitCode: 1,
        output: 'ERR_PNPM_BUILD_BLOCKED',
        logPath: '/host-only/profile/install.log',
        truncated: false,
        kind: 'build-blocked',
        timedOut: false,
        incompatible: [{ name: 'pkg', version: '2.3.4', runtimeVersion: '0.2.1-rc.2', requirements: { 'engines.dsh': '>=9' } }],
      },
    }),
  })).ctx)

  const changeFact = await port.startInstall({ requestId: 'req-1', spec: 'pkg', registry: null, enabled: true })
  assert.equal(changeFact.application, 'restart-required')
  assert.equal(changeFact.restartReason, 'no-hmr')
  assert.equal(changeFact.version, '2.3.4')
  assert.deepEqual([...changeFact.pendingBuilds!], ['esbuild'])
  assert.deepEqual([...changeFact.approvedBuilds!], ['sharp'])
  assert.deepEqual([...changeFact.registries!], ['https://r', null])
  assert.equal(changeFact.failedAt, 'registry')
  assert.equal(changeFact.packageResult?.kind, 'build-blocked')
  assert.equal(changeFact.packageResult?.output, 'ERR_PNPM_BUILD_BLOCKED')
  assert.equal('logPath' in (changeFact.packageResult ?? {}), false, 'a Host profile path never enters the semantic port')
  assert.equal(changeFact.packageResult?.incompatible?.[0]?.name, 'pkg')
  assert.ok(Object.isFrozen(changeFact))
  assert.ok(Object.isFrozen(changeFact.packageResult))
  assert.ok(Object.isFrozen(changeFact.pendingBuilds))
})

test('the TUI plugin-manager source never touches profile/process internals', () => {
  // rc.2 owns run/process recovery internally (plan §14.3): the TUI must never
  // read the run registry, a process group, or the profile lockfile.
  for (const file of [
    '../../../src/app/plugin-manager/controller.ts',
    '../../../src/app/plugin-manager/host-registry.ts',
    '../../../src/runtime/plugin-manager-port.ts',
    '../../../src/runtime/direct/plugin-manager-direct.ts',
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const token of ['run.json', 'process group', 'pnpm-lock.yaml', '.plugin-manager']) {
      assert.ok(!source.includes(token), `${file} must not reference ${token}`)
    }
  }
})

// ── S5-PR2: official version listing and update ─────────────────────────────

test('listVersions asks the Host default registry plan and maps every version fact verbatim', async () => {
  const calls: unknown[] = []
  const port = new DirectPluginManagerPort(host(fakeService({
    listVersions: async (name, options, signal) => {
      calls.push({ name, options, aborted: signal?.aborted })
      return {
        status: 'listed',
        installed: '1.0.0',
        registry: 'https://registry.example/',
        attempts: [
          { registry: 'https://fallback.example/', problem: 'network', reason: 'offline' },
          { registry: 'https://registry.example/' },
        ],
        versions: [
          {
            version: '1.1.0',
            publishedAt: '2026-01-02T03:04:05.000Z',
            tags: ['latest'],
            prerelease: false,
            bundle: true,
          },
          {
            version: '1.2.0-rc.1',
            tags: ['next'],
            prerelease: true,
            deprecated: 'use 1.1.x',
            bundle: false,
            incompatible: {
              name: 'pkg',
              version: '1.2.0-rc.1',
              runtimeVersion: '0.2.2-rc.1',
              requirements: { 'engines.dsh': '>=9' },
            },
          },
        ],
        omitted: 2,
      }
    },
  })).ctx)

  const signal = new AbortController().signal
  const list = await port.listVersions('pkg', signal)
  assert.deepEqual(calls, [{ name: 'pkg', options: {}, aborted: false }],
    'the Client never supplies a registry to the Host read')
  assert.equal(list.status, 'listed')
  if (list.status !== 'listed') return
  assert.equal(list.installed, '1.0.0')
  assert.equal(list.registry, 'https://registry.example/')
  assert.equal(list.omitted, 2)
  assert.equal(list.attempts.length, 2)
  assert.equal(list.attempts[0]!.problem, 'network')
  assert.equal(list.attempts[0]!.reason, 'offline')
  assert.equal(list.versions[0]!.version, '1.1.0')
  assert.deepEqual([...list.versions[0]!.tags], ['latest'])
  assert.equal(list.versions[0]!.publishedAt, '2026-01-02T03:04:05.000Z')
  assert.equal(list.versions[1]!.prerelease, true)
  assert.equal(list.versions[1]!.deprecated, 'use 1.1.x')
  assert.equal(list.versions[1]!.bundle, false)
  assert.equal(list.versions[1]!.incompatible?.requirements['engines.dsh'], '>=9')
  assert.ok(Object.isFrozen(list))
  assert.ok(Object.isFrozen(list.versions))
  assert.ok(Object.isFrozen(list.versions[0]))
  assert.ok(Object.isFrozen(list.versions[0]!.tags))
})

test('listVersions maps a refused Host answer without inventing a status', async () => {
  const port = new DirectPluginManagerPort(host(fakeService({
    listVersions: async () => ({
      status: 'refused',
      problem: 'not-updatable',
      reason: 'not a registry dependency',
      attempts: [],
    }),
  })).ctx)
  const list = await port.listVersions('pkg')
  assert.deepEqual(list, {
    status: 'refused',
    problem: 'not-updatable',
    reason: 'not a registry dependency',
    attempts: [],
  })
})

test('updateBundle forwards the exact target, registry and request id and maps both outcomes', async () => {
  const calls: unknown[] = []
  const port = new DirectPluginManagerPort(host(fakeService({
    updateBundle: async (name, version, options) => {
      calls.push({ name, version, options })
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: change({
          stage: 'install',
          application: 'failed',
          version: '1.1.0',
          error: { code: 'operation-error', diagnostic: 'target failed' },
        }),
        restore: change({
          stage: 'install',
          application: 'applied',
          version: '1.0.0',
        }),
      }
    },
  })).ctx)

  const result = await port.updateBundle('pkg', '1.1.0', 'https://registry.example/', 'req-update')
  assert.deepEqual(calls, [{
    name: 'pkg',
    version: '1.1.0',
    options: { registry: 'https://registry.example/', requestId: 'req-update' },
  }])
  assert.equal(result.from, '1.0.0')
  assert.equal(result.to, '1.1.0')
  assert.equal(result.step, 'install')
  assert.equal(result.result.application, 'failed')
  assert.equal(result.result.error?.diagnostic, 'target failed')
  assert.equal(result.restore?.application, 'applied', 'the restore outcome is a SEPARATE field')
  assert.equal(result.restore?.version, '1.0.0')
  assert.ok(Object.isFrozen(result))
  assert.ok(Object.isFrozen(result.result))
  assert.ok(Object.isFrozen(result.restore))
})

test('subscribeUpdate delivers the detached official update step and unsubscribes', () => {
  const { ctx, listeners } = host(fakeService())
  const port = new DirectPluginManagerPort(ctx)
  const received: unknown[] = []
  const off = port.subscribeUpdate(progress => received.push(progress))
  assert.equal([...listeners.get('plugin-manager/update-state')!].length, 1)

  const update = [...listeners.get('plugin-manager/update-state')!][0]!
  update({ requestId: 'req-update', step: 'restoring' })
  assert.deepEqual(received, [{ requestId: 'req-update', step: 'restoring' }])

  off()
  assert.equal([...listeners.get('plugin-manager/update-state')!].length, 0,
    'the disposer releases exactly the update-state listener')
})
