/**
 * R8-E PR-3 Client-local mount-owner contract tests.
 *
 * These cases run a REAL Cordis `Context` with the REAL official
 * `@deepseek-ai/cordis-plugin-loader` (`Loader.create/resolve/remove/update`)
 * and the REAL `piTuiExtensions` service. The fixture `./tui` modules are
 * ordinary Cordis plugins installed in a test-owned `node_modules` tree, so:
 *
 * - two packages produce two independent Entry/Fiber instances and their
 *   Footer/Command contributions are visible on the SAME service ledger;
 * - disable removes exactly one package's contributions and re-enable creates
 *   a genuinely NEW Fiber;
 * - a changed `./tui` file cannot be hot-imported in the same PID and becomes
 *   `reload-required` while the old Entry stays live;
 * - an import/apply failure leaves no entry and never blocks the sibling;
 * - disposal awaits every fiber and is idempotent.
 *
 * @module @xmoon76/dsh-pi-tui/client-extension-mount-owner.test
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'vitest'
import { pathToFileURL } from 'node:url'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { ExtensionConfigsConfig, ExtensionConfigRead } from '../../src/runtime/config-port.ts'
import type { PluginManagerSnapshot } from '../../src/runtime/plugin-manager-port.ts'
import { CLIENT_MANIFEST_VERSION, EXTENSION_CONFIG_MODULE, extensionConfigRowId } from '../../src/app/plugin-manager/client-extension-discovery.ts'
import { createClientExtensionMountOwner, type ClientExtensionMountOwner } from '../../src/app/client-extensions/mount-owner.ts'
import { PI_TUI_EXTENSIONS_SERVICE, type PiTuiExtensionService } from '../../src/extensions.ts'
import { apply as applyExtensionHost } from '../../src/extensions.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { disposeContext } from '../support/runner-harness.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const FIXTURE_ROOT = '@r8-pr3-fixture'
const SENTINEL_ENV = 'R8_PR3_MOUNT_SENTINEL'

interface FixturePackage {
  readonly name: string
  readonly dir: string
}

interface TestConfig extends ExtensionConfigsConfig {
  readonly values: Map<string, { revision: number; effective: unknown; generation: object }>
  refreshCount: number
}

function createTestConfig(): TestConfig {
  const values = new Map<string, { revision: number; effective: unknown; generation: object }>()
  return {
    values,
    refreshCount: 0,
    read(packageName: string): ExtensionConfigRead {
      const value = values.get(packageName)
      if (value === undefined) {
        return { kind: 'unavailable', reason: `the "${extensionConfigRowId(packageName)}" extension Config row is not mounted` }
      }
      return {
        kind: 'ready',
        packageName,
        generation: value.generation,
        revision: value.revision,
        effective: value.effective,
        inherited: value.effective,
        user: value.effective,
        userDataPresent: false,
      }
    },
    async refresh(): Promise<void> {
      this.refreshCount += 1
    },
    async mutate(): Promise<never> {
      throw new Error('unexpected Config mutation in a mount-owner test')
    },
  }
}

function writePackage(root: string, name: string, tuiSource: string): FixturePackage {
  const short = name.slice(name.lastIndexOf('/') + 1)
  const dir = join(root, 'node_modules', FIXTURE_ROOT, short)
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name,
    version: '1.0.0',
    type: 'module',
    exports: { './tui': './dist/tui.mjs' },
    dshPiTui: { manifestVersion: CLIENT_MANIFEST_VERSION, entrypoints: { './tui': 'tui-local' } },
  }, undefined, 2)}\n`)
  writeFileSync(join(dir, 'dist', 'tui.mjs'), tuiSource)
  return { name, dir }
}

/** A fixture `./tui` that proves real contribution registration/lifecycle. */
function contributingTui(label: string): string {
  return `import { appendFileSync } from 'node:fs'

const sentinel = process.env.${SENTINEL_ENV}

function record(event, extra = {}) {
  if (sentinel === undefined || sentinel === '') return
  appendFileSync(sentinel, JSON.stringify({ event, package: '${label}', pid: process.pid, ...extra }) + '\\n')
}

record('import')

export const name = '${label}-tui'
export const inject = ['piTuiExtensions']

export function apply(ctx, config) {
  record('apply', { config: JSON.stringify(config ?? null) })
  ctx.effect(() => () => record('dispose'))
  const service = ctx.piTuiExtensions
  service.register('chrome.footer.status', {
    id: '${label}-footer',
    order: 0,
    description: '${label} footer',
  }, { spans: [{ text: '${label.toUpperCase()}-LIVE', tone: 'success' }] })
  service.registerCommand({
    id: '${label}-command',
    name: 'r8-${label}',
    description: '${label} command',
    sessionless: true,
    handler: () => {
      record('command-call')
      return { kind: 'success', text: '${label}' }
    },
  })
}
`
}

function fixtureLookup(packages: readonly FixturePackage[], calls: Array<{ specifier: string; parentURL: string }> = []) {
  return {
    packageOf(specifier: string, parentURL: string) {
      calls.push({ specifier, parentURL })
      const found = packages.find(candidate => candidate.name === specifier)
      if (found === undefined) return undefined
      return {
        name: found.name,
        dir: found.dir,
        manifest: JSON.parse(readFileSync(join(found.dir, 'package.json'), 'utf8')) as Record<string, unknown>,
      }
    },
  }
}

function snapshotOf(packages: readonly FixturePackage[], disabled: ReadonlySet<string> = new Set(), versions: ReadonlyMap<string, string> = new Map()): PluginManagerSnapshot {
  return {
    bundles: packages.map(pkg => ({
      name: pkg.name,
      ...(versions.get(pkg.name) === undefined ? {} : { version: versions.get(pkg.name) }),
      official: false,
      availability: 'profile',
      enabled: !disabled.has(pkg.name),
      installed: true,
      optional: false,
      removable: true,
      rows: [],
      overrides: [],
    })),
    plugins: packages.map((pkg, index) => ({
      entryId: `host-entry-${String(index)}`,
      moduleName: EXTENSION_CONFIG_MODULE,
      enabled: true,
      fiberPhase: 'active',
      patchId: extensionConfigRowId(pkg.name),
    })),
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: [],
    exemptionWarnings: [],
  }
}

interface MountHarness {
  readonly context: Context
  readonly loader: Loader
  readonly owner: ClientExtensionMountOwner
  readonly config: TestConfig
  readonly sentinel: string
  readonly service: PiTuiExtensionService
  serviceLedgerIds(slot: string): readonly string[]
  commandHandler(name: string): ((invocation: { commandId: string; rawInput: string; signal: AbortSignal }) => unknown) | undefined
}

async function mountHarness(
  life: TestLifecycle,
  packages: readonly FixturePackage[],
  options: {
    readonly configs?: ReadonlyMap<string, unknown>
    readonly baseUrl?: string
    readonly root?: string
    readonly notifyReloadRequired?: (packageName: string, reason: string) => void
    readonly disposalTimeoutMs?: number
    readonly activationTimeoutMs?: number
    readonly diag?: import('../../src/runtime/process/diagnostics.ts').Diag
  } = {},
): Promise<MountHarness> {
  const root = options.root ?? life.tempDir('dsh-r8-pr3-mount-')
  const sentinel = join(root, 'sentinel.jsonl')
  const previousSentinel = process.env[SENTINEL_ENV]
  process.env[SENTINEL_ENV] = sentinel
  const baseUrl = options.baseUrl ?? pathToFileURL(join(root, 'package.json')).href
  const context = new Context()
  life.defer(async () => {
    await disposeContext(context)
    if (previousSentinel === undefined) delete process.env[SENTINEL_ENV]
    else process.env[SENTINEL_ENV] = previousSentinel
  })
  await context.plugin(Loader, { baseUrl })
  const loader = context.get('loader') as Loader
  const startupFiber = context.plugin(clientCtx => {
    clientCtx.provide(TUI_STARTUP_SERVICE, {})
  })
  await startupFiber
  const hostFiber = context.plugin(applyExtensionHost)
  await hostFiber
  const service = context.get(PI_TUI_EXTENSIONS_SERVICE) as PiTuiExtensionService
  assert.ok(service !== undefined)
  const config = createTestConfig()
  for (const pkg of packages) {
    config.values.set(pkg.name, {
      revision: 1,
      effective: options.configs?.get(pkg.name) ?? { label: pkg.name },
      generation: { package: pkg.name },
    })
  }
  const owner = createClientExtensionMountOwner({
    context,
    loader,
    pluginPackages: fixtureLookup(packages),
    config,
    parentURL: baseUrl,
    ...(options.notifyReloadRequired === undefined ? {} : { notifyReloadRequired: options.notifyReloadRequired }),
    ...(options.disposalTimeoutMs === undefined ? {} : { disposalTimeoutMs: options.disposalTimeoutMs }),
    ...(options.activationTimeoutMs === undefined ? {} : { activationTimeoutMs: options.activationTimeoutMs }),
    ...(options.diag === undefined ? {} : { diag: options.diag }),
  })
  life.defer(() => owner.dispose())
  return {
    context,
    loader,
    owner,
    config,
    sentinel,
    service,
    serviceLedgerIds(slot: string): readonly string[] {
      return (service as unknown as { _ledger(): { snapshot(name: string): { records: Array<{ id: string }> } } })
        ._ledger().snapshot(slot).records.map(record => record.id)
    },
    commandHandler(name: string) {
      return (service as unknown as { commands: { handlerFor(name: string): unknown } }).commands.handlerFor(name) as never
    },
  }
}

function sentinelEvents(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

function fiberOf(loader: Loader, entryId: string): Fiber {
  const fiber = loader.resolve(entryId).fiber
  assert.ok(fiber !== undefined, `entry ${entryId} has no live fiber`)
  return fiber
}

/** A package pair created under a fresh temp root. */
async function packagePair(life: TestLifecycle): Promise<{
  life: TestLifecycle
  root: string
  a: FixturePackage
  b: FixturePackage
}> {
  const root = life.tempDir('dsh-r8-pr3-fixture-')
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"r8-pr3-fixture-root","private":true}\n')
  const a = writePackage(root, `${FIXTURE_ROOT}/a`, contributingTui('a'))
  const b = writePackage(root, `${FIXTURE_ROOT}/b`, contributingTui('b'))
  return { life, root, a, b }
}

test('observation source publishes a REAL pending -> active revision and stops after unsubscribe (PR-4)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-r8-pr4-observation-')
  const pkg = writePackage(root, `${FIXTURE_ROOT}/slow`, `export const name = 'slow-tui'
export function apply() {}
`)
  const h = await mountHarness(life, [pkg], { root })
  const phases: string[] = []
  const revisions: number[] = []
  const unsubscribe = h.owner.subscribe(() => {
    revisions.push(h.owner.revision())
    phases.push(h.owner.observation().find(observation => observation.packageName === pkg.name)?.phase ?? 'gone')
  })
  const initialRevision = h.owner.revision()
  const reconcile = h.owner.reconcile(snapshotOf([pkg]))
  // The pending transient exists while the real Loader Fiber is settling.
  await reconcile
  assert.deepEqual(phases, ['pending', 'active'])
  assert.deepEqual(revisions, [initialRevision + 1, initialRevision + 2])
  assert.ok(h.owner.revision() > initialRevision)
  const afterActive = h.owner.revision()
  const callbacks = phases.length
  unsubscribe()
  await h.owner.reconcile(snapshotOf([pkg], new Set([pkg.name])))
  assert.equal(phases.length, callbacks, 'an unsubscribed listener receives no further notifications')
  assert.ok(h.owner.revision() > afterActive, 'the owner still publishes its own revision after unsubscribe')
  assert.equal(h.owner.observation().find(observation => observation.packageName === pkg.name), undefined)
})

test('disabling one package removes exactly its contributions and re-enabling creates a new Fiber', async (t) => {
  const { life, root, a, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const observation = harness.owner.observation()
  const activeA = observation.find(entry => entry.packageName === a.name)
  const activeB = observation.find(entry => entry.packageName === b.name)
  assert.equal(activeA?.phase, 'active')
  assert.equal(activeB?.phase, 'active')
  assert.notEqual(activeA?.entryId, activeB?.entryId)
  assert.notEqual(fiberOf(harness.loader, activeA!.entryId!).uid, fiberOf(harness.loader, activeB!.entryId!).uid)

  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('a-footer'))
  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('b-footer'))
  assert.equal(harness.commandHandler('r8-a')?.({ commandId: 'a', rawInput: '', signal: new AbortController().signal }) !== undefined, true)
  const events = sentinelEvents(harness.sentinel)
  assert.deepEqual(events.filter(event => event.event === 'apply').map(event => event.package).sort(), ['a', 'b'])
  const appliedConfigs = events.filter(event => event.event === 'apply')
  assert.equal(appliedConfigs.find(event => event.package === 'a')?.config, JSON.stringify({ label: a.name }),
    'package A applies its OWN effective Config value verbatim')
  assert.equal(appliedConfigs.find(event => event.package === 'b')?.config, JSON.stringify({ label: b.name }),
    'package B applies its OWN effective Config value verbatim')
  assert.equal(harness.config.refreshCount, 1)
  const firstA = harness.owner.observation().find(entry => entry.packageName === a.name)!.entryId!
  const firstUid = fiberOf(harness.loader, firstA).uid

  await harness.owner.reconcile(snapshotOf([a, b], new Set([a.name])))
  assert.deepEqual(harness.owner.observation().find(entry => entry.packageName === a.name), undefined)
  assert.ok(!harness.serviceLedgerIds('chrome.footer.status').includes('a-footer'))
  assert.equal(harness.commandHandler('r8-a'), undefined)
  assert.ok(harness.commandHandler('r8-b'))
  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('b-footer'))
  assert.equal(Object.hasOwn(harness.loader.store, firstA), false)
  assert.equal(sentinelEvents(harness.sentinel).filter(event => event.event === 'dispose' && event.package === 'a').length, 1)

  await harness.owner.reconcile(snapshotOf([a, b]))
  const secondA = harness.owner.observation().find(entry => entry.packageName === a.name)!.entryId!
  assert.equal(secondA, firstA)
  const secondUid = fiberOf(harness.loader, secondA).uid
  assert.notEqual(secondUid, firstUid)
  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('a-footer'))
  assert.equal(harness.serviceLedgerIds('chrome.footer.status').length, 2)
  assert.ok(harness.commandHandler('r8-a'))
})

test('an unchanged package keeps its Fiber and applies a changed Config through Loader.update', async (t) => {
  const { life, root, a, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a, b], {
    root,
    baseUrl: pathToFileURL(join(root, 'package.json')).href,
    configs: new Map([[a.name, { label: 'alpha' }], [b.name, { label: 'bravo' }]]),
  })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const entryId = harness.owner.observation().find(entry => entry.packageName === a.name)!.entryId!
  const before = fiberOf(harness.loader, entryId)

  harness.config.values.set(a.name, { revision: 2, effective: { label: 'alpha-2', limit: 0 }, generation: { package: a.name } })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const after = fiberOf(harness.loader, entryId)
  assert.equal(after.uid, before.uid, 'a Config-only update keeps the same Fiber')
  assert.deepEqual(after.effectiveConfig, { label: 'alpha-2', limit: 0 })
  const observed = harness.owner.observation().find(entry => entry.packageName === a.name)
  assert.equal(observed?.phase, 'active')
  assert.equal(observed?.configRevision, 2)
})

test('a Config revision changed during activation is recorded truthfully and applied by the next reconcile', async (t) => {
  const { life, root, a } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a], {
    root,
    baseUrl: pathToFileURL(join(root, 'package.json')).href,
    configs: new Map([[a.name, { label: 'v1' }]]),
  })
  const originalRead = harness.config.read
  let reads = 0
  harness.config.read = (packageName) => {
    reads += 1
    if (reads === 2) {
      const current = harness.config.values.get(a.name)!
      harness.config.values.set(a.name, {
        revision: 2,
        effective: { label: 'v2' },
        generation: current.generation,
      })
    }
    return originalRead.call(harness.config, packageName)
  }

  await harness.owner.reconcile(snapshotOf([a]))
  const observed = harness.owner.observation().find(entry => entry.packageName === a.name)
  assert.equal(observed?.phase, 'active')
  assert.equal(observed?.configRevision, 1, 'ACTIVE must report the revision actually passed to the Fiber')
  const entryId = observed!.entryId!
  assert.deepEqual(fiberOf(harness.loader, entryId).effectiveConfig, { label: 'v1' })

  await harness.owner.reconcile(snapshotOf([a]))
  assert.deepEqual(fiberOf(harness.loader, entryId).effectiveConfig, { label: 'v2' },
    'the next reconcile must detect the concurrent Config write and apply it')
  assert.equal(harness.owner.observation().find(entry => entry.packageName === a.name)?.configRevision, 2)
})

test('changed ./tui bytes become reload-required without hot-importing the new file', async (t) => {
  const { life, root, a, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const notices: Array<{ packageName: string; reason: string }> = []
  const harness = await mountHarness(life, [a, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href, notifyReloadRequired: (packageName, reason) => notices.push({ packageName, reason }) })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const entryId = harness.owner.observation().find(entry => entry.packageName === a.name)!.entryId!
  const before = fiberOf(harness.loader, entryId)
  const importsBefore = sentinelEvents(harness.sentinel).filter(event => event.event === 'import' && event.package === 'a').length

  writeFileSync(join(a.dir, 'dist', 'tui.mjs'), `${contributingTui('a')}\n// changed bytes\n`)
  await harness.owner.reconcile(snapshotOf([a, b]))

  const observed = harness.owner.observation().find(entry => entry.packageName === a.name)
  assert.equal(observed?.phase, 'reload-required')
  assert.equal(observed?.entryId, entryId)
  assert.equal(notices.length, 1)
  assert.equal(notices[0]?.packageName, a.name)
  assert.match(notices[0]?.reason ?? '', /differ|restart/u)
  assert.equal(fiberOf(harness.loader, entryId).uid, before.uid, 'the old Bytes stay ACTIVE')
  assert.equal(
    sentinelEvents(harness.sentinel).filter(event => event.event === 'import' && event.package === 'a').length,
    importsBefore,
    'the new file is never imported in the same PID',
  )
  // A config change must not be applied to the old bytes while reload is pending.
  harness.config.values.set(a.name, { revision: 3, effective: { label: 'new' }, generation: { package: a.name } })
  await harness.owner.reconcile(snapshotOf([a, b]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === a.name)?.phase, 'reload-required')
  assert.deepEqual(fiberOf(harness.loader, entryId).effectiveConfig, { label: a.name })
  assert.equal(notices.length, 1)
})

test('an import failure leaves no entry and never blocks the sibling package', async (t) => {
  const { life, root, a, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const bad = writePackage(root, `${FIXTURE_ROOT}/bad-import`, 'throw new Error("r8-pr3 import boom")\n')
  const harness = await mountHarness(life, [bad, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([bad, b]))

  const failed = harness.owner.observation().find(entry => entry.packageName === bad.name)
  assert.equal(failed?.phase, 'error')
  assert.equal(Object.hasOwn(harness.loader.store, `pi-tui-client-${extensionConfigRowId(bad.name).slice('pi-tui-extcfg-'.length)}`), false)
  assert.equal(harness.owner.observation().find(entry => entry.packageName === b.name)?.phase, 'active')
  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('b-footer'))
  assert.ok(!harness.serviceLedgerIds('chrome.footer.status').includes('a-footer'))
})

test('an apply failure is an error, cleans its entry and preserves the sibling', async (t) => {
  const { life, root, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const badApply = writePackage(root, `${FIXTURE_ROOT}/bad-apply`, `export const name = 'bad-apply'
export const inject = ['piTuiExtensions']
export function apply() { throw new Error('r8-pr3 apply boom') }
`)
  const harness = await mountHarness(life, [badApply, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([badApply, b]))
  const failed = harness.owner.observation().find(entry => entry.packageName === badApply.name)
  assert.equal(failed?.phase, 'error')
  assert.equal(Object.hasOwn(harness.loader.store, `pi-tui-client-${extensionConfigRowId(badApply.name).slice('pi-tui-extcfg-'.length)}`), false)
  assert.equal(harness.owner.observation().find(entry => entry.packageName === b.name)?.phase, 'active')
})

test('dispose unloads every owned entry in reverse order and is idempotent', async (t) => {
  const { life, root, a, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const entries = harness.owner.observation().flatMap(entry => entry.entryId === undefined ? [] : [entry.entryId])
  assert.equal(entries.length, 2)
  await harness.owner.dispose()
  for (const id of entries) assert.equal(Object.hasOwn(harness.loader.store, id), false)
  assert.deepEqual(harness.owner.observation(), [])
  await harness.owner.dispose()
  await assert.rejects(harness.owner.reconcile(snapshotOf([a, b])), /disposed/)
})

test('a cleanup failure in one package does not strand the other package', async (t) => {
  const { life, root, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const badDispose = writePackage(root, `${FIXTURE_ROOT}/bad-dispose`, `export const name = 'bad-dispose'
export const inject = ['piTuiExtensions']
export function apply(ctx) {
  ctx.effect(() => () => { throw new Error('r8-pr3 dispose boom') })
  ctx.piTuiExtensions.register('chrome.footer.status', { id: 'bad-dispose-footer', order: 0 }, { spans: [{ text: 'BAD' }] })
}
`)
  const harness = await mountHarness(life, [badDispose, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([badDispose, b]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === b.name)?.phase, 'active')
  // Cordis isolates a throwing effect disposer (it logs and continues), so
  // the owner still removes every entry; the sibling must never be stranded.
  await harness.owner.dispose()
  for (const packageName of [badDispose.name, b.name]) {
    const entryId = `pi-tui-client-${extensionConfigRowId(packageName).slice('pi-tui-extcfg-'.length)}`
    assert.equal(Object.hasOwn(harness.loader.store, entryId), false)
  }
})

test('a dispose during an in-flight Config refresh publishes no entry and leaves no orphan', async (t) => {
  const { life, root, a } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  const entered = Promise.withResolvers<void>()
  const refresh = Promise.withResolvers<void>()
  life.defer(refresh.resolve)
  harness.config.refresh = () => { entered.resolve(); return refresh.promise }
  const pending = harness.owner.reconcile(snapshotOf([a]))
  await entered.promise
  const disposal = harness.owner.dispose()
  refresh.resolve()
  await pending.catch(() => undefined)
  await disposal
  assert.deepEqual(harness.owner.observation(), [])
  assert.equal(Object.hasOwn(harness.loader.store, `pi-tui-client-${extensionConfigRowId(a.name).slice('pi-tui-extcfg-'.length)}`), false)
})

test('a package whose resolved ./tui file cannot be read becomes reload-required instead of a false ACTIVE claim', async (t) => {
  const { life, root } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const conditional = writePackage(root, `${FIXTURE_ROOT}/conditional`, contributingTui('a'))
  const harness = await mountHarness(life, [conditional], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([conditional]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === conditional.name)?.phase, 'active')
  rmSync(join(conditional.dir, 'dist', 'tui.mjs'))
  await harness.owner.reconcile(snapshotOf([conditional]))
  const observed = harness.owner.observation().find(entry => entry.packageName === conditional.name)
  assert.equal(observed?.phase, 'reload-required')
  assert.match(observed?.reason ?? '', /cannot be verified/u)
})

test('a non-candidate observation disappears when its bundle is no longer selected', async (t) => {
  const { life, root } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const plain = writePackage(root, `${FIXTURE_ROOT}/plain-observation`, `export const name = 'plain-observation'\nexport function apply() {}\n`)
  const manifestPath = join(plain.dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  Reflect.deleteProperty(manifest, 'dshPiTui')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
  const harness = await mountHarness(life, [plain], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([plain]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === plain.name)?.phase, 'not-opted-in')
  await harness.owner.reconcile(snapshotOf([plain], new Set([plain.name])))
  assert.deepEqual(harness.owner.observation(), [])
})

test('a dual import/require export hashes the ESM bytes, not the require fallback', async (t) => {
  const { life, root } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const dual = writePackage(root, `${FIXTURE_ROOT}/dual-export`, contributingTui('a'))
  const manifestPath = join(dual.dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.exports = { './tui': { import: './dist/tui.mjs', require: './dist/tui.cjs' } }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
  writeFileSync(join(dual.dir, 'dist', 'tui.cjs'), `module.exports = { name: 'dual-export-cjs', apply() {} }\n`)
  const harness = await mountHarness(life, [dual], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([dual]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === dual.name)?.phase, 'active')
  writeFileSync(join(dual.dir, 'dist', 'tui.mjs'), `${contributingTui('a')}\n// esm v2\n`)
  await harness.owner.reconcile(snapshotOf([dual]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === dual.name)?.phase, 'reload-required')
})

test('a same-PID replacement owner never mistakes cached v1 for newly written v2 bytes', async (t) => {
  const { life, root, a } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([a]))
  const firstEntry = harness.owner.observation().find(entry => entry.packageName === a.name)?.entryId
  assert.ok(firstEntry !== undefined)
  await harness.owner.dispose()
  writeFileSync(join(a.dir, 'dist', 'tui.mjs'), `${contributingTui('a')}\n// v2 while the process keeps the v1 ESM module cached\n`)
  const second = createClientExtensionMountOwner({
    context: harness.context,
    loader: harness.loader,
    pluginPackages: fixtureLookup([a]),
    config: harness.config,
    parentURL: pathToFileURL(join(root, 'package.json')).href,
  })
  life.defer(() => second.dispose())
  await second.reconcile(snapshotOf([a]))
  const observed = second.observation().find(entry => entry.packageName === a.name)
  assert.equal(observed?.phase, 'reload-required')
  assert.equal(Object.hasOwn(harness.loader.store, firstEntry), false)
})

test('a previously active package loses its Fiber when its Config becomes unavailable', async (t) => {
  const { life, root, a, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const harness = await mountHarness(life, [a, b], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const aEntry = harness.owner.observation().find(entry => entry.packageName === a.name)?.entryId
  assert.ok(aEntry !== undefined)
  const aFiberUid = fiberOf(harness.loader, aEntry).uid
  harness.config.values.delete(a.name)
  await harness.owner.reconcile(snapshotOf([a, b]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === a.name)?.phase, 'unavailable')
  assert.equal(Object.hasOwn(harness.loader.store, aEntry), false)
  assert.ok(!harness.serviceLedgerIds('chrome.footer.status').includes('a-footer'))
  assert.equal(harness.commandHandler('r8-a'), undefined)
  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('b-footer'))
  harness.config.values.set(a.name, { revision: 2, effective: { label: 'back' }, generation: { package: a.name } })
  await harness.owner.reconcile(snapshotOf([a, b]))
  const reEntry = harness.owner.observation().find(entry => entry.packageName === a.name)?.entryId
  assert.ok(reEntry !== undefined)
  assert.notEqual(fiberOf(harness.loader, reEntry).uid, aFiberUid)
  assert.ok(harness.serviceLedgerIds('chrome.footer.status').includes('a-footer'))
})

function failingThenContributingTui(label: string): string {
  return `import { appendFileSync, readFileSync } from 'node:fs'

const sentinel = process.env.${SENTINEL_ENV}
const faultFile = process.env.R8_EXTENSION_CLIENT_FAULT_FILE

function record(event, extra = {}) {
  if (sentinel === undefined || sentinel === '') return
  appendFileSync(sentinel, JSON.stringify({ event, package: '${label}', pid: process.pid, ...extra }) + '\\n')
}

record('import')
export const name = '${label}-tui'
export const inject = ['piTuiExtensions']
export function apply(ctx) {
  if (faultFile !== undefined && readFileSync(faultFile, 'utf8') === 'fail') throw new Error('v1 apply fault')
  record('apply')
  ctx.piTuiExtensions.register('chrome.footer.status', {
    id: '${label}-footer',
    order: 0,
    description: '${label} footer',
  }, { spans: [{ text: '${label.toUpperCase()}-LIVE', tone: 'success' }] })
}
`
}

const HANG_DISPOSE_GATE = '__R8_PR3_HANG_DISPOSE_GATE__'

/** A fixture whose Cordis cleanup hook waits for the test-owned gate. */
function hangingDisposeTui(label: string): string {
  return `export const name = '${label}-tui'
export const inject = ['piTuiExtensions']
export function apply(ctx) {
  ctx.effect(() => () => globalThis['${HANG_DISPOSE_GATE}'].promise)
  ctx.piTuiExtensions.register('chrome.footer.status', { id: '${label}-footer', order: 0 }, { spans: [{ text: '${label.toUpperCase()}-LIVE' }] })
}
`
}

/** A fixture whose apply throws after registering the hanging cleanup hook. */
function hangingFailureTui(label: string): string {
  return `export const name = '${label}-tui'
export const inject = ['piTuiExtensions']
export function apply(ctx) {
  ctx.effect(() => () => globalThis['${HANG_DISPOSE_GATE}'].promise)
  throw new Error('activation boom before the hanging cleanup')
}
`
}

function installHangGate(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  const gate = Promise.withResolvers<void>()
  ;(globalThis as Record<string, unknown>)[HANG_DISPOSE_GATE] = gate
  return gate
}

function releaseHangGate(life: TestLifecycle, gate: { readonly resolve: () => void }): void {
  life.defer(() => {
    gate.resolve()
    delete (globalThis as Record<string, unknown>)[HANG_DISPOSE_GATE]
  })
}

test('a hanging dispose hook is bounded during reconcile and cannot freeze the serialized chain', async (t) => {
  const { life, root, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const hanging = writePackage(root, `${FIXTURE_ROOT}/hang-dispose`, hangingDisposeTui('hang'))
  const gate = installHangGate()
  const warnings: string[] = []
  const harness = await mountHarness(life, [hanging, b], {
    root,
    baseUrl: pathToFileURL(join(root, 'package.json')).href,
    disposalTimeoutMs: 25,
    diag: { warn: (message: string) => { warnings.push(message) } } as never,
  })
  releaseHangGate(life, gate)
  await harness.owner.reconcile(snapshotOf([hanging, b]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === hanging.name)?.phase, 'active')

  await harness.owner.reconcile(snapshotOf([hanging, b], new Set([hanging.name])))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === hanging.name), undefined)
  assert.equal(harness.owner.observation().find(entry => entry.packageName === b.name)?.phase, 'active')
  assert.ok(warnings.some(message => /cleanup|dispose/i.test(message)), `a timeout must be warned: ${JSON.stringify(warnings)}`)
})

test('owner.dispose bounds a hanging dispose hook and still unloads siblings', async (t) => {
  const { life, root, b } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const hanging = writePackage(root, `${FIXTURE_ROOT}/hang-owner-dispose`, hangingDisposeTui('hangowner'))
  const gate = installHangGate()
  const warnings: string[] = []
  const harness = await mountHarness(life, [hanging, b], {
    root,
    baseUrl: pathToFileURL(join(root, 'package.json')).href,
    disposalTimeoutMs: 25,
    diag: { warn: (message: string) => { warnings.push(message) } } as never,
  })
  releaseHangGate(life, gate)
  await harness.owner.reconcile(snapshotOf([hanging, b]))
  const ids = harness.owner.observation().flatMap(entry => entry.entryId === undefined ? [] : [entry.entryId])
  assert.equal(ids.length, 2)

  await harness.owner.dispose()
  assert.deepEqual(harness.owner.observation(), [])
  for (const id of ids) assert.equal(Object.hasOwn(harness.loader.store, id), false)
  assert.ok(warnings.some(message => /cleanup|dispose/i.test(message)), `a timeout must be warned: ${JSON.stringify(warnings)}`)
})

test('a failed activation with a hanging cleanup hook is bounded and cleans its entry', async (t) => {
  const { life, root } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const hanging = writePackage(root, `${FIXTURE_ROOT}/hang-apply`, hangingFailureTui('hangapply'))
  const gate = installHangGate()
  const warnings: string[] = []
  const harness = await mountHarness(life, [hanging], {
    root,
    baseUrl: pathToFileURL(join(root, 'package.json')).href,
    disposalTimeoutMs: 25,
    activationTimeoutMs: 25,
    diag: { warn: (message: string) => { warnings.push(message) } } as never,
  })
  releaseHangGate(life, gate)

  await harness.owner.reconcile(snapshotOf([hanging]))
  const observed = harness.owner.observation().find(entry => entry.packageName === hanging.name)
  assert.equal(observed?.phase, 'error')
  assert.ok(observed?.entryId !== undefined)
  assert.equal(Object.hasOwn(harness.loader.store, observed.entryId), false)
  assert.ok(warnings.some(message => /activation failed/i.test(message)), `the bounded failure must be warned: ${JSON.stringify(warnings)}`)
})

test('a stable thin ./tui entry with a changed implementation and package version becomes reload-required', async (t) => {
  const { life, root } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const stable = writePackage(root, `${FIXTURE_ROOT}/stable-entry`, `export { name, inject, apply } from './implementation.mjs'\n`)
  writeFileSync(join(stable.dir, 'dist', 'implementation.mjs'), contributingTui('a'))
  const harness = await mountHarness(life, [stable], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
  await harness.owner.reconcile(snapshotOf([stable]))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === stable.name)?.phase, 'active')
  writeFileSync(join(stable.dir, 'dist', 'implementation.mjs'), `${contributingTui('a')}\n// implementation v2\n`)
  await harness.owner.reconcile(snapshotOf([stable], new Set(), new Map([[stable.name, '1.0.1']])))
  assert.equal(harness.owner.observation().find(entry => entry.packageName === stable.name)?.phase, 'reload-required')
})

test('a failed first apply leaves a conservative import-attempt identity for a changed entry retry', async (t) => {
  const { life, root } = await packagePair(testLifecycle({ after: t.onTestFinished }))
  const failed = writePackage(root, `${FIXTURE_ROOT}/failed-apply`, failingThenContributingTui('a'))
  const faultFile = join(root, 'fault.txt')
  writeFileSync(faultFile, 'fail')
  process.env.R8_EXTENSION_CLIENT_FAULT_FILE = faultFile
  try {
    const harness = await mountHarness(life, [failed], { root, baseUrl: pathToFileURL(join(root, 'package.json')).href })
    await harness.owner.reconcile(snapshotOf([failed]))
    const firstObservation = harness.owner.observation().find(entry => entry.packageName === failed.name)
    assert.equal(firstObservation?.phase, 'error', JSON.stringify(firstObservation))
    writeFileSync(faultFile, 'ok')
    writeFileSync(join(failed.dir, 'dist', 'tui.mjs'), `${failingThenContributingTui('a')}\n// entry v2\n`)
    await harness.owner.reconcile(snapshotOf([failed]))
    assert.equal(harness.owner.observation().find(entry => entry.packageName === failed.name)?.phase, 'reload-required')
  } finally {
    delete process.env.R8_EXTENSION_CLIENT_FAULT_FILE
  }
})
