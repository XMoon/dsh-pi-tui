/**
 * M3-6 PR1 — Remote Client UI runtime supporting/component test (plan §14.1).
 *
 * Supporting evidence; NO L1–L6 label: this suite proves the Client UI
 * subtree's own composition invariants on a real Cordis `Context` with the
 * REAL `createRemoteClientUiRuntime()` —
 *
 * ```text
 * A. exact service ownership (runtime.extensionService === ctx.get(...))
 * B. startup facts are detached, callback-free, and frozen at construction
 * C. first-party builtins register on the Client service
 * D. subtree dispose is exact (services gone; idempotent)
 * E. subtree disposal does not dispose the Client root Context
 * ```
 *
 * PRODUCTION PREREQUISITES REPRODUCED
 * - a real Cordis `Context` and the real plugin modules
 *   (`src/extensions.ts`, `src/builtins.ts`) mounted as real Cordis plugin
 *   fibers (inject/caller-fiber lifecycle stays real).
 *
 * TEST STAND-INS / SUBSTITUTIONS
 * - none: the Client UI subtree is TUI-local and needs no Host service.
 *
 * DELIBERATELY ABSENT
 * - the official Client transport/data core (this is the subtree-only
 *   component proof; the aggregate composition is
 *   test/app/remote-application-runtime.vitest.ts and the runner-level locality is
 *   test/extension/runner-remote-command-plane.test.ts).
 *
 * @module @xmoon76/dsh-pi-tui/remote-client-ui-runtime.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, symbols, type Fiber } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { BundleInfo, PluginEntryId, PluginInfo } from '@deepseek-ai/dsh-plugin-manager'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { TUI_STARTUP_SERVICE, type TuiStartupValues } from '../../src/startup.ts'
import { createRemoteClientUiRuntime } from '../../src/app/remote/client-ui-runtime.ts'
import { EXTENSION_CONFIG_MODULE, extensionConfigRowId } from '../../src/app/plugin-manager/client-extension-discovery.ts'
import { RemotePluginManagerPort, type RemotePluginManagerSource } from '../../src/runtime/remote/plugin-manager-remote.ts'
import type { ConfigPort, ExtensionConfigRead, ExtensionConfigsConfig } from '../../src/runtime/config-port.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { bundleVersion } from '../../src/client/launcher/version.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

interface LedgerView {
  snapshot(slot: string): { records: Array<{ id: string; value?: unknown }> }
}

interface LedgeredService {
  _ledger(): LedgerView
}

/** `ctx.get()` returns a fresh Cordis traceable proxy per call around the
 * ONE underlying service instance; `symbols.original` unwraps it. Service
 * identity assertions compare the UNWRAPPED implementations. */
function unwrapService(value: unknown): unknown {
  const original = (value as Record<symbol, unknown>)[symbols.original]
  return original ?? value
}

function serviceLedger(context: Context): LedgerView | undefined {
  const service = context.get(PI_TUI_EXTENSIONS_SERVICE) as { _ledger(): LedgerView } | undefined
  return service?._ledger()
}

test('the runtime resolves its own Client extension service and mounts builtins', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const runtime = await createRemoteClientUiRuntime({
    context,
    startup: {},
  })
  life.defer(() => runtime.dispose())
  assert.equal(unwrapService(runtime.extensionService),
    unwrapService(context.get(PI_TUI_EXTENSIONS_SERVICE)),
    'runtime.extensionService unwraps to the same implementation as the Client Context service')
  // Behavioral identity through the shared ledger: registering through one
  // face is observable through the other.
  const viaGet = context.get(PI_TUI_EXTENSIONS_SERVICE) as LedgeredService
  const ids = viaGet._ledger().snapshot('chrome.header.badge').records.map(record => record.id)
  assert.ok(ids.includes('builtin-version'), 'the Context face observes the same live ledger')
  const ledger = serviceLedger(context)
  assert.ok(ledger !== undefined, 'the extension service (and its ledger) exists')
  const dockIds = ledger.snapshot('input.dock.item').records.map(record => record.id)
  assert.ok(dockIds.includes('builtin-todo-summary'))
})

test('B. the Client tuiStartup facts are detached, frozen and callback-free', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const source: {
    sessionId?: string
    presetId?: string
  } & Record<string, unknown> = { sessionId: 'client-ui-s', presetId: 'minimal' }
  const runtime = await createRemoteClientUiRuntime({ context, startup: source })
  life.defer(() => runtime.dispose())

  const startup = context.get(TUI_STARTUP_SERVICE) as TuiStartupValues | undefined
  assert.ok(startup !== undefined, 'the Client tuiStartup facts are provided')
  assert.equal(startup.sessionId, 'client-ui-s')
  assert.equal(startup.presetId, 'minimal')
  assert.equal('markSurfaceMounted' in startup, false,
    'the Host-only markSurfaceMounted callback must never enter the Client Context')

  // Mutating the caller's source object after construction must not change
  // the provided Client facts (detached copy, not a pass-by-reference).
  source.sessionId = 'mutated-after-construction'
  source.extra = 'mutated-extra-field'
  const after = context.get(TUI_STARTUP_SERVICE) as TuiStartupValues | undefined
  assert.equal(after?.sessionId, 'client-ui-s',
    'the provided Client facts are a detached copy of the caller value')
  assert.equal('extra' in (after ?? {}), false,
    'fields added to the caller object after construction never leak in')
})

/** The exact painted header text of the builtin version badge. */
function headerBadgeText(context: Context): string | undefined {
  const record = serviceLedger(context)?.snapshot('chrome.header.badge').records
    .find(candidate => candidate.id === 'builtin-version')
  return (record?.value as { readonly text?: string } | undefined)?.text
}

test('F. the Client builtins read the injected DSH install anchor and degrade to TUI-only without it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('remote-client-ui-dsh-anchor-')
  mkdirSync(root, { recursive: true })
  const anchor = join(root, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-anchor-b' }))
  const previousMode = process.env.SPLIT_PROCESS_CLIENT_MODE
  const previousAnchor = process.env.SPLIT_PROCESS_DSH_ANCHOR
  life.defer(() => {
    if (previousMode === undefined) delete process.env.SPLIT_PROCESS_CLIENT_MODE
    else process.env.SPLIT_PROCESS_CLIENT_MODE = previousMode
    if (previousAnchor === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousAnchor
  })
  process.env.SPLIT_PROCESS_CLIENT_MODE = 'surface'
  process.env.SPLIT_PROCESS_DSH_ANCHOR = anchor

  const withAnchorContext = new Context()
  life.defer(() => withAnchorContext.fiber.dispose())
  const withAnchor = await createRemoteClientUiRuntime({ context: withAnchorContext, startup: {} })
  life.defer(() => withAnchor.dispose())
  assert.equal(headerBadgeText(withAnchorContext),
    `dsh-0.2.2-anchor-b · tui-v${bundleVersion()}`,
    'the real Client builtins ledger paints the INJECTED DSH runtime version beside the true TUI version')

  delete process.env.SPLIT_PROCESS_DSH_ANCHOR
  const noAnchorContext = new Context()
  life.defer(() => noAnchorContext.fiber.dispose())
  const noAnchor = await createRemoteClientUiRuntime({ context: noAnchorContext, startup: {} })
  life.defer(() => noAnchor.dispose())
  assert.equal(headerBadgeText(noAnchorContext), `tui-v${bundleVersion()}`,
    'without an install anchor the surface Client paints the TUI-only badge and never fabricates a DSH version')
})

test('subtree disposal is idempotent, removes its own services and leaves the Client root live', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const runtime = await createRemoteClientUiRuntime({ context, startup: {} })

  await runtime.dispose()
  assert.equal(context.get(PI_TUI_EXTENSIONS_SERVICE), undefined,
    'the Client extension service is gone after the subtree disposal')
  assert.equal(context.get(TUI_STARTUP_SERVICE), undefined,
    'the Client tuiStartup facts are gone after the subtree disposal')
  // Idempotent: a second dispose must not throw.
  await runtime.dispose()
  // The subtree disposer must NOT have disposed the supplied Context root:
  // a fresh, independent service/fiber still mounts on it afterwards. This
  // locks "subtree dispose != Client root dispose".
  let provided = false
  const fiber = context.plugin(clientCtx => {
    clientCtx.provide('client-ui-runtime-test-probe', { mark: () => { provided = true } })
  })
  await fiber
  const probe = context.get('client-ui-runtime-test-probe') as { mark(): void } | undefined
  assert.ok(probe !== undefined, 'the Client root Context still accepts new services after subtree disposal')
  probe.mark()
  assert.equal(provided, true, 'the probe service is live')
  await fiber.dispose()
})

// ── F. construction-failure unwind (the R1 review F1 regressions) ─────────

/** Wrap `context.plugin` to observe/inject on the subtree mounts (1-based
 * ordinal over ALL plugin calls on this Context). Records each created
 * fiber's disposal in `disposeOrder`; `failDisposeAt` makes one fiber's
 * disposal reject; `throwAt` makes one mount throw SYNCHRONOUSLY inside
 * `context.plugin` (the stage variable never assigns — the phantom-
 * `fiber!.dispose()` shape the review probe reproduced); `rejectAt` gives
 * one plugin a REJECTING async startup (the assigned-before-await shape). */
function instrumentContext(
  context: Context,
  options: {
    readonly throwAt?: number
    readonly rejectAt?: number
    readonly rejectWith?: Error
    readonly disposeOrder?: string[]
    readonly failDisposeAt?: number
  } = {},
): void {
  const original = context.plugin.bind(context)
  let ordinal = 0
  context.plugin = ((pluginArg: unknown, ...rest: unknown[]) => {
    ordinal += 1
    const mine = ordinal
    if (options.throwAt === mine) {
      throw options.rejectWith ?? new Error(`induced fiber-${mine} mount throw`)
    }
    const plugin = options.rejectAt === mine
      ? (async (ctx: Context): Promise<void> => {
          void ctx
          throw options.rejectWith ?? new Error(`induced fiber-${mine} startup rejection`)
        }) as unknown
      : pluginArg
    const fiber = (original as (p: unknown, ...r: unknown[]) => Fiber)(plugin as never, ...rest)
    if (options.disposeOrder !== undefined) {
      const record = options.disposeOrder
      const instrumented = fiber as unknown as { dispose(): Promise<void> }
      const originalDispose = instrumented.dispose.bind(fiber)
      instrumented.dispose = async () => {
        record.push(`fiber-${mine}`)
        if (options.failDisposeAt === mine) throw new Error(`induced fiber-${mine} disposal failure`)
        await originalDispose()
      }
    }
    return fiber
  }) as typeof context.plugin
}

test('a synchronous mount throw leaves the stage fiber unassigned: the unwind skips it and keeps the ORIGINAL error primary with no phantom causes', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const disposeOrder: string[] = []
  // Mount 3 = builtins throws synchronously: startup (fiber-1) and
  // extension host (fiber-2) are assigned, builtinsFiber stays undefined.
  // The pre-fix shape manufactured a TypeError for the undefined fiber and
  // attached it as a phantom cleanup cause.
  const induced = new Error('induced builtins mount throw')
  instrumentContext(context, { throwAt: 3, rejectWith: induced, disposeOrder })
  const error = await createRemoteClientUiRuntime({ context, startup: {} })
    .then(() => undefined, (reason: unknown) => reason)
  assert.ok(error instanceof Error, 'the construction rejects with an Error')
  assert.equal(error, induced, 'the ORIGINAL construction failure is primary (identity)')
  assert.equal((error as { cause?: unknown }).cause, undefined,
    'no phantom cleanup failure may ride the cause chain — the unassigned builtins fiber owns nothing')
  assert.deepEqual(disposeOrder, ['fiber-2', 'fiber-1'],
    'the mounted fibers unwind in reverse (extension host before startup facts)')
  assert.equal(context.get(PI_TUI_EXTENSIONS_SERVICE), undefined,
    'the extension service is gone after the failed construction')
  assert.equal(context.get(TUI_STARTUP_SERVICE), undefined,
    'the startup facts are gone after the failed construction')
})

test('a rejected plugin STARTUP still owns its fiber: the unwind disposes it at its own position, original error primary', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const disposeOrder: string[] = []
  instrumentContext(context, { rejectAt: 3, disposeOrder })
  const error = await createRemoteClientUiRuntime({ context, startup: {} })
    .then(() => undefined, (reason: unknown) => reason)
  assert.ok(error instanceof Error, 'the construction rejects with an Error')
  assert.match(error.message, /induced fiber-3 startup rejection/,
    'the rejected startup surfaces as the ORIGINAL failure')
  assert.equal((error as { cause?: unknown }).cause, undefined,
    'a successful unwind attaches no cleanup causes')
  assert.deepEqual(disposeOrder, ['fiber-3', 'fiber-2', 'fiber-1'],
    'the assigned rejected fiber unwinds first: builtins(fiber-3) -> extension host(fiber-2) -> startup facts(fiber-1)')
})

test('a REAL cleanup failure rides the cause chain beside the original error (never replaces it, cleanup continues)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const disposeOrder: string[] = []
  // Builtins throws at mount AND the extension-host fiber's disposal (a
  // later unwind step) rejects: the original stays primary with the REAL
  // cleanup failure as its cause; the remaining step still runs.
  const induced = new Error('induced builtins mount throw')
  instrumentContext(context, { throwAt: 3, rejectWith: induced, disposeOrder, failDisposeAt: 2 })
  const error = await createRemoteClientUiRuntime({ context, startup: {} })
    .then(() => undefined, (reason: unknown) => reason)
  assert.ok(error instanceof Error, 'the construction rejects with an Error')
  assert.equal(error, induced, 'the original construction failure stays primary (identity)')
  const cause = (error as { cause?: unknown }).cause
  assert.ok(cause instanceof Error, 'the REAL cleanup failure rides the cause chain')
  assert.match(cause.message, /induced fiber-2 disposal failure/,
    'the cause is the genuine disposal failure of the extension-host fiber')
  assert.deepEqual(disposeOrder, ['fiber-2', 'fiber-1'],
    'the cleanup ran to completion despite the failing step (both remaining fibers disposed)')
})

// ── D7-B: inventory-only Client extension activation ────────────────────────

const CLIENT_EXTENSION_FIXTURE = '@d7b-fixture/client-extension'

interface ClientExtensionFixture {
  readonly name: string
  readonly dir: string
  readonly manifest: Record<string, unknown>
}

function writeClientExtensionFixture(root: string): ClientExtensionFixture {
  const dir = join(root, 'node_modules', '@d7b-fixture', 'client-extension')
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: CLIENT_EXTENSION_FIXTURE,
    version: '1.0.0',
    type: 'module',
    exports: { './tui': './dist/tui.mjs' },
    dshPiTui: { manifestVersion: 1, entrypoints: { './tui': 'tui-local' } },
  }, undefined, 2)}\n`)
  writeFileSync(join(dir, 'dist', 'tui.mjs'), `export const name = 'd7b-client-extension'
export function apply() {}
`)
  return {
    name: CLIENT_EXTENSION_FIXTURE,
    dir,
    manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>,
  }
}

function clientExtensionBundle(name: string): BundleInfo {
  return {
    name,
    version: '1.0.0',
    official: false,
    availability: 'profile',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    rows: [],
    overrides: [],
  }
}

function clientExtensionRow(name: string): PluginInfo {
  return {
    entryId: 'host-config-row' as PluginEntryId,
    moduleName: EXTENSION_CONFIG_MODULE,
    enabled: true,
    fiberPhase: 'active',
    patchId: extensionConfigRowId(name),
  }
}

function clientExtensionConfig(name: string): ExtensionConfigsConfig {
  const value = { revision: 1, effective: { label: 'd7b' }, generation: { package: name } }
  return {
    read(packageName: string): ExtensionConfigRead {
      if (packageName !== name) {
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
    async refresh(): Promise<void> {},
    async mutate(): Promise<never> {
      throw new Error('unexpected extension Config mutation in a Client UI runtime test')
    },
  }
}

function clientExtensionRemoteSource(bundles: BundleInfo[], plugins: PluginInfo[]): {
  readonly source: RemotePluginManagerSource
  readonly counts: { listBundles: number; listPlugins: number; registries: number; listVersionExemptions: number }
} {
  const counts = { listBundles: 0, listPlugins: 0, registries: 0, listVersionExemptions: 0 }
  const ok = <T>(value: T): { readonly ok: true; readonly value: T } => ({ ok: true, value })
  const source = {
    pluginManager: {
      listBundles: async () => {
        counts.listBundles += 1
        return ok(bundles)
      },
      listPlugins: async () => {
        counts.listPlugins += 1
        return ok(plugins)
      },
      registries: async () => {
        counts.registries += 1
        return ok({ registry: null, fallbackRegistries: [], resolved: null })
      },
      listVersionExemptions: async () => {
        counts.listVersionExemptions += 1
        return ok({ exemptions: {}, warnings: [] })
      },
    },
    $on: () => () => {},
  } as unknown as RemotePluginManagerSource
  return { source, counts }
}

function clientExtensionGeneration(): { getSnapshot: () => { id: number }; subscribe: () => () => void } {
  const generation = { id: 1 }
  return { getSnapshot: () => generation, subscribe: () => () => {} }
}

async function mountRuntimeWithRealLoader(life: ReturnType<typeof testLifecycle>, options: {
  readonly diag?: Diag
} = {}): Promise<{
  readonly runtime: Awaited<ReturnType<typeof createRemoteClientUiRuntime>>
  readonly loader: Loader
  readonly fixture: ClientExtensionFixture
  readonly config: ConfigPort
}> {
  const root = life.tempDir('remote-client-ui-d7b-')
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"d7b-client-ui-root","private":true}\n')
  const fixture = writeClientExtensionFixture(root)
  const baseUrl = pathToFileURL(join(root, 'package.json')).href
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  await context.plugin(Loader, { baseUrl })
  const loader = context.get('loader') as Loader
  const runtime = await createRemoteClientUiRuntime({
    context,
    startup: {},
    clientExtensions: {
      loader,
      pluginPackages: {
        packageOf: (specifier: string, parentURL: string) => {
          void parentURL
          if (specifier !== fixture.name) return undefined
          return { name: fixture.name, dir: fixture.dir, manifest: fixture.manifest }
        },
      },
      parentURL: baseUrl,
      ...(options.diag === undefined ? {} : { diag: options.diag }),
    },
  })
  life.defer(() => runtime.dispose())
  return {
    runtime,
    loader,
    fixture,
    config: { extensionConfigs: clientExtensionConfig(fixture.name) } as unknown as ConfigPort,
  }
}

test('D7-B: activateClientExtensions reads only inventory and mounts the real Client extension', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const diag = {
    debug: () => {},
    info: () => {},
    warn: (message: string, fields?: Record<string, unknown>) => { warnings.push({ message, ...(fields === undefined ? {} : { fields }) }) },
    error: () => {},
    dispose: () => {},
  } as unknown as Diag
  const { runtime, fixture, config } = await mountRuntimeWithRealLoader(life, { diag })
  const { source, counts } = clientExtensionRemoteSource(
    [clientExtensionBundle(fixture.name)],
    [clientExtensionRow(fixture.name)],
  )
  const port = new RemotePluginManagerPort(source, clientExtensionGeneration())
  await runtime.activateClientExtensions({ pluginManager: port, config })
  assert.deepEqual(counts, { listBundles: 1, listPlugins: 1, registries: 0, listVersionExemptions: 0 })
  const observation = runtime.clientExtensionObservationSource().observation()
    .find(entry => entry.packageName === fixture.name)
  assert.equal(observation?.phase, 'active', JSON.stringify({ observation, warnings }))
  assert.ok(observation?.entryId !== undefined)

  const inventory = await port.readInventory()
  assert.equal(counts.listBundles, 2)
  assert.equal(counts.listPlugins, 2)
  await runtime.reconcileClientExtensions(inventory)
  const after = runtime.clientExtensionObservationSource().observation()
    .find(entry => entry.packageName === fixture.name)
  assert.equal(after?.phase, 'active')
  assert.equal(after?.entryId, observation?.entryId,
    'reconcileClientExtensions accepts an inventory-only value and keeps the real Loader entry')
})

test('D7-B: activateClientExtensions is a no-op without a Client package source', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const context = new Context()
  life.defer(() => context.fiber.dispose())
  const runtime = await createRemoteClientUiRuntime({ context, startup: {} })
  life.defer(() => runtime.dispose())
  const { source, counts } = clientExtensionRemoteSource([], [])
  const port = new RemotePluginManagerPort(source, clientExtensionGeneration())
  await runtime.activateClientExtensions({
    pluginManager: port,
    config: { extensionConfigs: clientExtensionConfig(CLIENT_EXTENSION_FIXTURE) } as unknown as ConfigPort,
  })
  assert.deepEqual(counts, { listBundles: 0, listPlugins: 0, registries: 0, listVersionExemptions: 0 })
  assert.deepEqual(runtime.clientExtensionObservationSource().observation(), [])
})

test('D7-B: a failed required inventory read only warns and publishes no fabricated roster', async (t) => {
  for (const failure of ['refusal', 'rejection'] as const) {
    const life = testLifecycle({ after: t.onTestFinished })
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
    const diag = {
      debug: () => {},
      info: () => {},
      warn: (message: string, fields?: Record<string, unknown>) => { warnings.push({ message, ...(fields === undefined ? {} : { fields }) }) },
      error: () => {},
      dispose: () => {},
    } as unknown as Diag
    const { runtime, fixture, config } = await mountRuntimeWithRealLoader(life, { diag })
    const { source } = clientExtensionRemoteSource(
      [clientExtensionBundle(fixture.name)],
      [clientExtensionRow(fixture.name)],
    )
    if (failure === 'refusal') {
      source.pluginManager.listPlugins = async () => ({
        ok: false as const,
        error: { code: 'gateway/internal', message: 'inventory refused' },
      })
    } else {
      source.pluginManager.listBundles = async () => { throw new Error('inventory transport lost') }
    }
    const port = new RemotePluginManagerPort(source, clientExtensionGeneration())
    await runtime.activateClientExtensions({ pluginManager: port, config })
    assert.equal(warnings.length, 1, `${failure} warns once and does not reject activation`)
    assert.match(warnings[0]!.message, /client extension inventory read failed/u)
    assert.deepEqual(runtime.clientExtensionObservationSource().observation(), [],
      `${failure} publishes no fabricated empty roster`)
  }
})

test('D7-B: dispose during a held inventory read returns before owner reconcile', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const diag = {
    debug: () => {},
    info: () => {},
    warn: (message: string, fields?: Record<string, unknown>) => { warnings.push({ message, ...(fields === undefined ? {} : { fields }) }) },
    error: () => {},
    dispose: () => {},
  } as unknown as Diag
  const { runtime, loader, fixture, config } = await mountRuntimeWithRealLoader(life, { diag })
  const { source } = clientExtensionRemoteSource(
    [clientExtensionBundle(fixture.name)],
    [clientExtensionRow(fixture.name)],
  )
  const originalListPlugins = source.pluginManager.listPlugins
  const started = Promise.withResolvers<void>()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  t.onTestFinished(() => { release() })
  source.pluginManager.listPlugins = async () => {
    started.resolve()
    await gate
    return originalListPlugins()
  }
  const port = new RemotePluginManagerPort(source, clientExtensionGeneration())
  const activation = runtime.activateClientExtensions({ pluginManager: port, config })
  try {
    await started.promise
    const disposing = runtime.dispose()
    release()
    await Promise.all([activation, disposing])
  } finally {
    release()
    await activation.catch(() => {})
  }
  assert.deepEqual(warnings, [], 'the disposed runtime never attempts owner.reconcile')
  assert.deepEqual(Object.keys(loader.store).filter(id => id.startsWith('pi-tui-client-')), [],
    'no Client extension entry was created after disposal')
})
