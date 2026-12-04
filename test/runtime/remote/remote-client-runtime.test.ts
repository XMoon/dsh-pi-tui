/**
 * M3-1 L5 composition acceptance: the real dependency-closed experimental
 * Remote runtime (M3-1 experimental composition, plan §20–§22) over the
 * pinned official DSH packages. One ordinary Host Context composes the
 * production `createExperimentalRemoteRuntime` (Host additive rows + Client
 * wire) with no `fileUploads`/`fileUpload` test doubles, and every case below
 * drives the official carriers — never a mock and never the Direct backend.
 *
 * Covered cases (plan §22):
 * A host prerequisite barrier · B scoped loader exactness · C no
 * browser/global carrier dependency · D real connect + Session list
 * readiness · E real FileUpload dependency · F sessionStats + turnOutline
 * projections · G same-binding identity · H job roster · I
 * reconnect/generation reset · J archive route · K reverse disposal/no leaks
 * · L partial construction failure · M legacy-settings boundary (§23).
 *
 * @module @xmoon76/dsh-pi-tui/remote-client-runtime.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, type Fiber, RegistryService, symbols } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import JobController from '@deepseek-ai/dsh-api-job-controller'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { mountWorkspaceFileService } from '../../support/remote-application-fixture.ts'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_LOG_EXPORT_PATH } from '@deepseek-ai/dsh-session-log-export'
import { SqliteSessionQueryEngine } from '@deepseek-ai/dsh-session-query-sqlite'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkspaceController from '@deepseek-ai/dsh-api-workspace-controller'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { JobId, type JobHandle } from '@deepseek-ai/dsh-jobs'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as piTuiHostRuntimeOwner from '../../../src/app/host/pi-tui-host-runtime-owner.ts'
import { PreferencesConfig as CanonicalPreferencesConfig } from '../../../src/app/config/schema.ts'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as performanceHost from '../../../src/app/host/performance-host.ts'
import { createExperimentalRemoteRuntime } from '../../support/m3-inprocess/runtime.ts'
import { RemoteJobObservationPort } from '../../../src/runtime/remote/job-observation-remote.ts'
import { RemoteSessionLifecycle } from '../../../src/runtime/remote/session-lifecycle-remote.ts'
import { WorkspaceSelectionError } from '../../../src/runtime/session-lifecycle-port.ts'
import type { JobObservedSnapshot } from '../../../src/runtime/job-observation-port.ts'
import {
  disposeRemoteContributions,
  createScopedClientModuleLoader,
  CLIENT_PLATFORM_MODULES,
  installScopedModuleLoaderShim,
  loadOfficialClientModulesOnce,
  OFFICIAL_CLIENT_BUNDLES,
  REMOTE_CONTRIBUTIONS,
  REMOTE_CONTRIBUTION_SPECIFIERS,
} from '../../../src/app/remote/client-runtime.ts'
import {
  createRemoteClientRuntime,
  type RemoteClientRuntime,
} from '../../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime, type RemoteHostRuntime } from '../../support/m3-inprocess/host-runtime.ts'
import { mergeCause } from '../../../src/app/remote/dispose-cause.ts'
import type { ExperimentalRemoteRuntime } from '../../support/m3-inprocess/runtime.ts'
import { testLifecycle, type TestLifecycle } from '../../support/temp-lifecycle.ts'
import { createSessionAllocationClient } from '../../../src/app/remote/session-allocation.ts'

const SEED_SESSION_ID = 'm3-l5-seed'
const PRESET = 'm3-l5-preset'

/**
 * In-process stub LLM route (the proven M2 fixture shape): enough adapter for
 * real Agent composition; no turn runs in this suite.
 */
class StubLlmAdapter extends LlmAdapter {
  override resolveModel(_provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider: 'smoke', id: model, name: model })
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke', name: 'smoke' }])
  }

  override async *stream(_options: unknown): AsyncGenerator<never> {}
}

const EXPECTED_REGISTRATION_IDS = [
  '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-api-gateway',
  '@deepseek-ai/dsh-client-file-upload',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-job-controller',
]

/** Bounded test-local wait; production code carries no baked-in timeout. */
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * The ordinary rc.2 Host fixture for the L5 composition matrix (M3-1). M3-5
 * PR3 materially extends it with the Job observe+kill case H, so it carries the
 * migration-governance fixture manifest.
 *
 * PRODUCTION PREREQUISITES REPRODUCED
 * - the real rc.2 Host services the composition requires: Jsonl Session
 *   persistence, storage/domain, credentials, workspace registry, filesystem,
 *   SQLite session-query, commands, agent presets, user questions, the official
 *   `LocalJobRegistry` + `JobController` rows, the official `WorkspaceController`
 *   row (the `workspace` Remote owner), and the AgentLoop harness that
 *   composes real live Agents/Sessions
 * - the official in-process Client/Gateway path over the real carrier
 *   (`createExperimentalRemoteRuntime`), including the official Client `IJobs`
 * - case H: a REAL Host-owned background Job registered in that registry (its
 *   output ring, settlement and the human `job.kill` admission are the genuine
 *   production authorities), driven through the ONE shared Client Jobs service
 *   and the production `RemoteJobObservationPort`
 *
 * TEST STAND-INS / SUBSTITUTIONS
 * - `StubLlmAdapter` (no turn runs in this suite) and the readiness-only
 *   `agentDefaultModel` / `attachments` / `webServer` values
 * - the deterministic `jobs.start` producer used by case H: the registry record
 *   and its kill admission are real; only the work behind the job is synthetic
 *   (its `cancel`/`done` are fixture-controlled so it always settles)
 *
 * DELIBERATELY ABSENT
 * - application Task Center reachability / runner wiring: the blocking
 *   post-PR2 L6 starts at a real Remote Task Center Job row and is NOT claimed
 *   here (this is L5 wire evidence only)
 * - no second Client graph and no second Host Jobs/JobController mount
 * - the Workspace Controller's `DirectoryPickerController` child (no picking
 *   backend is composed, so the Host registers no `directoryPicker` namespace)
 *   and the `ClientWorkspaceModel` Client plugin: this suite mounts the
 *   GENERATED `workspace` Remote namespace only, asserting no Client-side
 *   Workspace store exists
 */
interface HostFixture {
  ctx: Context
  workRoot: string
  anchorDir: string
  /** The production AgentLoop test driver (real Agents for job-owner fixtures). */
  harness: Awaited<ReturnType<typeof mountAgentLoopTestHarness>>
  dispose(): Promise<void>
}

async function createHostFixture(
  life: TestLifecycle,
  poison?: (ctx: Context) => void,
): Promise<HostFixture> {
  const workRoot = life.tempDir('dsh-m3-l5-')
  const anchorDir = join(workRoot, 'anchor')
  mkdirSync(anchorDir, { recursive: true })
  const ctx = new Context()
  let persistenceFiber: Fiber | undefined
  let harness: Awaited<ReturnType<typeof mountAgentLoopTestHarness>> | undefined
  let disposed = false
  try {
    await ctx.plugin(TypertRegistry)
    await mountAgentLoopTestDependencies(ctx)
    persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root: join(workRoot, 'persistence') })
    harness = await mountAgentLoopTestHarness(ctx)
    ctx.llm.registerAdapter(['smoke'], new StubLlmAdapter())
    await ctx.plugin(CommandRuntime)
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'smoke', model: 'smoke' }),
      saveSelection: async () => {},
    })
    ctx.provide('attachments', {
      imageLimits: {
        maxImageBytes: 5 * 1024 * 1024,
        maxImagesPerMessage: 20,
        maxMessageImageBytes: 100 * 1024 * 1024,
        maxImagePixels: 40_000_000,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      },
      admitPromptContent: async (content: unknown) => content,
    } as never)
    ctx.provide('webServer', { registerUpgrade: () => () => {} })
    // Host prerequisite for the M3 Remote composition (TS8-HF1): the private
    // `piTuiFileReferences` bare route delegates the official provider, which
    // the production Host mounts as `@deepseek-ai/dsh-file-reference-local`.
    ctx.provide('fileReferences', { list: async () => [] } as never)
    // Host prerequisite for the M3 Remote composition (see the smoke fixture):
    // the production Host mounts it from `@deepseek-ai/dsh-base`.
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(Loader)
    await ctx.plugin(AgentPresetRegistry, { default: PRESET })
    await ctx.get('agentPresets')!.register({ id: PRESET, name: 'M3 L5 preset', plugins: [] })
    await ctx.inject(SqliteSessionQueryEngine.inject, queryCtx => {
      new SqliteSessionQueryEngine(queryCtx, { path: ':memory:', openAt: 'first-search' })
    })
    await ctx.plugin(LocalFileSystem)
    // The official Host workspace-file service the Remote composition requires
    // (the production bundle patch always mounts this row).
    await mountWorkspaceFileService(ctx)
    // 0.2.1-rc.2's SessionController nests the official skill catalog and the real
    // `@`-file reference provider injects the directory owner: both require
    // the real `workingDirectory` service (the same row dsh-base mounts once).
    await ctx.plugin(WorkingDirectory)
    await ctx.plugin(LocalSandboxProvider)
    await ctx.plugin(LocalSubprocessRuntime)
    // M6-1 F1/F6: the built-in Host Runtime injects the official Workspace,
    // Skills and preset authorities, so they mount BEFORE the runtime row.
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(workRoot, 'storages') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await ctx.plugin(WorkspaceRegistry)
    await ctx.plugin(SkillRegistry)
    ctx.provide('piTuiPreferences', CanonicalPreferencesConfig({} as never))
    await ctx.plugin(piTuiHostRuntimeOwner)
    await ctx.plugin(performanceHost)
    // The rc.2 credentials service ships one concrete provider whose
    // declaration is `abstract`; construct it inside the plugin fiber the way
    // the dsh base layer mounts it.
    await ctx.plugin(pluginCtx => {
      Reflect.construct(CredentialProvider, [pluginCtx])
    })
    await ctx.plugin(LocalJobRegistry, {})
    // The official agent-plane row that attaches the job controller serving
    // background-job starts (the registry refuses starts without one).
    await ctx.plugin(toolJobs)
    await ctx.plugin(JobController, {})
    // 0.2.1-rc.1 requires the Gateway's access decider: `TypertGatewayService.inject`
    // is ['typert', 'remoteAccess'], so the official RemoteAccess owner mounts
    // first (the base layer's order) — never a fake `remoteAccess` provide.
    await ctx.plugin(RemoteAccessService)
    await ctx.inject(TypertGatewayService.inject, gatewayCtx => {
      new TypertGatewayService(gatewayCtx, { websocketHeartbeatIntervalMs: 50 })
    })
    // M5-WS1: the ONE official Workspace Controller row the bundle mounts (the
    // same class the Loader row instantiates). It is a REAL Host service over
    // the REAL registry, never `ctx.provide('workspaceController', {})`: the
    // `workspace` Typert namespace it registers is what the Client namespace
    // dispatches to. Its deferred `DirectoryPickerController` child stays
    // uncomposed because this Host composes no picking backend, so no
    // `directoryPicker` namespace exists to serve those verbs.
    await ctx.plugin(WorkspaceController)
    poison?.(ctx)
  } catch (error) {
    disposed = true
    // Error-isolated teardown: both steps run even when one fails, and the
    // ORIGINAL setup error is rethrown as primary (cleanup failures ride its
    // cause chain via mergeCause, never masking it).
    const cleanupErrors: unknown[] = []
    try {
      await persistenceFiber?.dispose()
    } catch (disposeError) {
      cleanupErrors.push(disposeError)
    }
    try {
      await ctx.fiber.dispose()
    } catch (ctxError) {
      cleanupErrors.push(ctxError)
    }
    if (cleanupErrors.length > 0) {
      const secondary = cleanupErrors.length === 1
        ? cleanupErrors[0]
        : new AggregateError(cleanupErrors, 'fixture: teardown disposal failures')
      throw mergeCause(error instanceof Error ? error : new Error(String(error)), secondary)
    }
    throw error
  }
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    // Both steps run even if the first fails (error-isolated teardown); the
    // first failure surfaces with the second attached as its cause.
    const errors: unknown[] = []
    try {
      await persistenceFiber?.dispose()
    } catch (error) {
      errors.push(error)
    }
    try {
      await ctx.fiber.dispose()
    } catch (error) {
      errors.push(error)
    }
    if (errors.length > 0) {
      const failure = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]))
      if (errors.length > 1) {
        mergeCause(failure, new AggregateError(errors.slice(1), 'fixture: remaining disposal failures'))
      }
      throw failure
    }
  }
  // The owning lifecycle also disposes the fixture (idempotent) before its
  // temp roots are removed.
  life.defer(dispose)
  return {
    ctx,
    workRoot,
    anchorDir,
    harness: harness!,
    dispose,
  }
}

/** Seed one real Host Session through the Host Session store, before composition. */
function seedHostSession(host: HostFixture): void {
  host.ctx.sessions.create(SessionId(SEED_SESSION_ID), { meta: { cwd: host.anchorDir } })
}

/** The retired M3 wire composer, now a TEST-ONLY fixture module. */
function loadRuntimeModule(): Promise<typeof import('../../support/m3-inprocess/runtime.ts')> {
  return import('../../support/m3-inprocess/runtime.ts')
}

// ---------------------------------------------------------------------------
// A - host prerequisite barrier
// ---------------------------------------------------------------------------

test('A. the runtime cannot compose or become ready ahead of the Host prerequisites', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  try {
    let resolvePrerequisites: (() => void) | undefined
    const pending = (await loadRuntimeModule()).createExperimentalRemoteRuntime({
      hostContext: host.ctx,
      waitForHostPrerequisites: () => new Promise<void>(resolve => { resolvePrerequisites = resolve }),
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    // No M3 Host connection service before the gate resolves.
    assert.equal(host.ctx.reflect.get('connection'), undefined, 'no M3 Host row may mount before the prerequisite gate')
    assert.ok(resolvePrerequisites !== undefined, 'the runtime must be waiting on the prerequisite barrier')
    resolvePrerequisites()
    const runtime = await pending
    assert.notEqual(host.ctx.reflect.get('connection'), undefined, 'the M3 Host rows mount after the gate resolves')
    assert.notEqual(runtime.client.connection.generation.getSnapshot(), undefined)
    await runtime.dispose()
    assert.equal(host.ctx.reflect.get('connection'), undefined, 'the M3 rows unwind with the runtime')
  } finally {
    await host.dispose()
  }
})

// ---------------------------------------------------------------------------
// B - scoped loader exactness
// ---------------------------------------------------------------------------

test('B. the scoped loader capture is exact, single-flight, and restores the process globals', async () => {
  // The capture runs on first use and is reused for every later runtime.
  const first = await loadOfficialClientModulesOnce()
  const second = await loadOfficialClientModulesOnce()
  assert.ok(Object.is(first, second), 'the single-flight cache must return the identical module-export table')
  assert.ok(Object.isFrozen(first), 'the captured module exports must be frozen')
  for (const key of ['typert', 'connection', 'gateway', 'fileUpload', 'session', 'jobs'] as const) {
    assert.equal(typeof first[key].apply, 'function', `captured ${key} module must expose the plugin apply`)
    assert.ok(Array.isArray(first[key].inject), `captured ${key} module must expose the plugin inject`)
  }
  assert.equal(typeof first.connection.installConnection, 'function')

  // Loader admission rules: unknown id, duplicate id, non-function factory,
  // and a /client dependency requested before its capture are all rejected;
  // a missing expected id fails the completeness check.
  const loader = createScopedClientModuleLoader([
    '@deepseek-ai/dsh-typert-registry',
    '@deepseek-ai/dsh-api-gateway',
  ])
  assert.throws(
    () => loader.load({ id: '@deepseek-ai/dsh-not-allowed', factory: () => ({}) }),
    /unexpected registration id/,
    'an unknown registration id must be rejected',
  )
  const factory = () => ({ apply: () => {}, inject: [] })
  loader.load({ id: '@deepseek-ai/dsh-typert-registry', factory })
  assert.throws(
    () => loader.load({ id: '@deepseek-ai/dsh-typert-registry', factory }),
    /registered twice/,
    'a duplicate registration id must be rejected',
  )
  const freshLoader = createScopedClientModuleLoader(['@deepseek-ai/dsh-typert-registry'])
  assert.throws(
    () => freshLoader.load({ id: '@deepseek-ai/dsh-typert-registry', factory: undefined as never }),
    /non-function factory/,
    'a non-function factory must be rejected',
  )
  assert.throws(
    () => loader.requireModule('@deepseek-ai/dsh-api-gateway/client'),
    /before @deepseek-ai\/dsh-api-gateway was captured/,
    'a /client dependency requested before capture must be rejected',
  )
  assert.throws(
    () => loader.assertComplete(),
    /@deepseek-ai\/dsh-api-gateway was neither registered through __ModuleLoader__ nor imported as a Node module/,
    'a missing expected id must be rejected on both admission channels',
  )
  assert.deepEqual(loader.registeredIds(), ['@deepseek-ai/dsh-typert-registry'])
  const completeLoader = createScopedClientModuleLoader(EXPECTED_REGISTRATION_IDS)
  for (const id of EXPECTED_REGISTRATION_IDS) completeLoader.load({ id, factory })
  assert.deepEqual(completeLoader.registeredIds(), EXPECTED_REGISTRATION_IDS)
  assert.doesNotThrow(() => completeLoader.assertComplete(), 'the exact six ids must pass the completeness check')

  // 0.2.1-rc.1 and later publish `./client` with an explicit node/browser condition split:
  // the browser variant registers through the shim, the standalone Node variant
  // never does. A directly imported bundle is admitted into the SAME /client
  // table (so a registering factory can depend on a Node-variant one) and is
  // subject to the same unknown-id / double-admission rules.
  const directLoader = createScopedClientModuleLoader([
    '@deepseek-ai/dsh-typert-registry',
    '@deepseek-ai/dsh-api-gateway',
  ])
  const directModule = { apply: () => {}, inject: [] }
  directLoader.acceptImported('@deepseek-ai/dsh-typert-registry', directModule)
  assert.ok(Object.is(directLoader.requireModule('@deepseek-ai/dsh-typert-registry/client'), directModule),
    'a directly imported bundle must be resolvable through the same /client table')
  // A bundle the loader registered keeps its registration: the import
  // namespace the loader already saw is not a second provider.
  directLoader.load({ id: '@deepseek-ai/dsh-api-gateway', factory: () => directModule })
  assert.doesNotThrow(() => directLoader.acceptImported('@deepseek-ai/dsh-api-gateway', { apply: () => {}, inject: [] }),
    'a registered bundle ignores its import namespace')
  assert.throws(
    () => directLoader.acceptImported('@deepseek-ai/dsh-typert-registry', directModule),
    /imported as a Node module twice/,
    'a doubly imported bundle must be rejected',
  )
  assert.throws(
    () => directLoader.acceptImported('@deepseek-ai/dsh-not-allowed', directModule),
    /unexpected id/,
    'an unknown directly imported id must be rejected',
  )
  assert.doesNotThrow(() => directLoader.assertComplete(),
    'both admission channels together must satisfy the completeness check')

  // The capture shim is gone after the capture.
  assert.equal('window' in globalThis, false, 'the temporary window global must be restored')
  assert.equal('__ModuleLoader__' in globalThis, false)

  // The exact specifier <-> registration-id pairing (§22.B).
  assert.deepEqual(
    OFFICIAL_CLIENT_BUNDLES.map(bundle => `${bundle.id}/client`),
    OFFICIAL_CLIENT_BUNDLES.map(bundle => bundle.specifier),
  )

  // Exact process-state restoration across all three pre-states.
  const scope = globalThis as Record<string, unknown>
  const noopLoader = () => {}
  // (1) window absent → absent again, shim present while installed.
  {
    const restore = installScopedModuleLoaderShim(noopLoader)
    assert.equal(typeof (scope.window as { __ModuleLoader__: unknown }).__ModuleLoader__, 'object')
    restore()
    assert.equal('window' in scope, false, 'an absent window must stay absent')
  }
  // (2) pre-existing window object with its own loader → restored verbatim.
  {
    const sentinel = { __sentinel__: true }
    scope.window = { __ModuleLoader__: sentinel }
    const restore = installScopedModuleLoaderShim(noopLoader)
    assert.notEqual((scope.window as { __ModuleLoader__: unknown }).__ModuleLoader__, sentinel,
      'the shim must be installed over a pre-existing loader')
    restore()
    assert.equal((scope.window as { __ModuleLoader__: unknown }).__ModuleLoader__, sentinel,
      'the pre-existing loader descriptor must be restored verbatim')
    delete scope.window
  }
  // (3) own window property whose value is undefined → preserved exactly.
  {
    scope.window = undefined
    const restore = installScopedModuleLoaderShim(noopLoader)
    restore()
    const descriptor = Object.getOwnPropertyDescriptor(scope, 'window')
    assert.ok(descriptor !== undefined && !('get' in descriptor) && descriptor.value === undefined,
      'a pre-existing window property with value undefined must be restored exactly')
    delete scope.window
  }
})

test('B2. every official Client factory sees the SAME bundled Store namespace', () => {
  const store = CLIENT_PLATFORM_MODULES['@deepseek-ai/dsh-client-store']
  assert.ok(store !== null && typeof store === 'object', 'the platform table must carry the Store namespace')
  assert.deepEqual(Object.keys(CLIENT_PLATFORM_MODULES), ['@deepseek-ai/dsh-client-store'],
    'the platform table must contain exactly the Store static module')
  assert.equal(Object.hasOwn(CLIENT_PLATFORM_MODULES, '@deepseek-ai/cordis'), false,
    'Cordis must stay a DSH Runtime import, never a platform static module')
  const seen: unknown[] = []
  const makeLoader = () => createScopedClientModuleLoader(
    ['@deepseek-ai/dsh-typert-registry'],
    specifier => {
      assert.equal(specifier, '@deepseek-ai/dsh-client-store')
      return CLIENT_PLATFORM_MODULES[specifier]
    },
  )
  for (const index of [0, 1]) {
    const loader = makeLoader()
    loader.load({
      id: '@deepseek-ai/dsh-typert-registry',
      factory: requireModule => {
        seen.push(requireModule('@deepseek-ai/dsh-client-store'))
        return { apply: () => {}, inject: [] }
      },
    })
    assert.equal(loader.registeredIds().length, 1, `loader ${index} did not capture exactly one factory`)
  }
  assert.equal(seen.length, 2, 'two independent official factories must each receive the platform store')
  assert.ok(Object.is(seen[0], store) && Object.is(seen[1], store),
    'every official factory must receive the ONE static Store namespace object')
})

// ---------------------------------------------------------------------------
// C - no browser/global carrier dependency
// ---------------------------------------------------------------------------

test('C. compose/connect/list/reconnect run with every browser global trapped or absent', async (t) => {
  const life = testLifecycle(t)
  const globalScope = globalThis as Record<string, unknown>
  const trapped = ['fetch', 'WebSocket', 'Worker', 'document', 'navigator', 'location']
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of trapped) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalScope, name))
    Object.defineProperty(globalScope, name, {
      configurable: true,
      get() {
        throw new Error(`browser global "${name}" must not be reached by the Remote runtime`)
      },
    })
  }
  let host: HostFixture | undefined
  try {
    host = await createHostFixture(life)
    seedHostSession(host)
    const runtime = await (await loadRuntimeModule()).createExperimentalRemoteRuntime({
      hostContext: host.ctx,
      waitForHostPrerequisites: async () => {},
    })
    await waitFor('client readiness under trapped globals', () =>
      runtime.client.sessions.list.getSnapshot().phase === 'ready')
    assert.ok(runtime.client.sessions.list.getSnapshot().ids.map(String).includes(SEED_SESSION_ID))
    // Reconnect is part of the plan §13 globals prohibition: the reset and its
    // recovery must not fall back to a browser transport either.
    const generationBefore = runtime.client.connection.generation.getSnapshot()
    runtime.client.connection.reconnect()
    await waitFor('a new generation under trapped globals', () => {
      const generation = runtime.client.connection.generation.getSnapshot()
      return generation !== undefined && generation.id !== generationBefore?.id
    })
    await waitFor('the Session list to recover under trapped globals', () =>
      runtime.client.sessions.list.getSnapshot().phase === 'ready')
    await runtime.dispose()
  } finally {
    await host?.dispose()
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) delete globalScope[name]
      else Object.defineProperty(globalScope, name, descriptor)
    }
  }
})

// ---------------------------------------------------------------------------
// D-K - the shared-runtime behavior axis
// ---------------------------------------------------------------------------

test('D-K. the composed runtime behavior axis over one shared Host + Client composition', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  seedHostSession(host)
  const composed = await (await loadRuntimeModule()).createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  const client = composed.client
  const hostRuntime = composed.host
  t.after(async () => {
    await composed.dispose()
    await host.dispose()
  })

  await t.test('D. real connect reaches a defined generation and the ready Session list carries the seeded Session', () => {
    assert.notEqual(client.connection.generation.getSnapshot(), undefined)
    const list = client.sessions.list.getSnapshot()
    assert.equal(list.phase, 'ready')
    assert.ok(list.ids.map(String).includes(SEED_SESSION_ID), 'the seeded Host Session must appear in the Client list')
  })

  await t.test('E. the Client composes the real official fileUpload service before Sessions', () => {
    assert.notEqual(client.context.reflect.get('fileUpload'), undefined, 'the official Client fileUpload service must be live')
    assert.notEqual(client.context.reflect.get('sessions'), undefined, 'the Session Client started with fileUpload present')
  })

  await t.test('F. the official retained Session carries the sessionStats and turnOutline projection surface', async () => {
    const reference = client.sessions.retain(SessionId(SEED_SESSION_ID), { source: 'controllerOperation' })
    try {
      await reference.ready
      await waitFor('the retained Session history window to open', () =>
        reference.binding.session.getSnapshot().openState === 'open')
      const statsFace = reference.binding.session.projections.faceOf('sessionStats')
      const outlineFace = reference.binding.session.projections.faceOf('turnOutline')
      await waitFor('the whole-log projections to publish', () =>
        statsFace.getSnapshot() !== undefined && outlineFace.getSnapshot() !== undefined)
      // Presence/authority is the M3-1 proof: an empty Session legitimately
      // carries an empty outline.
      assert.ok(Array.isArray(outlineFace.getSnapshot()), 'turnOutline must publish an array surface')
    } finally {
      reference.release()
    }
    await waitFor('the reference count to return', () =>
      client.sessions.retainInfo(SessionId(SEED_SESSION_ID)).getSnapshot().referenceCount === 0)
  })

  await t.test('G. two retained references of one materialized generation share the exact binding identity', async () => {
    const first = client.sessions.retain(SessionId(SEED_SESSION_ID), { source: 'controllerOperation' })
    const second = client.sessions.retain(SessionId(SEED_SESSION_ID), { source: 'controllerOperation' })
    try {
      await first.ready
      await second.ready
      assert.ok(Object.is(first.binding, second.binding), 'same-generation retains must share one SessionBinding')
      assert.equal(
        client.sessions.retainInfo(SessionId(SEED_SESSION_ID)).getSnapshot().referenceCount,
        2,
        'both references must be counted',
      )
    } finally {
      first.release()
      second.release()
    }
  })

  await t.test('H. the Job Client mirrors a real Host roster and the Remote port observes + stops a real job', async () => {
    const jobs = host.ctx.jobs as LocalJobRegistry
    // A background job's owner must have a live Agent: compose a real
    // production Agent (and its Session) through the AgentLoop harness, then
    // start one real owned job for that session.
    const ownerId = SessionId('m3-l5-job-owner')
    await host.harness.create(ownerId)
    const releaseWatch = client.jobs.watchRows(ownerId)
    // The SAME production adapter the Remote backend composes: it shares the
    // ONE Client Jobs service rather than mounting a second Client graph.
    const port = new RemoteJobObservationPort(client.jobs)
    let jobId: JobId | undefined
    let closeObserver: (() => void) | undefined
    try {
      // The producer settles on cancellation, so the fixture leaves no
      // never-settling registry record behind.
      let settle!: (outcome: { status: 'completed' | 'killed' | 'failed' }) => void
      const done = new Promise<{ status: 'completed' | 'killed' | 'failed' }>(resolve => { settle = resolve })
      let handle: JobHandle | undefined
      jobId = jobs.start({
        kind: 'bash',
        label: 'm3-l5 fixture job',
        owner: ownerId,
        run: (job) => {
          handle = job
          return {
            cancel: () => settle({ status: 'killed' }),
            done,
          }
        },
      })
      handle!.append('l5 retained output\n')
      await waitFor('the known job to appear in the Client roster', () => {
        const rows = client.jobs.state.getSnapshot().rows[ownerId] ?? []
        return rows.some(row => String(row.id) === String(jobId))
      })

      // Real generated `job.follow` -> official `IJobs.observe` -> the adapter:
      // the retained tail arrives, and a later append arrives live.
      const snapshots: JobObservedSnapshot[] = []
      closeObserver = port.open(String(ownerId), String(jobId), snapshot => snapshots.push(snapshot))
      await waitFor('the retained output to reach the Remote observer', () =>
        snapshots.some(snapshot => snapshot.text.includes('l5 retained output')))
      handle!.append('l5 live output\n')
      await waitFor('the live output to reach the Remote observer', () =>
        snapshots.at(-1)?.text.includes('l5 live output') === true)

      // Real adapter `stop` -> generated `job.kill` -> Host JobRegistry
      // admission, then BOTH official streams converge on their own: the roster
      // (`job.list`) reports the terminal row, and the SAME observation stream
      // (`job.follow`) settles with the terminal projection. This is L5 wire
      // evidence only (the generated list/follow/kill path through the SAME
      // Client graph); application Task Center reachability — the blocking
      // post-PR2 L6 — is deliberately absent here.
      assert.deepEqual(await port.stop(String(ownerId), String(jobId)), { kind: 'requested' })
      await waitFor('the roster to converge to the terminal status', () => {
        const rows = client.jobs.state.getSnapshot().rows[ownerId] ?? []
        return rows.some(row => String(row.id) === String(jobId) && row.status === 'killed')
      })
      // Follow convergence: the observer opened BEFORE Stop must receive the
      // terminal projection of the still-open generated `job.follow` stream
      // (settled, no error, retained output + the merged kill detail) — not
      // just the list stream.
      await waitFor('the observed follow stream to settle after Stop', () =>
        snapshots.at(-1)?.status === 'killed' && snapshots.at(-1)?.settled === true)
      const settled = snapshots.at(-1)!
      assert.equal(settled.status, 'killed')
      assert.equal(settled.settled, true)
      assert.equal(settled.error, undefined, 'a terminal settlement is not an observation failure')
      assert.match(settled.text, /l5 retained output/)
      assert.match(settled.text, /l5 live output/)
      assert.equal(
        settled.detail,
        'cancelled by the user',
        'the terminal follow projection carries the unified human-kill reason the official Host records',
      )
      // A row that already settled is an already-finished admission; a row the
      // session can no longer see is a proven non-commit.
      assert.deepEqual(await port.stop(String(ownerId), String(jobId)), { kind: 'already-finished' })
      assert.deepEqual(await port.stop(String(ownerId), 'job-that-does-not-exist'), { kind: 'not-found' })
    } finally {
      closeObserver?.()
      releaseWatch()
      if (jobId !== undefined) jobs.kill(jobId, ownerId)
    }
  })

  await t.test('I. reconnect replaces the connection generation, fires connection/reset, and recovers the Session list', async () => {
    const generationBefore = client.connection.generation.getSnapshot()
    assert.notEqual(generationBefore, undefined)
    const reference = client.sessions.retain(SessionId(SEED_SESSION_ID), { source: 'controllerOperation' })
    await reference.ready
    const bindingBefore = reference.binding
    let resets = 0
    const unsubscribe = client.context.on('connection/reset', () => { resets += 1 })
    try {
      client.connection.reconnect()
      await waitFor('a different connection generation', () => {
        const generation = client.connection.generation.getSnapshot()
        return generation !== undefined && generation.id !== generationBefore?.id
      })
      await waitFor('the official connection/reset event to be observed', () => resets >= 1)
      await waitFor('the Session list to return to ready', () =>
        client.sessions.list.getSnapshot().phase === 'ready')
      // The retained logical Session stays usable across the reset: a fresh
      // history round-trip answers on the new generation, and the binding keeps
      // its official identity-stable object.
      assert.ok(Object.is(reference.binding, bindingBefore), 'the retained binding must stay identity-stable')
      await reference.binding.session.loadOlder()
      assert.equal(reference.binding.session.getSnapshot().openState, 'open', 'the retained Session must stay open')
    } finally {
      unsubscribe()
      reference.release()
    }
  })

  await t.test('J. the archive route answers through the production Host carrier', async () => {
    // The exporter answers from the persisted/query layer, so the known Session
    // here is one created through the official wire (controller-owned).
    const created = await client.sessions.create({ cwd: host.anchorDir })
    const response = await hostRuntime.carrier.fetch(
      `${SESSION_LOG_EXPORT_PATH}?sessionId=${String(created)}`,
      { method: 'GET' },
    )
    assert.equal(response.status, 200, 'the session exporter route must answer, not a generic 404')
    assert.match(response.headers.get('content-type') ?? '', /application\/zip/)
    await response.arrayBuffer()
  })

  await t.test('K. reverse disposal is idempotent, leaves zero owned refs/watchers, and the ordinary Host survives', async () => {
    await waitFor('all test references released', () =>
      client.sessions.retainInfo(SessionId(SEED_SESSION_ID)).getSnapshot().referenceCount === 0)

    let resetsAfterDispose = 0
    const unsubscribe = client.connection.generation.subscribe(() => { resetsAfterDispose += 1 })

    const jobControllerBefore = host.ctx.reflect.get('jobController') as { typertRemote?: unknown }
    await composed.dispose()
    await composed.dispose() // second call must be safe

    // Let any dispose-time side effect (final generation loss publication) pass,
    // then require a quiet window with the listener still attached.
    await new Promise(resolve => setTimeout(resolve, 150))
    resetsAfterDispose = 0
    await new Promise(resolve => setTimeout(resolve, 250))
    unsubscribe()
    assert.equal(resetsAfterDispose, 0, 'no listener may fire after disposal')
    assert.equal('window' in globalThis, false, 'the temporary module-loader global stays absent')

    // M3 Host additive services are removed; the existing rows survive.
    assert.equal(host.ctx.reflect.get('connection'), undefined, 'the M3 Host connection must be removed')
    assert.equal(host.ctx.reflect.get('fileUploads'), undefined, 'the real fileUploads row must be removed')
    assert.equal(host.ctx.reflect.get('settingsController'), undefined, 'the settings controller must be removed')
    assert.equal(host.ctx.reflect.get('sessionController'), undefined, 'the M3 Session controller must be removed')
    const jobControllerAfter = host.ctx.reflect.get('jobController') as { typertRemote?: unknown }
    assert.ok(
      jobControllerAfter?.typertRemote !== undefined && jobControllerAfter.typertRemote === jobControllerBefore.typertRemote,
      'the existing jobController must survive',
    )

    // The ordinary Host Context is still alive and usable.
    assert.notEqual(host.ctx.sessions.get(SessionId(SEED_SESSION_ID)), undefined, 'the ordinary Host Session store must remain active')
    assert.ok(
      host.ctx.sessions.list().some(session => String(session.id) === SEED_SESSION_ID),
      'the ordinary Host Session store must remain servable',
    )

    await host.dispose()
  })
})

// ---------------------------------------------------------------------------
// L - partial construction failure
// ---------------------------------------------------------------------------

test('a Host-side composition failure unwinds the mounted M3 fibers and leaves the ordinary Host intact', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  seedHostSession(host)
  try {
    // A foreign fileUploads double must make the real row fail loudly.
    host.ctx.provide('fileUploads', { fake: true })
    const jobControllerBefore = host.ctx.reflect.get('jobController') as { typertRemote?: unknown }
    const registryBefore = [...host.ctx.registry.keys()]
    await assert.rejects(
      (await loadRuntimeModule()).createExperimentalRemoteRuntime({
        hostContext: host.ctx,
        waitForHostPrerequisites: async () => {},
      }),
      /fileUploads/,
      'the real FileUploads row must fail against a pre-provided double',
    )
    // The earlier M3 fiber (Host connection) unwound with the failure.
    assert.equal(host.ctx.reflect.get('connection'), undefined, 'the earlier M3 fiber must unwind')
    assert.notEqual(host.ctx.reflect.get('fileUploads'), undefined, 'the fixture-owned double stays untouched')
    // P1 regression lock (plan §22 L5: "zero leaked subscriptions/fibers/
    // refs"). `ctx.plugin()` registers the fiber in its plugin runtime before
    // startup runs, so the failing FileUploads fiber is registry-owned from
    // creation and only the unwind can remove it. The pre-fix
    // `fibers.push(await plugin(...))` shape never ran `fibers.push`, leaving
    // this runtime registered on the long-lived ordinary Host forever.
    assert.equal(host.ctx.registry.has(FileUploads), false,
      'the failed FileUploads fiber must not stay registered on the ordinary Host')
    assert.deepEqual([...host.ctx.registry.keys()], registryBefore,
      'the failed composition must leave no plugin runtime behind')
    const jobControllerAfter = host.ctx.reflect.get('jobController') as { typertRemote?: unknown }
    assert.ok(
      jobControllerAfter?.typertRemote !== undefined && jobControllerAfter.typertRemote === jobControllerBefore.typertRemote,
      'the existing jobController remains',
    )
    assert.equal('window' in globalThis, false, 'no loader shim may survive the failure')
    // The ordinary Host Context remains usable.
    assert.ok(host.ctx.sessions.list().length >= 1)
  } finally {
    await host.dispose()
  }
})

test('a Client-side readiness failure unwinds the partial Client cleanly', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  try {
    const jobControllerBefore = host.ctx.reflect.get('jobController') as { typertRemote?: unknown }
    const hostRuntime = await createRemoteHostRuntime(host.ctx)
    const realJobsModule = (await loadOfficialClientModulesOnce()).jobs
    // The failing client instance is observed DIRECTLY: the wrapped carrier
    // counts every opened Remote stream, and the FIRST open fires the abort
    // synchronously - so positive wire activity is guaranteed to be observed
    // before the readiness failure, and the unwind must drain it back to
    // zero (no orphan context may keep wire activity alive).
    let openedStreams = 0
    let activeStreams = 0
    const inducedReason = new Error('induced client readiness failure')
    const closeSentinel = new Error('L2 sentinel: jobs fiber disposal failure')
    const controller = new AbortController()
    const countingCarrier = {
      ownsHost: true as const,
      fetch: hostRuntime.carrier.fetch,
      openStream: (endpoint: string, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown>) => {
        openedStreams += 1
        activeStreams += 1
        if (openedStreams === 1) controller.abort(inducedReason)
        const inner = hostRuntime.carrier.openStream(endpoint, payload, signal, uplink)
        return (async function* () {
          try {
            yield* inner
          } finally {
            activeStreams -= 1
          }
        })()
      },
    }

    // Real disposer fault injection: intercept the Cordis mount of the REAL
    // Jobs fiber and register a one-shot rejecting disposer on it. Cordis
    // contains unload-disposer failures inside `fiber.dispose()` (logged,
    // never propagated), so this injection proves the unwind tolerates a
    // real rejecting disposer without truncating the remaining cleanup.
    const originalPlugin = RegistryService.prototype.plugin as unknown as (...args: unknown[]) => Fiber & PromiseLike<Fiber>
    RegistryService.prototype.plugin = function (this: unknown, plugin: unknown, ...args: unknown[]): Fiber & PromiseLike<Fiber> {
      const fiber = originalPlugin.apply(this, [plugin, ...args])
      if (plugin === realJobsModule) {
        fiber.effect(() => () => { throw closeSentinel })
      }
      return fiber
    }

    let rejectionError: unknown
    try {
      await createRemoteClientRuntime({ carrier: countingCarrier, signal: controller.signal })
      assert.fail('the induced readiness failure must fail the Client composition')
    } catch (error) {
      rejectionError = error
    }
    RegistryService.prototype.plugin = originalPlugin

    assert.match(rejectionError instanceof Error ? rejectionError.message : String(rejectionError), /aborted/,
      'the readiness failure must surface')

    await waitFor('the failed client streams to drain to zero', () => activeStreams === 0)
    const openedAtDrain = openedStreams
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(activeStreams, 0, 'the failed instance must show a quiet window: no revived streams')
    assert.equal(openedStreams, openedAtDrain, 'the failed instance must not open new streams after drain')
    assert.equal('window' in globalThis, false, 'no loader shim may survive the failure')
    const jobControllerAfter = host.ctx.reflect.get('jobController') as { typertRemote?: unknown }
    assert.ok(
      jobControllerAfter?.typertRemote !== undefined && jobControllerAfter.typertRemote === jobControllerBefore.typertRemote,
      'the existing jobController must survive',
    )
    assert.notEqual(host.ctx.reflect.get('connection'), undefined, 'the composed Host rows stay until their own owner disposes')

    // The single-flight capture is reusable after the failure: a clean
    // composition over the same Host carrier still works, and unwinding it
    // leaves no orphan.
    const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
    await waitFor('the retry client to become ready', () =>
      client.sessions.list.getSnapshot().phase === 'ready')
    // No orphan loop: after the retry client's disposal, a live
    // connection/reset listener must stay quiet through a settle window.
    let resetsAfterDispose = 0
    const unsubscribe = client.context.on('connection/reset', () => { resetsAfterDispose += 1 })
    await client.dispose()
    await new Promise(resolve => setTimeout(resolve, 150))
    resetsAfterDispose = 0
    await new Promise(resolve => setTimeout(resolve, 250))
    unsubscribe()
    assert.equal(resetsAfterDispose, 0, 'a disposed Client may not keep a live loop')
    await hostRuntime.dispose()
    assert.equal(host.ctx.reflect.get('connection'), undefined, 'the Host runtime disposal removes its rows')
  } finally {
    await host.dispose()
  }
})

test('a Client plugin startup rejection unwinds its fiber at its frozen §16 position', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  seedHostSession(host)
  let hostRuntime: RemoteHostRuntime | undefined
  try {
    hostRuntime = await createRemoteHostRuntime(host.ctx)
    const modules = await loadOfficialClientModulesOnce()
    const induced = new Error('induced client plugin startup failure')

    // §16 disposes the Client rows in reverse acquisition (Jobs -> Session ->
    // fileUpload -> contributions -> Gateway -> Connection -> Typert -> root).
    // A fiber whose startup rejects must still unwind at its own position.
    // Cordis reports every plugin mount/teardown as `internal/plugin`; a
    // disposed fiber has already dropped its uid. Under the previous
    // assign-after-await shape the failed Jobs fiber had no stage variable and
    // was swept LAST by the Client root disposal instead.
    let clientRoot: Context | undefined
    const disposed: Fiber[] = []
    let failedFiber: Fiber | undefined
    const originalPlugin = RegistryService.prototype.plugin as unknown as (...args: unknown[]) => Fiber & PromiseLike<Fiber>
    RegistryService.prototype.plugin = function (this: { ctx: Context }, plugin: unknown, ...args: unknown[]) {
      if (clientRoot === undefined) {
        clientRoot = this.ctx
        // Cordis types do not declare the internal lifecycle event.
        ;(clientRoot as unknown as { on(name: string, listener: (fiber: Fiber) => void): void })
          .on('internal/plugin', fiber => { if (fiber.uid === null) disposed.push(fiber) })
      }
      const poison = plugin === modules.jobs
      const fiber = originalPlugin.apply(this, [poison ? { apply() { throw induced } } : plugin, ...args])
      if (poison) failedFiber = Object.getPrototypeOf(fiber) as Fiber
      return fiber
    }
    let rejected = false
    let rejection: unknown
    try {
      await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
    } catch (error) {
      rejected = true
      rejection = error
    } finally {
      RegistryService.prototype.plugin = originalPlugin
    }

    assert.equal(rejected, true, 'the induced client plugin startup failure must fail the Client composition')
    assert.equal(rejection, induced, 'the original startup error must surface')
    assert.notEqual(failedFiber, undefined, 'the failing Jobs fiber must have been created')
    assert.equal(disposed[0], failedFiber,
      'the failed fiber must unwind at its §16 position, not be swept last by the Client root')
    assert.equal(failedFiber?.uid, null, 'the failed fiber must be disposed')
    assert.equal('window' in globalThis, false, 'no loader shim may survive the failure')
  } finally {
    await hostRuntime?.dispose()
    await host.dispose()
  }
})

test('an aborted lifecycle signal outranks the already-ready readiness fast path', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  seedHostSession(host)
  let hostRuntime: RemoteHostRuntime | undefined
  try {
    hostRuntime = await createRemoteHostRuntime(host.ctx)
    const modules = await loadOfficialClientModulesOnce()
    const controller = new AbortController()
    const induced = new Error('lifecycle cancelled after readiness')
    let clientRoot: Context | undefined
    const originalPlugin = RegistryService.prototype.plugin as unknown as (...args: unknown[]) => Fiber & PromiseLike<Fiber>
    RegistryService.prototype.plugin = function (this: { ctx: Context }, plugin: unknown, ...args: unknown[]) {
      if (clientRoot === undefined) clientRoot = this.ctx
      // Jobs is the LAST mount, so its startup is the final chance to cancel
      // before `waitForInitialReadiness`. Wait until readiness is genuinely
      // satisfied (a defined generation AND a ready list), then abort: the
      // fast path then sees already-ready AND already-aborted in one instant.
      if (plugin === modules.jobs) {
        const root = clientRoot
        return originalPlugin.apply(this, [{ async apply() {
          const connection = root.get('connection') as unknown as { generation: { getSnapshot(): unknown } }
          const sessions = root.get('sessions') as unknown as { list: { getSnapshot(): { phase: string } } }
          const ready = (): boolean =>
            connection.generation.getSnapshot() !== undefined
            && sessions.list.getSnapshot().phase === 'ready'
          const deadline = Date.now() + 15_000
          while (!ready()) {
            if (Date.now() > deadline) throw new Error('L4: readiness never landed')
            await new Promise(resolve => setTimeout(resolve, 5))
          }
          controller.abort(induced)
        } }, ...args])
      }
      return originalPlugin.apply(this, [plugin, ...args])
    }
    let client: RemoteClientRuntime | undefined
    let rejected = false
    let rejection: unknown
    try {
      client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier, signal: controller.signal })
    } catch (error) {
      rejected = true
      rejection = error
    } finally {
      RegistryService.prototype.plugin = originalPlugin
    }
    // A wrongly-ready composition would otherwise leave a live Client loop.
    if (client !== undefined) await client.dispose()

    assert.equal(rejected, true, 'a cancelled lifecycle must not be reported as a ready composition')
    assert.match(rejection instanceof Error ? rejection.message : String(rejection), /aborted/,
      'the abort must surface even though readiness was already satisfied')
    assert.equal('window' in globalThis, false, 'no loader shim may survive the failure')
  } finally {
    await hostRuntime?.dispose()
    await host.dispose()
  }
})


// M - mergeCause + legacy-settings boundary
// ---------------------------------------------------------------------------

test('M. mergeCause preserves an existing cause and aggregates secondaries', () => {
  // No existing cause: the secondary becomes the cause directly.
  const plain = new Error('plain')
  mergeCause(plain, 'secondary-a')
  assert.equal(plain.cause, 'secondary-a')

  // An existing cause is preserved next to the new secondary.
  const withCause = new Error('primary', { cause: 'original-reason' })
  mergeCause(withCause, 'secondary-b')
  assert.ok(withCause.cause instanceof AggregateError)
  assert.deepEqual((withCause.cause as AggregateError).errors, ['original-reason', 'secondary-b'])

  // A undefined secondary is a no-op.
  const untouched = new Error('untouched')
  mergeCause(untouched, undefined)
  assert.equal(untouched.cause, undefined)
})

test('the Client composition never crosses the Host legacy-settings boundary', () => {
  // Only Host bootstrap owns the legacy settings migration (plan §23): the
  // Client composition must not import the migration, read `profileContext`,
  // or open `$DSH_HOME/settings.yaml(.imported)`. The scan is deliberately
  // textual (the temp-hygiene-gate convention): it cannot be evaded by
  // aliasing or re-export because the token itself is banned. The runtime
  // half of the proof is the whole suite above, which composes, connects,
  // lists and disposes under the runner's contained temp DSH_HOME.
  const clientRuntimeDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'app', 'remote')
  const m3CarrierDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'support', 'm3-inprocess')
  // The Host-side composition is the retired in-process carrier now, so its
  // token scan follows it into the test-only module.
  for (const file of ['client-runtime.ts', 'runtime.ts', 'application-stage.ts', 'application-runtime.ts']) {
    const source = readFileSync(join(clientRuntimeDir, file), 'utf8')
    assert.doesNotMatch(source, /legacy-settings-migration/, `${file} must not import the legacy settings migration`)
    assert.doesNotMatch(source, /profileContext/, `${file} must not read profileContext`)
    assert.doesNotMatch(source, /settings\.yaml/, `${file} must not open \$DSH_HOME/settings.yaml(.imported)`)
    assert.doesNotMatch(source, /\$DSH_HOME/, `${file} must not read \$DSH_HOME`)
  }
  for (const file of ['host-runtime.ts', 'client-runtime.ts', 'runtime.ts', 'application-runtime.ts']) {
    const source = readFileSync(join(m3CarrierDir, file), 'utf8')
    assert.doesNotMatch(source, /legacy-settings-migration/, `${file} must not import the legacy settings migration`)
    assert.doesNotMatch(source, /profileContext/, `${file} must not read profileContext`)
    assert.doesNotMatch(source, /settings\.yaml/, `${file} must not open $DSH_HOME/settings.yaml(.imported)`)
    assert.doesNotMatch(source, /\$DSH_HOME/, `${file} must not read $DSH_HOME`)
  }
})

// ---------------------------------------------------------------------------
// M3 - disposeRemoteContributions: per-step isolation, non-truncating
// ---------------------------------------------------------------------------

test('disposeRemoteContributions isolates failures and runs every disposer in reverse', async () => {
  const executionOrder: string[] = []
  const sentinel = new Error('contribution disposal failure')
  const errors = await disposeRemoteContributions([
    async () => { executionOrder.push('first') },
    async () => { executionOrder.push('second'); throw sentinel },
    async () => { executionOrder.push('third') },
  ])
  // Reverse order: third → second (rejects, collected) → first.
  assert.deepEqual(executionOrder, ['third', 'second', 'first'],
    'all disposers must run in reverse encounter order despite the failure')
  assert.equal(errors.length, 1, 'exactly one disposal failure must be collected')
  assert.equal(errors[0], sentinel)
})

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PEER - the canonical owner Peer on both carrier paths (0.2.1-rc.2 L5 gate)
// ---------------------------------------------------------------------------

/**
 * One test-only non-owner principal kind. The augmentation targets the
 * DECLARING module (`.../types`): the package root only re-exports
 * `PrincipalMap`, and a module augmentation must merge with the declaration
 * itself. Nothing in production declares this kind — it exists only to prove
 * that the official Gateway decides by the Peer it was given.
 */
declare module '@deepseek-ai/dsh-typert-protocol/types' {
  interface PrincipalMap {
    'test-guest': { readonly kind: 'test-guest'; readonly guest: string }
  }
}

/** The fixed private base URL the in-process carrier constructs Requests on;
 * only the pathname matters to the shared Fetch handler. */
const IN_PROCESS_BASE = 'http://dsh-pi-tui-remote.in-process'

/** One unary Remote request envelope for the shared `/api` channel. */
function unaryRemoteRequest(endpoint: string, rpcId: string, args: Record<string, unknown> = {}): Request {
  return new Request(`${IN_PROCESS_BASE}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // The Gateway's unary payload is the decoded `RemoteRequest`: exactly one
    // plain-object `args` field (the reserved empty `session/list` request).
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
  })
}

type UnaryEnvelope = { readonly result: { readonly ok: boolean; readonly error?: { readonly code?: string } } }

// ---------------------------------------------------------------------------
// WORKSPACE - the official generated `workspace` Remote namespace
// ---------------------------------------------------------------------------

/** One Workspace projection as the Host Controller returns it (only the fields the suite reads). */
interface WorkspaceRowLike {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

/** One `workspace/follow` frame, structurally. */
interface WorkspaceFrameLike {
  readonly type: string
  readonly value?: {
    readonly items?: readonly WorkspaceRowLike[]
    readonly archivedSessionIds?: readonly string[]
    readonly pinnedSessionIds?: readonly string[]
  }
  readonly workspace?: WorkspaceRowLike
}

/** The generated `workspace` namespace as the Client exposes it. */
interface WorkspaceNamespaceLike {
  create(request: { readonly path: string }): Promise<{
    readonly ok: boolean
    readonly value?: { readonly workspace?: WorkspaceRowLike; readonly created?: boolean }
    readonly error?: { readonly code?: string }
  }>
  follow(signal?: AbortSignal): {
    [Symbol.asyncIterator](): AsyncIterator<WorkspaceFrameLike>
    dispose(): void
  }
}

/** Bounded test-local wait for one Workspace frame; a stall is a failure. */
async function nextWorkspaceFrame(
  iterator: AsyncIterator<WorkspaceFrameLike>,
  label: string,
  timeoutMs = 20_000,
): Promise<WorkspaceFrameLike> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(`timed out waiting for ${label}`)) }, timeoutMs)
  })
  try {
    const next = await Promise.race([iterator.next(), timeout])
    if (next.done === true) throw new Error(`the Workspace stream ended before ${label}`)
    return next.value
  } finally {
    clearTimeout(timer)
  }
}

/** Await the authoritative `upsert` for one Workspace, letting other frames interleave. */
async function waitForWorkspaceUpsert(
  iterator: AsyncIterator<WorkspaceFrameLike>,
  workspaceId: string,
): Promise<WorkspaceRowLike> {
  for (let frames = 0; frames < 64; frames += 1) {
    const frame = await nextWorkspaceFrame(iterator, `the "${workspaceId}" upsert`)
    if (frame.type === 'upsert' && frame.workspace?.workspaceId === workspaceId) return frame.workspace
  }
  throw new Error(`the Workspace stream never upserted "${workspaceId}"`)
}

test('WS1-TABLE. the frozen /remote tables agree by package identity and the Client plugin allowlist stays six', () => {
  assert.equal(OFFICIAL_CLIENT_BUNDLES.length, 6,
    'the official Client plugin allowlist must stay exactly six bundles')
  assert.equal(REMOTE_CONTRIBUTION_SPECIFIERS.length, REMOTE_CONTRIBUTIONS.length,
    'the statically imported and installed-anchor tables must have the same length')
  const packages = REMOTE_CONTRIBUTIONS.map(contribution => contribution.package)
  assert.equal(new Set(packages).size, packages.length,
    'each official generated Remote package must be mounted once')
  assert.deepEqual(
    packages,
    REMOTE_CONTRIBUTION_SPECIFIERS.map(specifier => specifier.replace(/\/remote$/u, '')),
    'both tables must name the same packages in the same frozen order',
  )
  const pluginManagerIndex = packages.indexOf('@deepseek-ai/dsh-plugin-manager')
  const mcpManagerIndex = packages.indexOf('@deepseek-ai/dsh-mcp-manager')
  assert.ok(pluginManagerIndex >= 0 && mcpManagerIndex === pluginManagerIndex + 1,
    'FR3: the generated mcpManager namespace follows Plugin Manager in the frozen /remote order')
  const settingsIndex = packages.indexOf('@deepseek-ai/dsh-api-settings-controller')
  const accountIndex = packages.indexOf('@deepseek-ai/dsh-deepseek-account')
  assert.ok(settingsIndex >= 0 && accountIndex === settingsIndex + 1,
    'the generated Account namespace follows Settings in the /remote contribution order')
  const workspaceIndex = packages.indexOf('@deepseek-ai/dsh-api-workspace-controller')
  const scheduleIndex = packages.indexOf('@deepseek-ai/dsh-schedule')
  assert.ok(workspaceIndex >= 0 && scheduleIndex > workspaceIndex,
    'the generated Workspace and Schedule capabilities keep their dependency order')
  assert.equal(OFFICIAL_CLIENT_BUNDLES.some(bundle => /workspace-controller|deepseek-account/u.test(bundle.specifier)), false,
    'Workspace and Account owners are /remote descriptors, never extra Client plugins')
})

test('WORKSPACE. the official workspace namespace creates and follows the Host Workspace registry', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  const composed = await (await loadRuntimeModule()).createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  // Deferred on the SAME lifecycle as the fixture, so this runtime is disposed
  // BEFORE the fixture's Host Context: the lifecycle runs disposers in reverse
  // registration order, and the fixture's own disposer was registered first.
  life.defer(() => composed.dispose())
  const remote = (composed.client.remote as unknown as { readonly workspace?: WorkspaceNamespaceLike }).workspace
  assert.ok(remote !== undefined, 'the Client must mount the generated official `workspace` namespace')
  // The mounted namespace is exactly the GENERATED surface: no Client-side
  // Workspace store, cache or list API exists beside the Host stream.
  for (const method of [
    'create', 'rename', 'delete', 'follow', 'initializeDefault', 'insertBefore',
    'insertSessionBefore', 'archiveSession', 'unarchiveSession', 'pinSession', 'unpinSession',
  ]) {
    assert.equal(typeof (remote as unknown as Record<string, unknown>)[method], 'function',
      `the generated namespace must expose "${method}"`)
  }
  for (const absent of ['list', 'store', 'state', 'getSnapshot']) {
    assert.equal(absent in (remote as unknown as Record<string, unknown>), false,
      `the Client must not keep a local Workspace "${absent}" beside the Host authority`)
  }

  const registry = host.ctx.workspaceRegistry
  assert.deepEqual(registry.list(), [], 'the isolated Host starts with no Workspace record')
  const target = join(host.workRoot, 'workspace-target')
  mkdirSync(target)
  const canonical = realpathSync(target)
  let createdId = ''

  await t.test('follow opens with the authoritative Host baseline before any mutation', async () => {
    const stream = remote.follow()
    const iterator = stream[Symbol.asyncIterator]()
    try {
      const opening = await nextWorkspaceFrame(iterator, 'the Workspace baseline')
      assert.equal(opening.type, 'baseline')
      assert.deepEqual(opening.value?.items, [], 'the baseline is the Host registry, not a Client default')
      assert.deepEqual(opening.value?.archivedSessionIds, [])
      assert.deepEqual(opening.value?.pinnedSessionIds, [])
    } finally {
      stream.dispose()
      assert.equal((await iterator.next()).done, true, 'a disposed stream must end instead of idling')
    }
  })

  await t.test('create records a REAL Host Workspace and the live stream upserts it', async () => {
    const stream = remote.follow()
    const iterator = stream[Symbol.asyncIterator]()
    try {
      const opening = await nextWorkspaceFrame(iterator, 'the Workspace baseline')
      assert.equal(opening.type, 'baseline')
      const result = await remote.create({ path: target })
      assert.equal(result.ok, true, `workspace/create must be served by the Host: ${JSON.stringify(result)}`)
      assert.equal(result.value?.created, true, 'the first create must report created=true')
      const created = result.value?.workspace
      assert.ok(created !== undefined, 'workspace/create must return the Workspace projection')
      createdId = created.workspaceId
      assert.notEqual(createdId, '', 'the Host must assign a Workspace identity')
      assert.equal(created.path, canonical, 'the returned path is the Host canonical directory path')
      assert.deepEqual(created.sessionIds, [], 'a fresh directory accounts for no Session')
      // The Host registry — never the Client — owns the identity and the path.
      const registered = registry.list().find(candidate => String(candidate.id) === createdId)
      assert.ok(registered !== undefined, 'the Host registry must own the Workspace id the Client received')
      assert.equal(registered.path, canonical)
      const upserted = await waitForWorkspaceUpsert(iterator, createdId)
      assert.equal(upserted.path, created.path, 'the upsert frame must carry the same canonical path')
      assert.deepEqual(upserted.sessionIds, created.sessionIds)
    } finally {
      stream.dispose()
    }
  })

  await t.test('the same directory is idempotent and a symlink to it reuses the identity', async () => {
    assert.notEqual(createdId, '', 'the previous case must have created the Workspace')
    const repeated = await remote.create({ path: target })
    assert.equal(repeated.ok, true)
    assert.equal(repeated.value?.created, false, 'an existing directory must resolve instead of creating')
    assert.equal(repeated.value?.workspace?.workspaceId, createdId, 'the repeated create must return the same id')
    const link = join(host.workRoot, 'workspace-target-link')
    symlinkSync(target, link, 'dir')
    const viaLink = await remote.create({ path: link })
    assert.equal(viaLink.ok, true)
    assert.equal(viaLink.value?.created, false, 'a symlink to an existing Workspace must resolve it')
    assert.equal(viaLink.value?.workspace?.workspaceId, createdId, 'the symlink must reuse the canonical identity')
    assert.equal(viaLink.value?.workspace?.path, canonical, 'the symlink must resolve to the canonical path')
    assert.equal(registry.list().length, 1, 'the Host registry must hold exactly one Workspace')
  })

  await t.test('relative and non-existent paths are refused without a local correction or a Host mutation', async () => {
    const before = registry.list().length
    for (const path of ['relative/workspace', join(host.workRoot, 'workspace-does-not-exist')]) {
      const result = await remote.create({ path })
      assert.equal(result.ok, false, `workspace/create(${JSON.stringify(path)}) must fail`)
      assert.equal(result.error?.code, 'workspace/invalid-path',
        `workspace/create(${JSON.stringify(path)}) must report the official invalid-path code`)
    }
    assert.equal(registry.list().length, before, 'a refused path must never mutate the Host registry')
  })

  await t.test('a no-policy guest Peer cannot mutate the registry while the owner can', async () => {
    const connection = host.ctx.connection
    const shared = connection.createSharedFetchHandler('/api')
    const guest = connection.createPeer({ principal: { kind: 'test-guest', guest: 'workspace' } })
    try {
      const envelope = await (await shared.fetch(
        unaryRemoteRequest('workspace/create', 'm5-ws1-guest', { request: { path: target } }),
        guest,
      )).json() as UnaryEnvelope
      assert.equal(envelope.result.ok, false, 'a guest Peer must not reach a Workspace mutation')
      assert.equal(envelope.result.error?.code, 'remote-access/denied',
        'the refusal must be the official authorization code, not a business error')
    } finally {
      await guest.dispose()
    }
    // Owner positive control on the SAME carrier and the SAME payload: the
    // refusal above is authorization, not a malformed request.
    const ownerEnvelope = await (await shared.fetch(
      unaryRemoteRequest('workspace/create', 'm5-ws1-owner', { request: { path: target } }),
      connection.browserPeer,
    )).json() as UnaryEnvelope
    assert.equal(ownerEnvelope.result.ok, true, 'the owner Peer must be admitted for the identical request')
    assert.equal(registry.list().length, 1, 'the guest attempt must not have added a second Workspace')
  })

  await t.test('a no-policy guest Peer cannot READ the Workspace registry through follow', async () => {
    // Read-side control on the Host Gateway's OWN wire-stream entry (the same
    // `wireStream.open` the production carriers call): an owner Workspace
    // exists, so a visibility regression would deliver it to the guest and the
    // official `remote-access` policy must instead refuse the generation.
    assert.notEqual(createdId, '', 'the owner Workspace must exist for the visibility control')
    const connection = host.ctx.connection
    const wireStream = host.ctx.typertGateway.wireStream as unknown as {
      open(
        endpoint: string,
        payload: unknown,
        uplink: AsyncIterable<unknown>,
        peer: unknown,
        signal: AbortSignal,
      ): Promise<AsyncIterable<unknown>>
    }
    const emptyUplink = async function* (): AsyncGenerator<unknown> {}
    const guest = connection.createPeer({ principal: { kind: 'test-guest', guest: 'workspace-follow' } })
    const controller = new AbortController()
    try {
      let delivered: unknown
      let failure: unknown
      try {
        const stream = await wireStream.open(
          'workspace/follow',
          { args: {} },
          emptyUplink(),
          guest,
          controller.signal,
        )
        const iterator = stream[Symbol.asyncIterator]()
        const first = await iterator.next()
        delivered = first.done === true ? undefined : first.value
        await iterator.return?.(undefined)
      } catch (error) {
        failure = error
      }
      assert.equal(delivered, undefined, 'a no-policy guest must never receive a Workspace baseline')
      assert.ok(failure instanceof Error, 'the Workspace stream must be refused, not silently idle')
      assert.equal((failure as { code?: unknown }).code, 'remote-access/denied',
        'the stream refusal must be the official authorization code, not a business or carrier error')
      const refusal = `${(failure as Error).message} ${JSON.stringify(
        Object.getOwnPropertyNames(failure).map(name => [name, (failure as unknown as Record<string, unknown>)[name]]),
      )}`
      assert.equal(refusal.includes(createdId), false,
        'the refusal must not leak the owner Workspace identity')
      assert.equal(refusal.includes(canonical), false,
        'the refusal must not leak the owner Workspace path')
    } finally {
      controller.abort()
      await guest.dispose()
    }
    // Owner positive control on the SAME seam: the identical endpoint yields a
    // Host baseline that carries the owner Workspace, so the refusal above is
    // authorization rather than a broken stream entry.
    const ownerController = new AbortController()
    try {
      const stream = await wireStream.open(
        'workspace/follow',
        { args: {} },
        emptyUplink(),
        connection.browserPeer,
        ownerController.signal,
      )
      const iterator = stream[Symbol.asyncIterator]()
      const opening = await iterator.next()
      assert.equal(opening.done, false, 'the owner baseline stream ended before its baseline')
      const frame = opening.value as { readonly type?: string; readonly value?: { readonly items?: readonly { readonly workspaceId?: string }[] } }
      assert.equal(frame.type, 'baseline')
      assert.deepEqual((frame.value?.items ?? []).map(item => item.workspaceId), [createdId],
        'the owner baseline must carry the owner Workspace')
      await iterator.return?.(undefined)
    } finally {
      ownerController.abort()
    }
  })

  await t.test('an ordinary Remote create names the Host WorkspaceId and attaches the Session', async () => {
    const allocation = createSessionAllocationClient({
      remote: composed.client.remote.piTuiSessionAllocation,
      generation: composed.client.connection.generation,
    })
    t.after(() => allocation.dispose())
    const lifecycle = new RemoteSessionLifecycle(
      composed.client.sessions,
      composed.client.connection.generation,
      remote as never,
      composed.client.remote.session as never,
      allocation,
    )
    // Pre-selection resolves the EXISTING Host Workspace by its canonical path.
    const resolved = await lifecycle.resolveWorkspace({ kind: 'host-path', path: target })
    assert.deepEqual(resolved, { workspaceId: createdId, path: canonical },
      'the pre-selection must resolve the Host Workspace, never re-create it')
    assert.equal(registry.list().length, 1, 'the pre-selection must not add a second Workspace')

    const requested = 'session-ws2-workspace-create'
    const created = await lifecycle.create({ sessionId: requested, workspaceId: resolved.workspaceId })
    assert.equal(created.ownership, 'current', `WS2 create ownership: ${created.ownership}/${created.outcome.kind}`)
    assert.equal(created.outcome.kind, 'created', `WS2 create failed: ${created.ownership}/${created.outcome.kind}`)
    if (created.outcome.kind !== 'created') return
    const published = created.outcome.handle.session.id
    const hostSession = host.ctx.sessions.get(SessionId(published))
    assert.ok(hostSession !== undefined, 'the Host must own the created Session')
    assert.equal(hostSession.header.cwd, canonical,
      'the durable Host header cwd must be the Workspace canonical path (never a Client cwd)')
    const row = registry.list().find(candidate => String(candidate.id) === createdId)
    assert.ok(row !== undefined, 'the Host registry must still own the Workspace')
    assert.ok([...row.sessionIds].map(String).includes(published),
      'the published Session must be attached to the Host Workspace')

    // The source-Session route reads the OFFICIAL membership, not a status cwd.
    const viaSource = await lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: published })
    assert.deepEqual(viaSource, { workspaceId: createdId, path: canonical })

    // An unknown WorkspaceId is refused at preflight with ZERO Session dispatch
    // and, once dispatched, is a single proven Host refusal (never a cwd retry).
    const preflight = await lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'workspace-does-not-exist' })
      .then(() => undefined, (error: unknown) => error)
    assert.ok(preflight instanceof WorkspaceSelectionError)
    assert.equal(preflight.kind, 'refused')
    assert.equal(preflight.code, 'workspace/not-found')
    const refused = await lifecycle.create({ sessionId: 'session-ws2-unknown-workspace', workspaceId: 'workspace-does-not-exist' })
    assert.equal(refused.outcome.kind, 'rejected', `WS2 unknown Workspace must refuse: ${refused.ownership}/${refused.outcome.kind}`)
    if (refused.outcome.kind === 'rejected') assert.equal(refused.outcome.error.code, 'workspace/not-found')
    assert.equal(host.ctx.sessions.get(SessionId('session-ws2-unknown-workspace')), undefined,
      'a refused create publishes no Host Session')
    created.outcome.handle.client?.release()
  })

  await t.test('dispose ends the iterator and a new stream restores the complete Host baseline', async () => {
    assert.notEqual(createdId, '', 'the Host Workspace must exist for the baseline proof')
    const first = remote.follow()
    const firstIterator = first[Symbol.asyncIterator]()
    assert.equal((await nextWorkspaceFrame(firstIterator, 'the first baseline')).type, 'baseline')
    first.dispose()
    assert.equal((await firstIterator.next()).done, true,
      'a disposed stream must not keep delivering frames to its old iterator')
    const second = remote.follow()
    const secondIterator = second[Symbol.asyncIterator]()
    try {
      const restored = await nextWorkspaceFrame(secondIterator, 'the replacement baseline')
      assert.equal(restored.type, 'baseline', 'a new generation must start from a baseline, never a delta')
      assert.deepEqual((restored.value?.items ?? []).map(item => item.workspaceId), [createdId],
        'the replacement baseline must carry the Host Workspace the first generation created')
      assert.equal(restored.value?.items?.[0]?.path, canonical)
    } finally {
      second.dispose()
    }
  })
})

test('PEER. the carrier speaks for the Host Connection owner Peer on Fetch and Stream, with guest and disposed controls', async (t) => {
  const life = testLifecycle(t)
  const host = await createHostFixture(life)
  seedHostSession(host)
  const gateway = host.ctx.typertGateway

  // Observation happens INSIDE the real official carriers: the shared Fetch
  // entry the Host Connection serves, and the Gateway's own `wireStream.open`
  // (its public handler). Both production functions are saved UNBOUND and
  // restored with their original identity — nothing is re-implemented, bound,
  // or stubbed. The Fetch entry is observed on the PROTOTYPE because the
  // carrier captures its handler during composition (the Host Connection
  // service itself is mounted by the Host runtime, not by this fixture).
  const originalCreateSharedFetchHandler = HostConnectionService.prototype.createSharedFetchHandler
  const fetchObservations: Array<{ readonly peer: unknown; readonly path: string }> = []
  HostConnectionService.prototype.createSharedFetchHandler = function (channel: '/api') {
    const shared = originalCreateSharedFetchHandler.call(this, channel)
    return {
      ...shared,
      async fetch(request: Request, peer: never): Promise<Response> {
        fetchObservations.push({ peer, path: new URL(request.url).pathname })
        return shared.fetch(request, peer)
      },
    }
  }
  const wireStream = gateway.wireStream as unknown as {
    open: (
      endpoint: string,
      payload: unknown,
      uplink: AsyncIterable<unknown>,
      peer: unknown,
      signal: AbortSignal,
    ) => Promise<AsyncIterable<unknown>>
  }
  const originalOpen = wireStream.open
  const streamObservations: Array<{ readonly peer: unknown; readonly endpoint: string }> = []
  wireStream.open = function (endpoint, payload, uplink, peer, signal) {
    streamObservations.push({ peer, endpoint })
    return originalOpen.call(wireStream, endpoint, payload, uplink, peer, signal)
  }
  const restoreFetchObservation = (): void => {
    HostConnectionService.prototype.createSharedFetchHandler = originalCreateSharedFetchHandler
  }
  const restoreObservation = (): void => {
    restoreFetchObservation()
    wireStream.open = originalOpen
  }
  // Registered BEFORE the composition: a throwing composition must not leave
  // the prototype patch behind for the next test in this process (the cleanup
  // for the composed runtime is registered only once it exists).
  t.after(() => { restoreObservation() })

  const composed = await (await loadRuntimeModule()).createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  const client = composed.client
  const connection = host.ctx.connection
  t.after(async () => {
    await composed.dispose()
    await host.dispose()
  })

  await t.test('the real unary Fetch carrier passes the exact Host Connection owner Peer', () => {
    assert.ok(fetchObservations.length > 0, 'runtime readiness must have issued at least one real unary call through the carrier')
    for (const observation of fetchObservations) {
      assert.ok(Object.is(observation.peer, connection.browserPeer),
        'the unary Fetch path must speak for HostConnectionService.browserPeer')
      assert.ok(observation.path.startsWith('/api/'),
        `every carrier Fetch call reaches the shared /api channel (observed ${observation.path})`)
    }
  })

  await t.test('the real Gateway stream carrier passes the SAME owner Peer and opens a real logical stream', async () => {
    const reference = client.sessions.retain(SessionId(SEED_SESSION_ID), { source: 'controllerOperation' })
    try {
      await reference.ready
      await waitFor('the Gateway to open a logical stream for the retained Session', () => streamObservations.length > 0)
    } finally {
      reference.release()
    }
    assert.ok(Object.is(streamObservations[0].peer, connection.browserPeer),
      'the Gateway must receive the identical browserPeer object on the stream path')
    const distinctPeers = new Set(streamObservations.map(observation => observation.peer))
    assert.equal(distinctPeers.size, 1, 'Fetch and Stream must share ONE Peer, never a per-path copy')
    assert.ok(streamObservations.every(observation => Object.is(observation.peer, connection.browserPeer)),
      'every logical stream must speak for browserPeer')
  })

  await t.test('the same official Gateway admits the owner and refuses a no-policy guest for the IDENTICAL request', async () => {
    restoreFetchObservation()
    const shared = connection.createSharedFetchHandler('/api')
    const ownerEnvelope = await (await shared.fetch(unaryRemoteRequest('session/list', 'm3-peer-owner'), connection.browserPeer))
      .json() as UnaryEnvelope
    assert.equal(ownerEnvelope.result.ok, true, `the owner Peer must be admitted by the official Gateway: ${JSON.stringify(ownerEnvelope)}`)

    const guest = connection.createPeer({ principal: { kind: 'test-guest', guest: 'negative' } })
    try {
      const guestEnvelope = await (await shared.fetch(unaryRemoteRequest('session/list', 'm3-peer-guest'), guest))
        .json() as UnaryEnvelope
      assert.equal(guestEnvelope.result.ok, false, 'a guest Peer without a policy must be refused')
      assert.equal(guestEnvelope.result.error?.code, 'remote-access/denied',
        'the refusal must be the official access-denied code')
    } finally {
      // Only the Peer THIS test created is disposed — never `browserPeer`.
      await guest.dispose()
    }
  })

  await t.test('a disposed Peer is refused by the Gateway, and the owner Peer dies with the Connection fiber', async () => {
    const disposedGuest = connection.createPeer({ principal: { kind: 'test-guest', guest: 'disposed' } })
    await disposedGuest.dispose()
    const shared = connection.createSharedFetchHandler('/api')
    const envelope = await (await shared.fetch(unaryRemoteRequest('session/list', 'm3-peer-disposed'), disposedGuest))
      .json() as UnaryEnvelope
    assert.equal(envelope.result.ok, false, 'a disposed Peer must not complete a new request')
    assert.equal(envelope.result.error?.code, 'gateway/peer-disposed',
      'the official Gateway owns the disposal refusal')

    await composed.dispose()
    assert.equal(connection.browserPeer.signal.aborted, true,
      'the owner Peer lifetime is the Host Connection fiber: disposing the runtime must abort it')
  })
})
