/**
 * M3-3A same-Host integration smoke: the closed semantic bundle over a REAL
 * Host Context → the M3-1 in-process carrier → a real official Client
 * Context → the M3-3A adapters (`createRemoteM3ASemantics`). No fake Remote
 * unit wiring and no production TUI Remote backend; Host-side abstract
 * capability seams (the llm adapter, the skills registry, the file-reference
 * provider) use the same fixture stand-ins as the M3-1 L5 suite.
 *
 * Covered probes (plan §16): P1 Session list/read · P2 contextPressure
 * projection · P3 modelCatalog grouped directory · P4 llm/discoverModels ·
 * P5 skills/list · P6 Session-scoped `@` discovery (the private
 * piTuiFileReferences augmentation, TS8-HF1) · P7
 * PresentationReader.loadThrough · P8 turnOutline projection · P9 retained
 * child Session projection read · P10 reconnect/generation replacement ·
 * P11 rc.2 Question wire surfaces (the live forwarded request, the
 * `attachWait` claim, the non-cancelling timeout, the late-answer mapping).
 *
 * @module @xmoon76/dsh-pi-tui/remote-semantics-smoke.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { Context, symbols, type Fiber } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { SESSION_LOG_FILENAME, formatSessionMarkdown, sessionLogZipFilename } from '@deepseek-ai/dsh-session-log-export'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { loadProfileDirectory, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { unzipEntries } from '../support/zip-entries.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { TuiApp, type OwnedRunner } from '../../src/tui-app.ts'
import type { TuiCommandRunner } from '../../src/commands.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import type { WebProviderSettings } from '../../src/runtime/config-port.ts'

/** ONE real readable capture; every Web write is bound to the observation the
 *  caller captured, never to a fresher revision. */
async function captureOf(source: { read(): Promise<WebProviderSettings | undefined> }): Promise<WebProviderSettings> {
  const capture = await source.read()
  assert.ok(capture !== undefined, 'the assembled Host must produce a readable Web capture')
  return capture
}

function webCaptureOf(config: { web: { read(): Promise<WebProviderSettings | undefined> } }): Promise<WebProviderSettings> {
  return captureOf(config.web)
}

function withoutWebAuthority(read: WebProviderSettings | undefined): Omit<WebProviderSettings, 'authority'> | undefined {
  if (read === undefined) return undefined
  const { authority: _authority, ...rest } = read
  return rest
}
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import JobController from '@deepseek-ai/dsh-api-job-controller'
import { CredentialProvider, credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { mountWorkspaceFileService } from '../support/remote-application-fixture.ts'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { SqliteSessionQueryEngine } from '@deepseek-ai/dsh-session-query-sqlite'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import WebSocket, { type RawData } from 'ws'
import { z } from 'zod'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import AgentTeamService from '@deepseek-ai/dsh-agent-team'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import {
  createUserMessage,
  LlmAdapter,
  MessageId,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as toolTodo from '@deepseek-ai/dsh-tool-todo'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as piTuiHostRuntimeOwner from '../../src/app/host/pi-tui-host-runtime-owner.ts'
import { PreferencesConfig as CanonicalPreferencesConfig } from '../../src/app/config/schema.ts'
import * as performanceHost from '../../src/app/host/performance-host.ts'
import { createExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import type { ExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { createRemoteM3ASemantics, type RemoteM3ASemantics } from '../../src/app/remote/m3a-semantics.ts'
import type { PreparedFile } from '../../src/runtime/prepared-prompt.ts'
import { createRemoteBackendRuntime } from '../../src/app/remote/runtime.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import { RemoteTeamModePort } from '../../src/runtime/remote/team-mode-remote.ts'
import { acquireMainSurfaceReference, type MainSurfaceReference } from '../../src/runtime/remote/session-reference.ts'
import { contextPressureOccupancy } from '../../src/runtime/session-reader-port.ts'
import { DirectConfigPort, DirectWebProviderConfig } from '../../src/runtime/direct/config-direct.ts'
import { DirectTuiSettings, type SettingsFormsLike, type TuiConfigRefs } from '../../src/runtime/direct/tui-settings-direct.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { unconfiguredPolicyObservation } from '../support/session-policy-fake.ts'

const require = createRequire(import.meta.url)
const PRESET = 'm3a-smoke-preset'
const MAIN = 'm3a-main'
const CHILD = 'm3a-child'
const BARE = 'm3a-bare'
/**
 * The bound on a settlement wait.
 *
 * It is a DEADLINE, not the expected duration: the settlement is observed,
 * not waited for, so the bound only says how long a settlement that never
 * arrives is tolerated before the case fails with the word it observed. The
 * write chain (the app-owned write channel, the config port, the Host write,
 * the authoritative re-read and the classification) is a handful of awaited
 * steps; a loaded runner stretches it, it never stalls it.
 */
const SETTLEMENT_TIMEOUT_MS = 30_000

/** The L5 stub llm route shape (enough adapter for real composition). */
class StubLlmAdapter extends LlmAdapter {
  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke-model', name: 'Smoke Model' }])
  }

  override async *stream(): AsyncGenerator<never> {}
}

/** The scripted model for the durable-continued probe: its FIRST step asks the
 *  real timed `ask_user_question` tool with a one-second foreground wait; every
 *  later step (the pending continuation and the late-answer turn) replies with
 *  ordinary text. */
class TimedQuestionLlmAdapter extends LlmAdapter {
  calls = 0

  override resolveModel(_provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider: 'smoke', id: model, name: model })
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke-model', name: 'Smoke Model' }])
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    this.calls += 1
    if (this.calls === 1) {
      const args = JSON.stringify({
        questions: [{
          id: 'q1',
          question: 'Continue?',
          options: [{ label: 'yes' }, { label: 'no' }],
        }],
        timeout: 1,
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta', index: 0,
        id: ToolCallId('m3b-timed-question-call'), name: 'ask_user_question', argumentsDelta: args,
      }
      yield {
        type: 'block-end', index: 0,
        block: {
          type: 'tool-call', id: ToolCallId('m3b-timed-question-call'),
          name: 'ask_user_question', arguments: args,
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'continuing independently' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'continuing independently' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface HostFixture {
  ctx: Context
  workRoot: string
  anchorDir: string
  /** The production AgentLoop test driver (composes real live Agents). */
  harness: Awaited<ReturnType<typeof mountAgentLoopTestHarness>>
  dispose(): Promise<void>
}

async function createHostFixture(
  life: TestLifecycle,
  options: {
    /** Mount the production config plane: a real profile directory plus the
     *  official `ConfigEditor` (service `configEditor`) and `SettingsForms`
     *  (service `settings`). OPT-IN so the fail-closed "no settings service"
     *  deployment contract stays testable. */
    readonly configPlane?: boolean
    /** Add the official Web rows to the same profile/Loader plane; the two
     * negative forms omit exactly one required settings namespace. */
    readonly webProviderPlane?: boolean | 'missing-web' | 'missing-api'
    /** Expose the mounted `tui-app` row plugin's RESOLVED Config (its live
     *  volatile references) on `globalThis.__m3aPreferencesConfig`, so a suite can build
     *  the REAL production `DirectTuiSettings` over the real Host settings plane. */
    readonly captureTuiRowConfig?: boolean
    /** Replace the inert stub model only for a suite that needs a real scripted
     *  turn (the durable timed-question probe). */
    readonly llmAdapter?: LlmAdapter
    /** Mount the official base Agent Team service (FR1 wire proof). */
    readonly teamPlane?: boolean
  } = {},
): Promise<HostFixture> {
  const workRoot = life.tempDir('dsh-m3a-')
  if (options.webProviderPlane !== undefined && options.configPlane !== true) {
    throw new Error('the official Web provider rows require the config plane')
  }
  const anchorDir = join(workRoot, 'anchor')
  mkdirSync(anchorDir, { recursive: true })
  const ctx = new Context()
  let persistenceFiber: Fiber | undefined
  let harness: Awaited<ReturnType<typeof mountAgentLoopTestHarness>> | undefined
  try {
    await ctx.plugin(TypertRegistry)
    await mountAgentLoopTestDependencies(ctx)
    // The REAL token-meter Host rows: the official contextPressure /
    // contextBreakdown / tokenUsage projection units the smoke proves on the
    // wire — plus the official todos projection unit.
    await ctx.plugin(TokenMeter)
    await ctx.plugin(toolTodo, { allowParallelInProgress: false })
    persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root: join(workRoot, 'persistence') })
    harness = await mountAgentLoopTestHarness(ctx)
    ctx.llm.registerAdapter(['smoke'], options.llmAdapter ?? new StubLlmAdapter())
    // P4: the official discovery registered for the TUI wizard's family.
    ctx.llm.registerModelDiscovery('llm-pi-ai', async () => [{ id: 'discovered-a', name: 'Discovered A' }])
    await ctx.plugin(CommandRuntime)
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'smoke', model: 'smoke-model' }),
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
    // P5: the Host-side abstract skill registry seam (the L5 stand-in style).
    ctx.provide('skills', {
      list: async () => [{
        name: 'smoke-skill',
        description: 'a same-Host smoke skill',
        invocation: { userInvocable: true, modelInvocable: false },
      }],
    } as never)
    // P6: the Host-side abstract file-reference provider seam.
    ctx.provide('fileReferences', {
      list: async () => [{ path: 'anchor/notes.md', kind: 'file' as const }],
    } as never)
    // The rc.2 user-questions service is a HOST PREREQUISITE of the M3 Remote
    // composition (the production Host gets it from `@deepseek-ai/dsh-base`),
    // so the fixture mounts the official service itself — the composition must
    // REUSE it, never mount a second one.
    await ctx.plugin(UserQuestionService)
    if (options.teamPlane === true) {
      // The base Team service requires the official subagent tree owner; both
      // are mounted through their real Host services (the same rows dsh-base
      // composes), never a test double.
      await ctx.plugin(SubagentRuntime)
      await ctx.plugin(AgentTeamService)
    }
    await ctx.plugin(Loader)
    if (options.webProviderPlane !== undefined) {
      await ctx.plugin(LocalCredentials, { path: join(workRoot, '.credentials.yaml'), watch: false })
    }
    // The production config plane the base bundle mounts while a
    // `profileContext` exists: `ConfigEditor` (service `configEditor`, injecting
    // loader + profileContext) and the official `SettingsForms` (service
    // `settings`, injecting configEditor + profileContext). The M3 Remote
    // composition must NOT mount these; they belong to the profile lifecycle.
    if (options.configPlane === true) {
      // A minimal but REAL dsh profile directory: the official settings service
      // reads the profile manifest + its patch file, so the plane needs both.
      // A real dsh layout: the PROFILE directory holds the manifest + patch,
      // while `home` is its parent (a home-layer patch file must not shadow the
      // profile one, or the official editor refuses the write as overridden).
      const profileDir = join(workRoot, 'profile')
      mkdirSync(profileDir, { recursive: true })
      const profilePatchPath = join(profileDir, 'cordis.patch.yml')
      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
        name: 'dsh-m3a-profile',
        private: true,
        dsh: { profile: { bundles: ['m3b-tui-bundle'], patch: 'cordis.patch.yml' } },
      }, null, 2))
      // The row's id IS the settings namespace the Remote config port writes:
      // `tui-app`. The row plugin is a stub — mounting the real TUI here would register
      // this repository's own commands and surface inside the fixture — but its
      // Config IS the product schema (`src/app/config/schema.ts`), so the section's
      // fields, defaults and volatile markers are the shipped ones and the
      // Remote config path is exercised against the real shape.
      const rowModulePath = join(workRoot, 'm3b-tui-settings-row.mjs')
      writeFileSync(rowModulePath, [
        `import { Config } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/app/config/schema.ts')).href)}`,
        "export const name = 'm3b-tui-settings-row'",
        'export { Config }',
        // The loader resolves `Config` and hands the RESOLVED object (with the live
        // volatile references) to `apply`; the Direct settings proof asks for it so it
        // can drive the production adapter against the real Host plane.
        options.captureTuiRowConfig === true
          ? 'export function apply(_ctx, config) { globalThis.__m3aTuiRowConfig = config }'
          : 'export function apply() {}',
        '',
      ].join('\n'))
      // The canonical preference row: production schema + apply (so it
      // publishes the real `piTuiPreferences` service), with the resolved
      // references captured for the Direct-adapter evidence.
      const preferencesModulePath = join(workRoot, 'm3b-preferences-row.mjs')
      writeFileSync(preferencesModulePath, [
        `import { Config, apply as productionApply } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/app/config/preferences.ts')).href)}`,
        "export { Config }",
        "export const name = 'pi-tui-preferences'",
        'export function apply(ctx, config) {',
        '  globalThis.__m3aPreferencesConfig = config',
        '  productionApply(ctx, config)',
        '}',
        '',
      ].join('\n'))
      // The production LAYOUT: a bundle declares the row and its base config,
      // while the profile patch carries only the user's own change. Both halves
      // matter — the official editor compares the effective (layer + document)
      // configuration against the live entry, so a row that exists only in the
      // profile patch can never be written.
      const bundleDir = join(workRoot, 'bundle')
      mkdirSync(bundleDir, { recursive: true })
      writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
        name: 'm3b-tui-bundle',
        version: '0.0.0',
        private: true,
        dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
      }, null, 2))
      // Bundle patches use the include's `insert` dialect: only an insertion
      // patch can materialize a row, a flat row list is inert.
      writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
        '- insert:',
        '    - id: tui-app',
        `      name: ${JSON.stringify(rowModulePath)}`,
        '    - id: pi-tui-preferences',
        `      name: ${JSON.stringify(preferencesModulePath)}`,
        '      config:',
        "        sessionId: ''",
        ...options.webProviderPlane === true ? [
          '    - id: web',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web'))}`,
          '      config:',
          '        searchProvider: deepseek-official',
          '        fetchProvider: http',
          '    - id: web-search-deepseek',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web-search-deepseek'))}`,
          '      config:',
          '        apiKeyEnv: DEEPSEEK_API_KEY',
          '    - id: deepseek-auth',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-deepseek-auth'))}`,
          '    - id: web-deepseek-api',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web-deepseek-api'))}`,
          '    - id: web-fetch-http',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web-fetch-http'))}`,
          '    - id: tool-web',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-tool-web'))}`,
          '      config:',
          '        fetch: true',
        ] : options.webProviderPlane === 'missing-web' ? [
          // The official API plugin injects `web`; mount that real Host service
          // under a test-only row id so it can run while the official `web`
          // settings namespace is genuinely absent.
          '    - id: f3-test-web-runtime',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web'))}`,
          '    - id: deepseek-auth',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-deepseek-auth'))}`,
          '    - id: web-deepseek-api',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web-deepseek-api'))}`,
        ] : options.webProviderPlane === 'missing-api' ? [
          '    - id: web',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web'))}`,
          '      config:',
          '        searchProvider: deepseek-official',
          '        fetchProvider: http',
          '    - id: web-search-deepseek',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web-search-deepseek'))}`,
          '      config:',
          '        apiKeyEnv: DEEPSEEK_API_KEY',
          '    - id: web-fetch-http',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-web-fetch-http'))}`,
          '    - id: tool-web',
          `      name: ${JSON.stringify(require.resolve('@deepseek-ai/dsh-tool-web'))}`,
          '      config:',
          '        fetch: true',
        ] : [],
        '',
      ].join('\n'))
      // A profile resolves its bundles from its OWN node_modules, exactly what
      // `dsh plugin --profile <p> install` creates.
      const linkedScope = join(profileDir, 'node_modules')
      mkdirSync(linkedScope, { recursive: true })
      symlinkSync(bundleDir, join(linkedScope, 'm3b-tui-bundle'), 'dir')
      writeFileSync(profilePatchPath, '[]\n')

      ctx.provide('profileContext', {
        // The COMPLETE production contract: the official write flow reads more
        // than `dir`/`patchPath` (it also resolves the home-layer patch file and
        // the launch overlays), so a partial context fails deep inside the write.
        name: 'm3a-smoke',
        dir: profileDir,
        patchPath: profilePatchPath,
        // The REPOSITORY root: the Loader resolves the row by package name from
        // its node_modules, exactly like a real profile install anchor.
        installAnchor: process.cwd(),
        cwd: workRoot,
        home: workRoot,
        startedBundles: [],
        overlayPaths: [],
        telemetryDisabledEnv: undefined,
      } as never)
      await ctx.plugin(ConfigEditor)
      await ctx.plugin(SettingsForms)
      // SECTIONS come from Loader-managed profile rows whose plugin declares a
      // Config schema (a directly mounted plugin contributes nothing), and a
      // section's ns is the row id. App boot's own root `Include` entry plus its
      // apply path is exactly that shape, so the fixture uses them: the row id
      // is the namespace the Remote config port writes.
      const loadedProfile = loadProfileDirectory('dsh', profileDir, process.cwd(), { userLayer: false })
      // RAW patch options (each may be an `insert` group): the include's own
      // patch algorithm needs the insertion form to materialize a new row, so
      // the composed/flattened view is NOT what a tree is built from.
      const profilePatches = [
        ...loadedProfile.layers.flatMap(layer => layer.patches),
        ...loadedProfile.patches,
      ]
      await mountRootInclude(
        ctx,
        // App boot's root include reads the profile PATCH file and applies the
        // composed layer rows to it — `patches` is how a bundle row reaches the
        // tree, and only its `insert` dialect can materialize a new row.
        profilePatchPath,
        profilePatches,
        // The profile's install anchor as a URL: the include subtree resolves
        // row plugin names from here (a bare path does not resolve).
        pathToFileURL(join(process.cwd(), 'package.json')).href,
        'dsh',
      )
      // Wait for the root include's rows to settle before the settings service
      // reads their schemas.
      await (ctx.get('loader' as never) as unknown as { await: () => Promise<void> }).await()
    }
    await ctx.plugin(AgentPresetRegistry, { default: PRESET })
    await ctx.get('agentPresets')!.register({ id: PRESET, name: 'M3-3A smoke preset', plugins: [] })
    await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'first-search' })
    await ctx.plugin(LocalFileSystem)
    // The official Host workspace-file service the Remote composition requires
    // (the production bundle patch always mounts this row).
    await mountWorkspaceFileService(ctx)
    // 0.2.1-rc.2's SessionController nests the official skill catalog, whose
    // `SessionSkillCatalog.inject` requires the real `workingDirectory` owner;
    // without it the `skills/list` Remote never registers. The official base
    // layer mounts this same row once.
    await ctx.plugin(WorkingDirectory)
    await ctx.plugin(LocalSandboxProvider)
    await ctx.plugin(LocalSubprocessRuntime)
    // M6-1 F1: the built-in Host Runtime owns user-shell execution, sandbox
    // enforcement and the private file/completion services exactly once.
    // Compositions WITHOUT the real config plane (no profile bundle) publish
    // the canonical references directly; a config-plane composition mounts the
    // production row, which provides the SAME service itself.
    if (options.configPlane !== true) {
      ctx.provide('piTuiPreferences', CanonicalPreferencesConfig({} as never))
    }
    await ctx.plugin(piTuiHostRuntimeOwner)
    await ctx.plugin(performanceHost)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(workRoot, 'storages') })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await ctx.plugin(WorkspaceRegistry)
    if (options.webProviderPlane === undefined) {
      await ctx.plugin(pluginCtx => {
        Reflect.construct(CredentialProvider, [pluginCtx])
      })
    }
    await ctx.plugin(LocalJobRegistry, {})
    await ctx.plugin(toolJobs)
    await ctx.plugin(JobController, {})
    // 0.2.1-rc.2 requires the Gateway's access decider: `TypertGatewayService.inject`
    // is ['typert', 'remoteAccess'], so the official RemoteAccess owner mounts
    // first (the base layer's order) — never a fake `remoteAccess` provide.
    await ctx.plugin(RemoteAccessService)
    await ctx.inject(TypertGatewayService.inject, gatewayCtx => {
      new TypertGatewayService(gatewayCtx, { websocketHeartbeatIntervalMs: 50 })
    })
    // One real cold child Session (the main session is composed LIVE by the
    // test body through the AgentLoop harness — the file-reference Host face
    // resolves a live Agent from the session identity).
  } catch (error) {
    await persistenceFiber?.dispose().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    throw error
  }
  const dispose = async (): Promise<void> => {
    await persistenceFiber?.dispose().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
  }
  life.defer(dispose)
  return { ctx, workRoot, anchorDir, harness: harness!, dispose }
}

/** Seed one REAL completed turn with a provider usage sample; the official
 * projection units fold it exactly like a live model turn would. */
function seedTurn(
  host: HostFixture,
  sessionId: string,
  input: {
    turn: number
    prompt: string
    response: string
    usage: { inputTokens: number; outputTokens: number }
    /** Optional whole-list snapshot appended INSIDE the open turn (the
     * official invariant rejects a todo/write outside one). */
    todos?: readonly { content: string; status: 'pending' | 'in_progress' | 'completed' }[]
  },
): void {
  const session = host.ctx.sessions.get(SessionId(sessionId))
  if (session === undefined) throw new Error(`seedTurn: no Host session ${sessionId}`)
  session.append('turn/start', { turn: input.turn })
  // The official step lifecycle: an `assistant/message` is only legal inside an
  // OPEN turn+step, and the durable reader enforces it (`SessionFormatError`
  // otherwise). Without these two events every seeded log was corrupt on the
  // persistence READ path — the path `/api/session.export` uses — so the archive
  // route could never serve a seeded Session.
  session.append('step/start', { turn: input.turn, step: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: input.prompt }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: input.turn,
    step: 1,
    message: {
      id: MessageId(`${sessionId}-assistant-${input.turn}`),
      role: 'assistant',
      content: [{ type: 'text', text: input.response }],
      source: { kind: 'model', provider: 'smoke', model: 'smoke-model' },
    },
    stream: [],
    usage: { ...input.usage },
  }, { surfaceOp: 'append' })
  if (input.todos !== undefined) {
    session.append('todo/write', { todos: [...input.todos] })
  }
  session.append('step/end', { turn: input.turn, step: 1 })
  session.append('turn/end', { turn: input.turn, reason: { kind: 'completed' } })
}

function stubSerializer(): import('../../src/runtime/remote/session-writer-remote.ts').RemotePromptSerializer {
  return {
    preflight: () => ({ kind: 'unsupported', reason: 'smoke serializer never dispatches' }),
    serialize: async () => ({ kind: 'unsupported', reason: 'smoke serializer never dispatches' }),
  }
}

interface Composed {
  runtime: ExperimentalRemoteRuntime
  semantics: RemoteM3ASemantics
}

/** The real Host + generated Client runtime, with no M3 semantic bundle yet. */
/**
 * Mount the REAL `/settings` workspace whose settings port is the PRODUCTION
 * `ConfigPort` of the deployment under test — the assembled Remote adapter for
 * the wire case, the Direct port over the real Host settings plane for the local
 * case. Mirrors the L6 visual harness shape (a sessionless surface and a Proxy
 * runner for the capabilities this command factory never touches); the settings
 * port is never a hand-rolled document object.
 */
async function mountSettingsWorkspace(
  cwd: string,
  config: {
    readonly configReadiness: () => 'ready' | 'stale' | 'unavailable'
    readonly tuiSettings: unknown
    readonly footerCustomItems: unknown
    readonly permissions: unknown
    readonly subagentLimits: unknown
    readonly subagentModelSelection: unknown
    /** S2/PR-B: the Web provider sub-domain (the Remote adapter's static
     *  unavailable/refuse implementation) and the credential surface the Web
     *  section reads. */
    readonly web: unknown
    readonly credentials: unknown
  },
  backendKind: 'direct' | 'remote',
): Promise<{
  open(): Promise<void>
  key(data: string): Promise<void>
  /**
   * Walk the category rail to one category. The workspace opens on its About
   * home (Phase 3C / C2-A), so a case that drives the legacy configuration
   * levels walks the rail first.
   */
  selectCategory(category: string): Promise<void>
  /**
   * Wait for the workspace's SETTLED status word.
   *
   * The write chain is asynchronous by nature (the app-owned write channel →
   * the config port → the Host write → the authoritative re-read → the
   * classification), so the settlement arrives on an unknown turn. A fixed
   * window would read the IN-FLIGHT frame (`Saving…`) whenever the machine
   * is loaded, and the assertion would then judge a frame the product never
   * promised. This waits for the REAL settlement and reports the word it
   * actually observed when the deadline passes.
   */
  settleUntil(pattern: RegExp, label: string): Promise<void>
  /** The mounted surface, for asserting the LIVE runtime fact a commit really changed. */
  app: TuiApp
  view(): string
  dispose(): void
}> {
  const vt = new VirtualTerminal(120, 40)
  const owned: OwnedRunner = (_label, task, options) => {
    void Promise.resolve()
      .then(() => task())
      .then(result => options.onResult?.(result), error => options.onError?.(error))
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, runOwned: owned }, {})
  app.start()
  const defs: { name: string; handler?: (invocation: { rawInput: string }) => unknown }[] = []
  const commands = {
    register: (definition: { name: string; handler?: (invocation: { rawInput: string }) => unknown }) => {
      defs.push(definition)
      return () => {}
    },
    list: () => [],
    find: () => undefined,
    execute: async () => undefined,
  }
  const ctx = new Context()
  ctx.provide('commands', commands as never)
  ctx.provide('skills', { list: async () => [], get: async () => undefined, find: () => undefined, execute: async () => undefined } as never)
  const base: Record<string, unknown> = {
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    cwd,
    sessionCwd: () => cwd,
    progressUpdatesState: { mode: 'milestones' },
    responseStyleState: { style: 'default' },
    gitAttributionState: { mode: 'off' },
    // C2-R2: the completion controller's read-only facts. This composition's
    // Settings rows read them back; /settings itself stays the same surface.
    currentNotificationMode: () => 'unfocused' as const,
    currentNotificationMethod: () => 'auto' as const,
    signal: new AbortController().signal,
    commandRegistry: commands,
    clientCommands: createClientCommandRegistry(parseCommand),
    recordExtensionError: () => {},
    clearExtensionError: () => {},
    captureExtensionHealthRef: () => () => {},
    currentSessionId: undefined,
    policy: unconfiguredPolicyObservation(),
    captureLiveSessionScope: () => undefined,
    // C3 About seams: this fixture composes no StatusRuntime, so the
    // sessionless capture is the only reachable state (no scoped read can
    // start). The subscription STILL must return a real disposer: opening
    // `/settings` builds the About controller, its close calls `dispose()`,
    // and a non-function return would abort the TuiApp teardown and leak the
    // process slot into every later test.
    isSessionScopeCurrent: () => false,
    currentSessionStats: async () => undefined,
    sessionReader: { measureContext: () => undefined, sessionStatus: () => undefined },
    forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
    backendKind,
    subscribeSessionScopeInvalidation: () => () => {},
    listScopedCommands: () => [],
    displayPreset: () => app.displayPreset(),
    setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
    refreshStatus: () => {},
    // THE point of this fixture: the real Remote settings port.
    tuiSettings: config.tuiSettings,
    config: settingsDirectPageConfig({
      configReadiness: () => config.configReadiness(),
      footerCustomItems: config.footerCustomItems,
      permissions: config.permissions,
      subagentLimits: config.subagentLimits,
      subagentModelSelection: config.subagentModelSelection,
      web: config.web,
      // Preserve the prototype-owned availability method: the settings-page
      // fixture merges seams structurally, while production Remote credentials
      // is a class instance. This is the only credential capability this case
      // exercises through the /settings page.
      credentials: { available: () => (config.credentials as { available(): boolean }).available() },
    }),
    extensions: undefined,
    createPluginManagerPage: () => undefined,
    catalog: { models: { available: () => false } },
  }
  const runner = new Proxy(base, {
    get: (target, property) => property in target ? target[property as string] : () => undefined,
  }) as unknown as TuiCommandRunner
  registerTuiCommandsWithDirectSeams(runner)
  const view = (): string => vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
  /**
   * Wait for the workspace's SETTLED status word.
   *
   * The write chain is asynchronous by nature (the app-owned write channel →
   * the config port → the Host write → the authoritative re-read → the
   * classification), so the settlement arrives on an unknown turn. A fixed
   * window would read the IN-FLIGHT frame (`Saving…`) whenever the machine
   * is loaded, and the assertion would then judge a frame the product never
   * promised. This waits for the REAL settlement and reports the word it
   * actually observed when the deadline passes.
   */
  const settleUntil = async (pattern: RegExp, label: string): Promise<void> => {
    const deadline = Date.now() + SETTLEMENT_TIMEOUT_MS
    for (;;) {
      // Drain the terminal's own write queue, then read the frame: a frame
      // that is still being painted must not be read as the settled one.
      await vt.flush()
      const frame = view()
      if (pattern.test(frame)) return
      if (Date.now() >= deadline) {
        // The OBSERVED word, not a guess: the reader must be able to tell
        // "the write never settled" from "the write settled as something
        // else".
        const observed = (frame.replace(/\s+/gu, ' ').match(/Status\s+([A-Za-z…]+)/) ?? [])[1] ?? 'no status word'
        assert.fail(`${label} never settled: the workspace still shows "${observed}"\n${frame}`)
      }
      // Yield the event loop so the write chain can make progress.
      await new Promise<void>(resolve => setTimeout(resolve, 0))
    }
  }
  return {
    async open(): Promise<void> {
      const definition = defs.find(candidate => candidate.name === 'settings')
      assert.ok(definition?.handler !== undefined, '/settings must be registered')
      definition.handler({ rawInput: '' })
      await vt.waitForRender()
    },
    async key(data: string): Promise<void> {
      vt.sendInput(data)
      await vt.waitForRender()
    },
    async selectCategory(category: string): Promise<void> {
      await selectSettingsCategory(vt, category)
    },
    settleUntil,
    app,
    view,
    dispose: () => { if (!app.isDisposed()) app.dispose() },
  }
}

async function composeRuntime(host: HostFixture): Promise<Composed['runtime']> {
  // The built-in Host Runtime is mounted through a fiber whose `apply` runs once
  // its declared injects (including `agentPresets`) are live; awaiting the
  // fiber resolves before that activation in this fixture. Wait for the gate it
  // publishes instead of racing it (production waits for Host Ready).
  await waitFor('the real Host runtime readiness', () => host.ctx.reflect.get('piTuiHostReady') !== undefined)
  return await createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
}

async function compose(host: HostFixture): Promise<Composed> {
  const runtime = await composeRuntime(host)
  return {
    runtime,
    semantics: createRemoteM3ASemantics(runtime.client, {
      promptSerializer: stubSerializer(),
      fileReceiptUploader: {
        upload: async (_sessionId, file) => ({
          receiptId: 'receipt-stub',
          file: { attachmentId: 'attachment-stub', name: file.name, bytes: file.byteLength },
        }),
      },
    }),
  }
}

test('the M3-3A semantic bundle serves over one real Host wire', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life)
  const runtime = await composeRuntime(host)
  const uploads: Array<{ sessionId: string; file: PreparedFile; signal: AbortSignal }> = []
  const semantics = createRemoteM3ASemantics(runtime.client, {
    promptSerializer: stubSerializer(),
    fileReceiptUploader: {
      upload: async (sessionId, file, signal) => {
        uploads.push({ sessionId, file, signal })
        return { receiptId: 'receipt-7', file: { attachmentId: 'att-7', name: file.name, bytes: file.byteLength } }
      },
    },
  })
  try {
    // The main Session is a REAL live Agent (the file-reference Host face
    // resolves the live Agent from the exact session identity); the child is
    // its own live Agent with COMPETING projection facts; the bare session
    // keeps the absent-value cases honest.
    await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
    await host.harness.create(SessionId(CHILD), undefined, { cwd: join(host.anchorDir, 'child') })
    await host.harness.create(SessionId(BARE), undefined, { cwd: join(host.anchorDir, 'bare') })
    // Seed REAL Host-side projection facts BEFORE any retention, so the
    // Client's initial tail page carries them: distinct usage per session
    // (parent/child values must never mix) and one completed turn each.
    seedTurn(host, MAIN, { turn: 1, prompt: 'plan the launch', response: 'launch plan ready', usage: { inputTokens: 1000, outputTokens: 42 } })
    seedTurn(host, CHILD, {
      turn: 1,
      prompt: 'child task',
      response: 'child done',
      usage: { inputTokens: 200, outputTokens: 7 },
      todos: [{ content: 'child todo', status: 'in_progress' }],
    })

    // P1 — Session list/read through the official Client list face.
    const rows = await semantics.sessionReader.list(undefined)
    assert.ok(rows !== undefined, 'the list capability is available')
    const ids = rows!.map(row => row.id)
    assert.ok(ids.includes(MAIN), `the seeded main session is listed: ${JSON.stringify(ids)}`)
    assert.ok(rows!.find(row => row.id === MAIN)!.cwd === host.anchorDir,
      `the official cwd fact rides the row: ${JSON.stringify(rows!.find(row => row.id === MAIN))}`)

    // Retain the sessions the way the TUI's surfaces would, and let the
    // initial tail pages (with their projection blocks) settle.
    const mainRef: MainSurfaceReference = acquireMainSurfaceReference(runtime.client.sessions, SessionId(MAIN))
    const childRef: MainSurfaceReference = acquireMainSurfaceReference(runtime.client.sessions, SessionId(CHILD))
    const bareRef: MainSurfaceReference = acquireMainSurfaceReference(runtime.client.sessions, SessionId(BARE))
    await waitFor('the MAIN window to open', () =>
      runtime.client.sessions.binding(SessionId(MAIN))?.session.getSnapshot().openState === 'open')
    await waitFor('the CHILD window to open', () =>
      runtime.client.sessions.binding(SessionId(CHILD))?.session.getSnapshot().openState === 'open')

    // The HOST-side projection snapshot is the truth the wire must carry.
    const hostProjections = host.ctx.get('sessionProjections') as {
      snapshot(session: unknown, keys?: readonly string[]): { readonly values?: Record<string, unknown> } | undefined
    }
    const hostMainValues = hostProjections.snapshot(host.ctx.sessions.get(SessionId(MAIN)), [
      'contextPressure', 'turnOutline', 'tokenUsage',
    ])!.values!
    const hostChildValues = hostProjections.snapshot(host.ctx.sessions.get(SessionId(CHILD)), [
      'contextPressure', 'tokenUsage', 'todos',
    ])!.values!

    // P2 — the POPULATED contextPressure projection crosses the real wire:
    // the Remote occupancy equals the Host fold's own numerator, and it is a
    // measured number (the seeded 1000-prompt-token usage), never invented.
    const hostMainPressure = contextPressureOccupancy(hostMainValues.contextPressure)
    assert.ok(typeof hostMainPressure === 'number', 'the Host fold reports usage pressure')
    assert.equal(semantics.sessionReader.measureContext(MAIN), hostMainPressure,
      'the wire carries the exact official numerator the Host fold produced')
    // The BARE session (no usage) keeps the truthful unmeasured value.
    assert.equal(semantics.sessionReader.measureContext(BARE), undefined,
      'no provider usage — the official pressure projection reads unmeasured')

    // P3 — the modelCatalog grouped directory over the stub route.
    const directory = await semantics.catalog.models.loadDirectory()
    assert.ok(directory.groups.some(group => group.id === 'smoke' && group.models.some(model => model.id === 'smoke-model')),
      `the grouped selectable directory flows through: ${JSON.stringify(directory.groups.map(group => group.id))}`)

    // P4 — llm/discoverModels through the registered official discovery.
    const discovered = await semantics.catalog.models.discoverModels({ baseURL: 'https://example.test' })
    assert.deepEqual(discovered, [{ id: 'discovered-a', name: 'Discovered A' }])

    // P5 — skills/list for the retained session.
    const skills = await semantics.catalog.skills.listHumanSkills(MAIN)
    assert.deepEqual(skills?.skills.map(skill => skill.name), ['smoke-skill'],
      'the Session-addressed human catalog flows through the real wire')

    // P6 — Session-scoped `@` discovery through the private piTuiFileReferences
    // augmentation (TS8-HF1): the bare query delegates the official Host
    // provider, the exact session id drives the Host lookup, and the child
    // scope carries the CHILD identity.
    const files = await semantics.hostFile.listReferences({ kind: 'session', sessionId: MAIN }, 'notes')
    assert.deepEqual(files, { kind: 'ok', items: [{ path: 'anchor/notes.md', kind: 'file' }] })
    const childFiles = await semantics.hostFile.listReferences({ kind: 'session', sessionId: CHILD }, 'notes')
    assert.equal(childFiles.kind, 'ok')
    const unavailable = await semantics.hostFile.listReferences({ kind: 'workspace', selectionRevision: 1 }, 'x')
    assert.equal(unavailable.kind, 'unavailable', 'the workspace scope stays fail-closed on the wire')

    // P7 — the official loadThrough jump on the retained open session.
    const jumped = await semantics.presentationReader.loadThrough(MAIN, 1)
    assert.ok(jumped !== undefined, 'the jump settles for the retained session')
    assert.equal(jumped!.coverage, 'bounded')

    // P8 — the POPULATED turnOutline projection crosses the real wire and
    // equals the Host fold's own outline (the seeded turn, its prompt
    // preview and its `turn/start` seq — the loadThrough target).
    const hostOutline = semantics.sessionReader.turnOutline(MAIN)
    assert.ok(hostOutline !== undefined && hostOutline.length === 1,
      'the seeded turn is outlined')
    if (hostOutline !== undefined && hostOutline.length === 1) {
      assert.equal(hostOutline[0]!.turn, 1)
      assert.ok(hostOutline[0]!.prompt.includes('plan the launch'),
        `the prompt preview flows through: ${JSON.stringify(hostOutline[0])}`)
    }
    assert.deepEqual(semantics.sessionReader.turnOutline(BARE), [],
      'the bare session keeps the official empty outline')

    // P9 — the retained CHILD Session reads its OWN populated projection
    // facts (its distinct usage and todos), never the parent's competing
    // values; the bare session stays fact-free beyond its cwd.
    const mainStatus = semantics.sessionReader.sessionStatus(MAIN)!
    const childStatus = semantics.sessionReader.sessionStatus(CHILD)!
    // EXACT Host/Remote parity: the child's wire facts equal the Host fold's
    // own values for the same session (usage + todos), never the parent's.
    assert.ok(childStatus.usage !== undefined, 'the child usage projection crossed the wire')
    assert.ok(mainStatus.usage !== undefined, 'the main usage projection crossed the wire')
    assert.deepEqual(childStatus.usage, hostChildValues.tokenUsage,
      'the child usage equals its own Host fold')
    assert.deepEqual(childStatus.todos, hostChildValues.todos,
      'the child todos equal their own Host fold')
    if (childStatus.usage !== undefined && mainStatus.usage !== undefined) {
      assert.ok(childStatus.usage.uncachedInputTokens !== mainStatus.usage.uncachedInputTokens
        || childStatus.usage.outputTokens !== mainStatus.usage.outputTokens,
        'the two sessions carry COMPETING usage values')
      assert.ok(childStatus.usage.uncachedInputTokens <= 200 + 42,
        `the child value is its own small sample, never the parent's 1000: ${JSON.stringify(childStatus.usage)}`)
    }
    assert.deepEqual(mainStatus.usage, hostMainValues.tokenUsage,
      'the main usage equals its own Host fold')
    assert.equal(childStatus.cwd, join(host.anchorDir, 'child'))
    // The bare session's official projection units are REGISTERED but empty:
    // their truthful zero-value wire views (usage totals, breakdown) cross —
    // they are the Host fold's real values, not inventions. The todos
    // projection's LEGAL null (present, no todo/write yet) stays null —
    // distinct from an absent (capability-unavailable) field.
    assert.deepEqual(semantics.sessionReader.sessionStatus(BARE), {
      sessionId: BARE,
      cwd: join(host.anchorDir, 'bare'),
      context: { breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } },
      todos: null,
      usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      // TPS plan PR-2: the bundle's own Host performance projection is one of
      // this Session's official facts; an empty log truthfully reads two zero
      // counters (the VIEW is always present; absence is the missing key).
      performance: {
        recent: { outputTokens: 0, modelMs: 0, samples: 0, firstTokenMs: 0, firstTokenSamples: 0 },
        all: { outputTokens: 0, modelMs: 0, samples: 0 },
      },
    }, 'the bare session reads its own cwd fact and its official zero-valued folds (todos legally null)')
    assert.equal(semantics.sessionReader.sessionStatus('never-created'), undefined,
      'an unretained session has no facts')

    // The assembly hands the command port the same receipt uploader as the
    // composition root. The receipt transport itself is independently tested.
    const file: PreparedFile = {
      name: 'report.pdf', byteLength: 4,
      source: { kind: 'client-stream', open: async function* () { yield new Uint8Array([1, 2, 3, 4]) } },
    }
    const signal = new AbortController().signal
    assert.deepEqual(await semantics.hostCommand.stageFileReceipt({ sessionId: MAIN, file, signal }), { receiptId: 'receipt-7' })
    assert.deepEqual(uploads, [{ sessionId: MAIN, file, signal }])
    assert.equal(uploads[0]!.file, file)
    assert.equal(uploads[0]!.signal, signal)

    // P10 — reconnect/generation replacement: the OFFICIAL reconnect replaces
    // the Connection generation; the retained binding stays identity-stable,
    // the list returns to ready, and the SAME adapters keep serving on the
    // new generation (the captured one is gone).
    const firstGeneration = runtime.client.connection.generation.getSnapshot()
    runtime.client.connection.reconnect()
    await waitFor('a different connection generation', () => {
      const generation = runtime.client.connection.generation.getSnapshot()
      return generation !== undefined && !Object.is(generation, firstGeneration)
    })
    await waitFor('the Session list to return to ready', () =>
      runtime.client.sessions.list.getSnapshot().phase === 'ready')
    const afterRows = await semantics.sessionReader.list(undefined)
    assert.ok(afterRows!.some(row => row.id === MAIN), 'the new generation serves the same Host sessions')
    const afterDirectory = await semantics.catalog.models.loadDirectory()
    assert.ok(afterDirectory.groups.some(group => group.id === 'smoke'))
    bareRef.release()
    childRef.release()
    mainRef.release()
    assert.deepEqual(semantics.catalog.models.defaultSelection(), { provider: 'smoke', model: 'smoke-model' })
    semantics.dispose()
    assert.equal(semantics.catalog.models.defaultSelection(), undefined, 'assembly disposal invalidates the directory before Client disposal')
  } finally {
    await runtime.dispose().catch(() => {})
  }
})

/** Bounded test-local wait (the L5 suite's helper shape). */
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('the rc.2 Question wire surfaces (live request → claim → timeout → late-answer mapping)', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life)
  const { runtime, semantics } = await compose(host)
  try {
    const agent = await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
    acquireMainSurfaceReference(runtime.client.sessions, SessionId(MAIN))
    await waitFor('the MAIN window to open', () =>
      runtime.client.sessions.binding(SessionId(MAIN))?.session.getSnapshot().openState === 'open')

    const questions = [{ id: 'q1', question: 'Continue?', options: [{ label: 'yes' }, { label: 'no' }] }]
    const captured: Array<{ sessionId: string; callId: string | undefined; timed: boolean }> = []
    const resolvers = new Map<string, (answer: AskUserQuestionAnswer) => void>()
    const registered = semantics.interaction.questions.onRequest((request) => {
      captured.push({ sessionId: request.sessionId, callId: request.callId, timed: request.timed })
      return new Promise((resolve, reject) => {
        if (request.callId !== undefined) resolvers.set(request.callId, resolve)
        // Mirror the real client: the delivery lifetime ends the attempt with
        // the wire-preserved abort code when the Host closes the wait.
        request.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('ask_user_question was aborted before the user answered'), {
            name: 'UserQuestionError', code: 'ASK_ABORTED',
          }))
        }, { once: true })
      })
    })
    assert.equal(registered, true, 'the forwarded user-questions waterfall is subscribed')

    const service = host.ctx.get('userQuestions') as unknown as {
      askTimed(
        request: { questions: readonly unknown[]; agent: unknown; signal?: AbortSignal },
        callId: unknown,
        timeoutMs: number,
      ): Promise<unknown>
      attachWait(agent: unknown, callId: unknown, signal: AbortSignal): AsyncIterable<{ remainingMs: number }>
    }

    // A — an UNCLAIMED timed request: the live request reaches the UI, and after
    // the Host's own deadline the FOREGROUND wait is gone. The call is NOT
    // durably "continued" here because the durable continued row comes from the
    // question's tool events inside a turn, and this fixture asks the service
    // directly; the wire therefore answers truthfully instead of inventing a
    // queue. (A real tool-turn deadline→continued case is recorded as a limit
    // in the PR evidence rather than faked here.)
    const callA = ToolCallId('m3b-call-a')
    const pendingA = await service.askTimed({ questions, agent }, callA, 40)
    assert.deepEqual(pendingA, { pending: true, callId: callA }, 'the Host returns the pending result, not an error')
    await waitFor('the captured live request', () => captured.length >= 1)
    assert.deepEqual(captured[0], { sessionId: MAIN, callId: 'm3b-call-a', timed: true },
      'the live request carries the derived Session identity, call identity and timed flag')

    // askTimed has already settled with the Host's pending result.
    assert.equal(await semantics.interaction.questions.claimTimedWait(MAIN, 'm3b-call-a'), undefined,
      'after its deadline the foreground wait can no longer be claimed')
    assert.equal(
      await semantics.interaction.questions.answerContinued(MAIN, 'm3b-call-a', { answers: [{ id: 'q1', selected: ['yes'] }] }),
      'not-continued',
      'the late-answer boolean maps truthfully when the call is not durably continued',
    )
    assert.equal(
      await semantics.interaction.questions.answerContinued(MAIN, 'm3b-call-a', { answers: [{ id: 'q1', selected: ['no'] }] }),
      'not-continued',
      'a repeated late answer is refused identically: no one-shot flag, no replayed Host settlement',
    )

    // B — a CLAIMED timed request: the first attachWait frame carries the
    // Host-computed remaining duration and the foreground answer settles it.
    const callB = ToolCallId('m3b-call-b')
    const askB = service.askTimed({ questions, agent }, callB, 5_000)
    await waitFor('the second captured request', () => captured.length >= 2)
    const claim = await semantics.interaction.questions.claimTimedWait(MAIN, 'm3b-call-b')
    assert.ok(claim !== undefined, 'a live timed wait yields a claim')
    assert.ok(claim.remainingMs > 0 && claim.remainingMs <= 5_000, `the first frame seeds the Host remaining duration: ${String(claim.remainingMs)}`)
    resolvers.get('m3b-call-b')?.({ answers: [{ id: 'q1', selected: ['no'] }] })
    const answered = await askB
    assert.deepEqual(answered, { answers: [{ id: 'q1', selected: ['no'] }] }, 'the foreground answer reaches the Host')
    claim.release()
    await claim.ended
  } finally {
    semantics.dispose()
    await runtime.dispose()
  }
})

test('a REAL timed tool call produces a durable continued question, accepts the late answer once, and never duplicates it', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { llmAdapter: new TimedQuestionLlmAdapter() })
  // The REAL model-facing tool, registered on the Host tool runtime exactly as
  // the shipped `standard`/`ptc`/`cordis` presets do. The scripted model calls
  // it with `timeout: 1` so the Host's own foreground wait expires instead of
  // the test asking the service directly.
  const ToolAskUser = await import('@deepseek-ai/dsh-tool-ask-user')
  await host.ctx.plugin(ToolAskUser as never, { mode: 'timed', timeout: 1 } as never)
  const agent = await host.harness.create(
    SessionId(MAIN),
    { provider: 'smoke', model: 'smoke-model' } as never,
    { cwd: host.anchorDir },
  )
  const hostSession = agent.session as unknown as {
    snapshotEvents(): ReadonlyArray<{ readonly type: string; readonly data: unknown }>
  }
  const { runtime, semantics } = await compose(host)
  const reference = acquireMainSurfaceReference(runtime.client.sessions, SessionId(MAIN))
  await waitFor('the MAIN window to open', () =>
    runtime.client.sessions.binding(SessionId(MAIN))?.session.getSnapshot().openState === 'open')

  const liveRequests: Array<{ readonly callId?: string; readonly timed?: boolean }> = []
  const registered = semantics.interaction.questions.onRequest((request) => {
    liveRequests.push({ callId: request.callId, timed: request.timed })
    // A live UI that never answers: the Host's own deadline must produce the
    // pending result. Reject on the request's abort so no provider promise is
    // left dangling after the timeout.
    return new Promise((_resolve, reject) => {
      request.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('ask_user_question was aborted before the user answered'), {
          name: 'UserQuestionError',
          code: 'ASK_ABORTED',
        }))
      }, { once: true })
    })
  })
  assert.equal(registered, true, 'the forwarded user-questions waterfall is subscribed')
  try {
    const binding = runtime.client.sessions.binding(SessionId(MAIN)) as unknown as {
      session: {
        prompt(
          content: readonly { type: 'text'; text: string }[],
          mode: 'queue' | 'steer',
        ): Promise<{ ok: boolean; error?: unknown }>
      }
    }
    const accepted = await binding.session.prompt([{ type: 'text', text: 'start the timed question' }], 'queue')
    assert.equal(accepted.ok, true, `the official prompt must be accepted: ${JSON.stringify(accepted.error)}`)

    await waitFor('the live timed request reaches the UI', () => liveRequests.length === 1, 20_000)
    assert.deepEqual(liveRequests[0], { callId: 'm3b-timed-question-call', timed: true },
      'the live request carries the real Host call identity and timed flag')

    // The REAL tool call/result rows are on the Host log; the official
    // projection folds the pending result into `continued` (not an answer and
    // not a skipped question).
    await waitFor('the durable question is continued after the real timeout', () =>
      semantics.interaction.questions.snapshot(MAIN)?.active.some(question =>
        question.callId === 'm3b-timed-question-call' && question.state === 'continued') === true, 20_000)
    const toolEvents = hostSession.snapshotEvents()
    assert.equal(toolEvents.some(event => event.type === 'tool/call'
      && (event.data as { readonly name?: unknown }).name === 'ask_user_question'), true,
      'the real ask_user_question tool ran in the turn')
    assert.equal(toolEvents.some(event => event.type === 'tool/result'
      && (event.data as { readonly message?: { readonly toolCallId?: unknown } }).message?.toolCallId === 'm3b-timed-question-call'), true,
      'the Host recorded the pending tool result that makes the question answerable')

    const answer = { answers: [{ id: 'q1', selected: ['yes'] }] }
    assert.equal(
      await semantics.interaction.questions.answerContinued(MAIN, 'm3b-timed-question-call', answer),
      'queued',
      'the late answer is accepted into the Host inbox',
    )
    await waitFor('the late answer is admitted as a durable user message', () =>
      hostSession.snapshotEvents().some(event => event.type === 'user/message'
        && (event.data as { readonly source?: { readonly kind?: unknown } }).source?.kind === 'user-question-reply'), 20_000)
    const replies = hostSession.snapshotEvents().filter(event => event.type === 'user/message'
      && (event.data as { readonly source?: { readonly kind?: unknown } }).source?.kind === 'user-question-reply')
    assert.equal(replies.length, 1, 'the answer is persisted exactly once')
    assert.deepEqual((replies[0]!.data as {
      readonly source?: { readonly callId?: unknown }
      readonly content?: readonly { readonly type?: string; readonly text?: string }[]
    }).source?.callId, 'm3b-timed-question-call')
    assert.match((replies[0]!.data as { readonly content?: readonly { readonly text?: string }[] }).content
      ?.map(part => part.text ?? '').join('') ?? '', /"selected":\["yes"\]/u,
      'the durable reply carries the user\'s answer batch')

    await waitFor('the projection settles the continued question', () =>
      semantics.interaction.questions.snapshot(MAIN)?.settled.some(question =>
        question.callId === 'm3b-timed-question-call') === true, 20_000)
    const settled = semantics.interaction.questions.snapshot(MAIN)!
    assert.equal(settled.active.some(question => question.callId === 'm3b-timed-question-call'), false,
      'a settled question is no longer answerable')
    assert.deepEqual(settled.settled.find(question => question.callId === 'm3b-timed-question-call')?.answers,
      [{ id: 'q1', selected: ['yes'] }],
      'the settled batch is the answer the user actually submitted')

    assert.equal(
      await semantics.interaction.questions.answerContinued(MAIN, 'm3b-timed-question-call', answer),
      'not-continued',
      'a repeated late answer is refused after settlement',
    )
    assert.equal(hostSession.snapshotEvents().filter(event => event.type === 'user/message'
      && (event.data as { readonly source?: { readonly kind?: unknown } }).source?.kind === 'user-question-reply').length,
    1, 'the repeated answer never reaches the Host log')
  } finally {
    reference.release()
    semantics.dispose()
    await runtime.dispose()
  }
})

test('the M3 composition REUSES the existing userQuestions service (never a second mount)', { timeout: 120_000 }, async (t) => {
  // `@deepseek-ai/dsh-base` already mounts `id: user-questions ->
  // @deepseek-ai/dsh-user-questions`, and this bundle layers on top of that
  // base without disabling it. The M3 additive closure therefore must not
  // mount a second service: the Host's stable Typert binding has to be the
  // very same one after the composition (the additive closure mounts no
  // second service).
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life)
  const before = (host.ctx.get('userQuestions') as { typertRemote?: unknown } | undefined)?.typertRemote
  assert.ok(before !== undefined, 'the fixture Host already provides the rc.2 userQuestions service')

  const { runtime, semantics } = await compose(host)
  try {
    const after = (host.ctx.get('userQuestions') as { typertRemote?: unknown } | undefined)?.typertRemote
    assert.equal(after, before, 'the composition reuses the existing service binding')
    // The Remote Client still reaches the namespace that binding publishes.
    assert.equal(typeof semantics.interaction.questions.onRequest, 'function')
  } finally {
    semantics.dispose()
    await runtime.dispose()
  }
  const afterDispose = (host.ctx.get('userQuestions') as { typertRemote?: unknown } | undefined)?.typertRemote
  assert.equal(afterDispose, before, 'disposal leaves the Host service untouched')
})

test('the Remote question subscription follows a REAL reconnect', { timeout: 120_000 }, async (t) => {
  // The contract the adapter claims must hold against the real Client, not only
  // a fake: a generation change notifies the consumer (which re-reads the
  // fenced snapshot), and authority is restored on the new generation.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life)
  await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
  const { runtime, semantics } = await compose(host)
  const reference = runtime.client.sessions.retain(SessionId(MAIN), { source: 'controllerOperation' })
  await reference.ready

  const first = runtime.client.connection.generation.getSnapshot()
  assert.notEqual(first, undefined)
  assert.notEqual(semantics.interaction.questions.snapshot(MAIN), undefined,
    'authority to present while connected')

  let notifications = 0
  const off = semantics.interaction.questions.subscribe(MAIN, () => { notifications += 1 })
  try {
    assert.ok(off !== undefined, 'the real Client provides the observation seam')
    runtime.client.connection.reconnect()
    await waitFor('a different connection generation', () =>
      runtime.client.connection.generation.getSnapshot()?.id !== first?.id)
    await waitFor('the generation change to notify the question surface', () => notifications >= 1)
    // Authority comes back on the new generation (the fenced read answers
    // again), so the consumer's reconcile can re-derive reachability.
    await waitFor('authority on the new generation', () =>
      semantics.interaction.questions.snapshot(MAIN) !== undefined)
  } finally {
    off?.()
    reference.release()
    await runtime.dispose()
  }
})

test('the assembled M3-3B Remote backend serves config + archive over the real Host/Client graph', { timeout: 120_000 }, async (t) => {
  // The M3-3B integrated same-Host qualification: ONE real rc.2 Host Context ->
  // the real experimental Client runtime -> `createRemoteBackendRuntime(...)`
  // with the composition-owned carrier fetch. The earlier suites prove the
  // adapters against structural fakes; this proves the ASSEMBLY over the real
  // wire.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { configPlane: true })
  await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
  seedTurn(host, MAIN, {
    turn: 1,
    prompt: 'archive me',
    response: 'archived answer',
    usage: { inputTokens: 7, outputTokens: 3 },
  })
  // Deliberately NOT `compose(...)`: that would also build an M3A semantic
  // bundle over this same Client graph, and the closure evidence must carry
  // exactly ONE M3 wiring — the one `createRemoteBackendRuntime` assembles.
  const runtime = await composeRuntime(host)
  const assembled = await createRemoteBackendRuntime({
    runtime: runtime.client,
    promptSerializer: stubSerializer(),
    fetch: runtime.host.carrier.fetch,
  })
  const reference = runtime.client.sessions.retain(SessionId(MAIN), { source: 'controllerOperation' })
  await reference.ready
  try {
    // The real wire is served through the Remote backend.
    assert.equal(assembled.backend.kind, 'remote')

    // 2. Config over the REAL generated settings Remote with the
    // production-equivalent config plane mounted: the mirror reached the
    // official settings namespace (the namespace-loss P1 fixed in the port),
    // committed its first describe, and a REAL write is followed by the
    // authoritative Host read.
    assert.equal(assembled.backend.config.configReadiness(), 'ready', 'the first real describe committed')
    const tuiSettings = assembled.backend.config.tuiSettings
    assert.ok(tuiSettings !== undefined, 'the settings section is served over the wire')
    const before = tuiSettings.get()
    const nextTheme = before.theme === 'dark' ? 'light' : 'dark'
    await tuiSettings.replace({ ...before, theme: nextTheme })
    assert.equal(tuiSettings.get().theme, nextTheme, 'the authoritative re-read sees the Host mutation')
    assert.equal(assembled.backend.config.configReadiness(), 'ready', 'and the mirror stays current')
    await tuiSettings.replace(before)
    assert.equal(tuiSettings.get().theme, before.theme, 'and the revert is authoritative too')

    // 2b. The official revision fence itself — the property the whole-document
    // writer relies on when it passes the revision its ops were RECONCILED
    // against. A mutate carrying a revision the live document already moved past
    // is REFUSED and the concurrent value is preserved, over the REAL settings
    // plane; the adapter-level stale-diff equivalence is locked in
    // `test/domain/remote-config-port.test.ts`.
    const hostSettings = (host.ctx as unknown as {
      settings: {
        describe(): readonly { ns: string; value?: { theme?: string }; revision?: number }[]
        mutate(ns: string, ops: readonly { op: string; path: readonly string[]; value?: unknown }[], revision?: number): Promise<unknown>
      }
    }).settings
    const anchored = hostSettings.describe().find(entry => entry.ns === 'pi-tui-preferences')
    assert.ok(anchored !== undefined, 'the canonical preferences namespace is served by the real settings plane')
    assert.notEqual(anchored.revision, undefined, 'and the real descriptor carries a revision')
    const staleRevision = anchored.revision
    const externalTheme = anchored.value?.theme === 'dark' ? 'light' : 'dark'
    await hostSettings.mutate('pi-tui-preferences', [{ op: 'set', path: ['theme'], value: externalTheme }], undefined)
    await assert.rejects(
      async () => {
        await hostSettings.mutate('pi-tui-preferences', [{ op: 'set', path: ['theme'], value: 'stale-write' }], staleRevision)
      },
      (error: unknown) => {
        assert.match(
          String((error as { message?: unknown })?.message ?? error),
          /revision|conflict|changed/u,
          'the refusal names the moved revision',
        )
        return true
      },
    )
    const settled = hostSettings.describe().find(entry => entry.ns === 'pi-tui-preferences')
    assert.equal(settled?.value?.theme, externalTheme, 'the stale write never reached the document')

    // 3. Archive over the REAL Host route: the composition carrier fetch reaches
    // `/api/session.export` for real (never a fake fetch), and the returned ZIP
    // is unpacked here to prove the whole chain carried the ACTUAL durable log
    // of this AgentLoop-backed Session: seeded prompt and answer, in the root
    // entry the upstream exporter names. The fail-closed classification (absent
    // Session → `none`, missing services → `unavailable`, any other failure →
    // thrown) is locked separately in `test/runtime/remote/remote-session-archive.vitest.ts`.
    const opened = await assembled.backend.sessionArchive.open(MAIN)
    assert.ok(opened.kind === 'ready', `the Host serves a real archive (got ${opened.kind})`)
    assert.equal(opened.artifact.filename, sessionLogZipFilename(MAIN), 'the upstream archive filename')
    const chunks: Uint8Array[] = []
    const reader = opened.artifact.stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done === true) break
      chunks.push(next.value)
    }
    const archiveBytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
    let archiveOffset = 0
    for (const chunk of chunks) {
      archiveBytes.set(chunk, archiveOffset)
      archiveOffset += chunk.byteLength
    }
    const archiveEntries = unzipEntries(archiveBytes)
    const rootLog = archiveEntries.get(SESSION_LOG_FILENAME)
    assert.ok(rootLog !== undefined,
      `the archive carries the root session log (entries: ${[...archiveEntries.keys()].join(', ') || 'none'})`)
    const logText = new TextDecoder().decode(rootLog)
    assert.match(logText, /archive me/u, 'the ZIP carries the seeded prompt')
    assert.match(logText, /archived answer/u, 'the ZIP carries the seeded answer')

    // 3b. Official Session Markdown over the REAL authenticated Host route:
    // the exact `/api/session.markdown` GET is served by the mounted official
    // plugin, the Host `readSession` snapshot supplies the body and the bytes
    // equal the same snapshot formatted locally. The read is an observation —
    // it appends no event and starts no Agent.
    const markdownRead = await assembled.backend.sessionMarkdown.read(MAIN)
    assert.ok(markdownRead.kind === 'ready', `the Host serves a real Markdown transcript (got ${markdownRead.kind})`)
    const markdownSession = host.ctx.sessions.get(SessionId(MAIN)) as unknown as {
      snapshotEvents(): Array<{ type: string }>
    }
    const eventCountBefore = markdownSession.snapshotEvents().length
    const officialSnapshot = await (host.ctx as unknown as {
      sessionQuery: { readSession(id: unknown): Promise<{ events: readonly never[] }> }
    }).sessionQuery.readSession(SessionId(MAIN))
    const officialMetadata = await (host.ctx as unknown as {
      sessionPersistence: { stat(id: unknown): Promise<{ location?: { path?: string } } | undefined> }
    }).sessionPersistence.stat(SessionId(MAIN))
    assert.equal(
      markdownRead.markdown,
      formatSessionMarkdown(officialSnapshot.events, officialMetadata?.location?.path),
      'the wire bytes are the official formatter output for the same Host snapshot',
    )
    assert.match(markdownRead.markdown, /> archive me/u, 'the user question is a blockquote')
    assert.match(markdownRead.markdown, /archived answer/u, 'the final answer is present')
    assert.equal(markdownRead.markdown.endsWith('\n'), true, 'exactly one trailing LF')
    assert.doesNotMatch(markdownRead.markdown, /^## User$/mu, 'the retired Client-local formatter never ran')
    assert.equal(markdownSession.snapshotEvents().length, eventCountBefore,
      'the Markdown read appends no Host event')

    // An unknown Session id is NOT a fabricated empty transcript: the official
    // route proves the Session absent and the port reports `none`.
    const missing = await assembled.backend.sessionMarkdown.read('m3a-does-not-exist')
    assert.equal(missing.kind, 'none', 'a missing Session is classified none, never ready')

    // 3c. Fork-inherited prefix over the REAL route: a live fork carries the
    // parent's complete committed prefix plus its own child turn. The read is
    // independent of the Client's visible window — the Client is never bound
    // to the fork; the Host corpus supplies the whole logical log.
    const FORK = 'm3a-fork'
    const forkBoundary = (markdownSession.snapshotEvents() as readonly { type: string; seq?: number }[])
      .filter(event => event.type === 'turn/end').at(-1)?.seq
    assert.ok(forkBoundary !== undefined, 'the parent has a completed turn to fork')
    const observation = await (host.ctx.get('sessionQuery') as unknown as {
      observeSession(id: unknown): Promise<{
        readonly data: { fork(id: unknown, options: { at: number; meta: Record<string, unknown> }): Promise<unknown> }
        [Symbol.dispose](): void
      }>
    }).observeSession(SessionId(MAIN))
    let fork: {
      readonly header: { readonly isSeeded: boolean }
      append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    }
    try {
      const childData = await observation.data.fork(SessionId(FORK), { at: forkBoundary, meta: {} })
      const prepared = host.ctx.sessions.prepare(childData as never, { mode: 'create' })
      host.ctx.sessions.enter(prepared)
      host.ctx.sessions.announce(prepared)
      fork = prepared as unknown as typeof fork
    } finally {
      observation[Symbol.dispose]()
    }
    assert.equal(fork.header.isSeeded, true, 'the fork carries a fork-inherited prefix')
    fork.append('turn/start', { turn: 2 })
    fork.append('step/start', { turn: 2, step: 1 })
    fork.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'forked question' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    fork.append('assistant/message', {
      turn: 2,
      step: 1,
      message: {
        id: MessageId(`${FORK}-assistant`),
        role: 'assistant',
        content: [{ type: 'text', text: 'forked answer' }],
        source: { kind: 'model', provider: 'smoke', model: 'smoke-model' },
      },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 1 },
    }, { surfaceOp: 'append' })
    fork.append('step/end', { turn: 2, step: 1 })
    fork.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const forkSnapshot = await (host.ctx as unknown as {
      sessionQuery: { readSession(id: unknown): Promise<{ events: readonly never[]; inheritedEventCount: number }> }
    }).sessionQuery.readSession(SessionId(FORK))
    assert.ok(forkSnapshot.inheritedEventCount > 0,
      'the fork snapshot reports its inherited event prefix')
    const forkMetadata = await (host.ctx as unknown as {
      sessionPersistence: { stat(id: unknown): Promise<{ location?: { path?: string } } | undefined> }
    }).sessionPersistence.stat(SessionId(FORK))
    const forkRead = await assembled.backend.sessionMarkdown.read(FORK)
    assert.ok(forkRead.kind === 'ready', `the fork Markdown read is ready (got ${forkRead.kind})`)
    assert.equal(forkRead.markdown, formatSessionMarkdown(forkSnapshot.events, forkMetadata?.location?.path),
      'the fork body is the official formatter output over the inherited+own snapshot')
    assert.match(forkRead.markdown, /> archive me/u, 'the inherited parent question is present')
    assert.match(forkRead.markdown, /archived answer/u, 'the inherited parent answer is present')
    assert.match(forkRead.markdown, /> forked question/u, 'the child turn is present')
    assert.match(forkRead.markdown, /forked answer/u)
    assert.equal(runtime.client.sessions.binding(SessionId(FORK)), undefined,
      'the read did not depend on a Client-visible window for the fork')

    // 3d. A genuinely COLD persisted Session (created through the official
    // persistence owner, never live in the sessions store) is readable by the
    // same official route. This proves the export needs no Agent and no
    // visible window.
    const COLD = 'm3a-cold'
    const coldPersistence = (host.ctx as unknown as {
      sessionPersistence: {
        create(header: unknown): Promise<{
          append(events: readonly unknown[]): Promise<void>
          flush(): Promise<void>
          close(): Promise<void>
        }>
      }
    }).sessionPersistence
    const coldHandle = await coldPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: SessionId(COLD),
      createdAt: 1_700_000_000_000,
      cwd: host.anchorDir,
      isSeeded: false,
    })
    try {
      await coldHandle.append([
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
        {
          type: 'user/message', seq: 2, time: 2, surfaceOp: 'append',
          data: createUserMessage({ content: [{ type: 'text', text: 'cold question' }], source: { kind: 'user' } }),
        },
        {
          type: 'assistant/message', seq: 3, time: 3, surfaceOp: 'append',
          data: {
            turn: 1,
            step: 1,
            message: {
              id: MessageId(`${COLD}-assistant`),
              role: 'assistant',
              content: [{ type: 'text', text: 'cold answer' }],
              source: { kind: 'model', provider: 'smoke', model: 'smoke-model' },
            },
            stream: [],
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        },
        { type: 'step/end', seq: 4, time: 4, data: { turn: 1, step: 1 } },
        { type: 'turn/end', seq: 5, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
      ])
      await coldHandle.flush()
    } finally {
      await coldHandle.close()
    }
    assert.equal(host.ctx.sessions.get(SessionId(COLD)), undefined,
      'the cold Session is NOT live in the sessions store')
    // Direct observation first: surface the exact Host read failure if any.
    const coldSnapshot = await (host.ctx as unknown as {
      sessionQuery: { readSession(id: unknown): Promise<{ events: readonly never[] }> }
    }).sessionQuery.readSession(SessionId(COLD))
    assert.ok(coldSnapshot.events.length > 0)
    const coldRead = await assembled.backend.sessionMarkdown.read(COLD)
    assert.ok(coldRead.kind === 'ready', `the cold Markdown read is ready (got ${coldRead.kind})`)
    assert.match(coldRead.markdown, /> cold question/u, 'the cold committed question is exported')
    assert.match(coldRead.markdown, /cold answer/u, 'the cold committed answer is exported')
    assert.equal(host.ctx.sessions.get(SessionId(COLD)), undefined,
      'reading the Markdown did not materialize an Agent/Session')

    // 4. The ONE M3 wiring here is the assembly's own: it serves the adapter
    // INSTANCE it built, never a second one constructed inside
    // `createRemoteBackend` (the pass-through could be replaced by a rebuilt
    // adapter).
    assert.equal(
      assembled.backend.interaction,
      assembled.semantics.interaction,
      'the backend serves the assembly\'s own interaction adapter',
    )

    // 5. Reverse disposal: the adapters go first, then the Client/Context, and
    // the borrowed Client stays usable in between — the adapters own only their
    // own state.
    assembled.dispose()
    assembled.dispose()
    const survivor = runtime.client.sessions.retain(SessionId(MAIN), { source: 'controllerOperation' })
    await survivor.ready
    survivor.release()
  } finally {
    reference.release()
    assembled.dispose()
    await runtime.dispose()
  }
})

test('the REAL /settings workspace commits through the Remote adapter over the wire and verifies by the authoritative re-read', { timeout: 120_000 }, async (t) => {
  // The Remote ASSEMBLED UI path the acceptance requires: the command's
  // `ConfigPort.tuiSettings` IS the Remote adapter over the real generated
  // transport, the UI is the real `TuiApp` on a virtual terminal, and the
  // authoritative sink is the real Host settings plane. Nothing here is a
  // hand-rolled settings object.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { configPlane: true, captureTuiRowConfig: true })
  await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
  const runtime = await composeRuntime(host)
  // Register every resource for teardown the moment it EXISTS: an exception
  // after the Client runtime came up must still release the reference,
  // dispose the adapters and stop the Client BEFORE the Host fixture goes
  // away. A skipped cleanup leaves the Connection reconnecting against a
  // dead Host and the test process never settles.
  let disposeAssembled: (() => void) | undefined
  let releaseReference: (() => void) | undefined
  let disposeFixture: (() => void) | undefined
  try {
    const assembled = await createRemoteBackendRuntime({
      runtime: runtime.client,
      promptSerializer: stubSerializer(),
      fetch: runtime.host.carrier.fetch,
    })
    disposeAssembled = () => { assembled.dispose() }
    const reference = runtime.client.sessions.retain(SessionId(MAIN), { source: 'controllerOperation' })
    releaseReference = () => { reference.release() }
    await reference.ready
    const config = assembled.backend.config
    const fixture = await mountSettingsWorkspace(host.anchorDir, config, 'remote')
    disposeFixture = () => { fixture.dispose() }
    assert.equal(config.configReadiness(), 'ready', 'the Remote mirror reached the Host settings plane')
    const tuiSettings = config.tuiSettings
    assert.ok(tuiSettings !== undefined, 'the settings section is served over the wire')

    assert.equal(tuiSettings.get().displayPreset, 'compact', 'the fresh Host serves the new default')
    // This standalone workspace fixture does not run the runner's startup
    // resolution; align its runtime with the real persisted preference.
    fixture.app.setDisplayPreset('compact')
    await fixture.open()
    await fixture.selectCategory('Conversation')
    await fixture.key('\r') // L0 -> L1
    await fixture.key('\r') // writable L1 -> L2 inline choice
    const initialChoice = fixture.view().replace(/\s+/gu, ' ')
    assert.match(initialChoice, /Transcript display/)
    assert.match(initialChoice, /Persisted compact/)
    await fixture.key('\x1b[A') // compact -> full, still only a preview
    assert.match(fixture.view(), /> full/)
    await fixture.key('\r') // explicit confirm
    await fixture.settleUntil(/Status\s+Verified/, 'the display-preset write')

    assert.match(fixture.view(), /Status\s+Verified/, `the UI verified the commit:\n${fixture.view()}`)
    // The REAL Host document changed — the mirror's re-read is not the only witness.
    const hostDescriptor = (): { readonly ns: string; readonly value?: Record<string, unknown>; readonly user?: unknown } | undefined =>
      (host.ctx as unknown as {
        settings: { describe(): readonly { ns: string; value?: Record<string, unknown>; user?: unknown }[] }
      }).settings.describe().find(entry => entry.ns === 'pi-tui-preferences')
    /** The same read through the SAVED UNBOUND original, for a case that has an
     *  injected read failure armed on the live service. */
    const hostDescriptorUnpatched = (): Record<string, unknown> | undefined => {
      const descriptor = (originalDescribe.call(forms) as readonly {
        readonly ns: string
        readonly value?: Record<string, unknown>
      }[]).find(entry => entry.ns === 'pi-tui-preferences')
      return descriptor?.value
    }
    const descriptor = hostDescriptor()
    assert.equal(descriptor?.value?.displayPreset, 'full', 'the Host authority carries the new preset')
    // The USER layer owns exactly the written field — the whole document was not
    // pinned by the merge (W-11 through the real Host).
    const user = descriptor?.user as Record<string, unknown> | undefined
    assert.equal(user?.displayPreset, 'full', 'and only that field reached the USER layer')
    assert.equal(user?.theme, undefined, 'no other field was pinned')
    assert.equal(tuiSettings.get().displayPreset, 'full', 'and the authoritative Remote re-read agrees')
    assert.equal(config.configReadiness(), 'ready', 'the mirror stayed current through the write')

    // ── the SAME chain must also REFUSE over the real wire, and must never attribute a
    // rejection it cannot prove. The Host service is patched in place (the unbound
    // originals are restored in the finally), so the failure really happens on the
    // production read/write path.
    const forms = (host.ctx as unknown as {
      settings: {
        describe(...args: never[]): unknown
        mutate(...args: never[]): Promise<unknown>
      }
    }).settings
    const originalDescribe = forms.describe
    const originalMutate = forms.mutate
    let failMutate = false
    let failRefresh = false
    forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
      if (failMutate) {
        failMutate = false
        throw Object.assign(new Error('settings write refused (injected)'), { code: 'gateway/bad-request' })
      }
      const accepted = originalMutate.apply(this, args)
      // Arm the authoritative refresh from the moment THIS write is ACCEPTED (the
      // service's own pre-write reads are already done) and keep failing until the
      // assertion has run: the post-settlement read — the adapter's own or the
      // invalidation-triggered one — then really cannot complete.
      void Promise.resolve(accepted).then(() => { failRefresh = true })
      return accepted
    }
    forms.describe = function (this: unknown, ...args: never[]): unknown {
      if (failRefresh) throw new Error('settings read unavailable (injected)')
      return originalDescribe.apply(this, args)
    }
    /** Reopen the choice and move from Full to Focus (the display candidates are the
     *  fixed `full, compact, focus` vocabulary and the choice starts on the persisted
     *  one), then confirm and wait for the settlement the write must reach. */
    const chooseFocusPreset = async (expected: RegExp, label: string): Promise<void> => {
      await fixture.key('\r')
      assert.match(fixture.view().replace(/\s+/gu, ' '), /Choose value/)
      await fixture.key('\x1b[B') // full -> compact
      await fixture.key('\x1b[B') // compact -> focus
      assert.match(fixture.view(), /> focus/, `the highlighted candidate is Focus:\n${fixture.view()}`)
      await fixture.key('\r')
      await fixture.settleUntil(expected, label)
    }
    try {
      // A refused official mutate is a REFUSAL: the UI says so and the Host is intact.
      failMutate = true
      await chooseFocusPreset(/Status\s+Not saved/, 'the refused display-preset write')
      const refusedFrame = fixture.view().replace(/\s+/gu, ' ')
      // The details column interleaves its own labels between the sentence
      // fragments, so assert the three facts independently instead of one
      // column-layout-dependent sentence.
      for (const fragment of [
        'Not saved · the display preset is',
        'settings.mutate(pi-tui-preferences)',
        'settings write refused',
      ]) {
        assert.ok(refusedFrame.includes(fragment), `a refused write must report "${fragment}":\n${fixture.view()}`)
      }
      assert.equal(hostDescriptor()?.value?.displayPreset, 'full', 'the refused write never reached the Host')

      // A rejected write whose authoritative readback cannot complete must never be
      // called `Not saved`, and must never be called `Verified`: the official service
      // applies the edit and then performs its OWN post-write describe, so a failure of
      // that read reaches the client as a failed `settings.mutate` even though the write
      // may have committed. The adapter re-reads the authority on that failure and the
      // workspace attributes the outcome from it — here the authority already carries the
      // requested value, which proves the value is in place but never that THIS request
      // was accepted, so the outcome is `Outcome unknown`. The Host state and that
      // classification are asserted TOGETHER.
      await chooseFocusPreset(/Status\s+Outcome unknown/, 'the write whose readback could not complete')
      const hostAfter = hostDescriptorUnpatched()
      const unverifiedFrame = fixture.view().replace(/\s+/gu, ' ')
      assert.equal(hostAfter?.displayPreset, 'focus', 'the Host authority really committed the write')
      // The CLIENT cannot attribute the rejection (the failure may precede or follow
      // the commit), so the outcome is stated as unknown — never an acceptance it
      // cannot prove (the "Commit accepted" wording is reserved for a write that
      // RETURNED SUCCESS with an unavailable readback) and never a refusal.
      assert.match(
        unverifiedFrame,
        /Outcome unknown ·/,
        `a rejected write whose readback could not complete is neither accepted nor refused:\n${fixture.view()}`,
      )
      assert.doesNotMatch(unverifiedFrame, /Not saved · the display preset/,
        `and it is not misreported as a refusal:\n${fixture.view()}`)
    } finally {
      failRefresh = false
      failMutate = false
      forms.describe = originalDescribe
      forms.mutate = originalMutate
    }

    // L4 parity witness: use the SAME real Host, namespace and field in both
    // directions. The production Direct adapter observes the Remote UI commit,
    // writes that field back through SettingsForms, and the production Remote
    // adapter refreshes the authoritative result over the generated Client.
    const rowConfig = (globalThis as { __m3aPreferencesConfig?: unknown }).__m3aPreferencesConfig
    assert.ok(rowConfig !== undefined, 'the mounted canonical preferences row exposed its resolved Config references')
    const directForms = host.ctx.get('settings') as SettingsFormsLike | undefined
    assert.ok(directForms !== undefined, 'the official Host settings service is mounted')
    const directSettings = new DirectTuiSettings(rowConfig as TuiConfigRefs, directForms)
    assert.ok(config instanceof RemoteConfigPort, 'the assembled Remote backend uses the production config adapter')
    assert.equal(directSettings.get().displayPreset, 'focus', 'Direct observes the Remote-committed value from the same Host')
    await directSettings.replace({ ...directSettings.get(), displayPreset: 'full' })
    const pairedDescriptor = hostDescriptor()
    assert.equal(pairedDescriptor?.value?.displayPreset, 'full', 'Direct writes the same Host field')
    const pairedUser = pairedDescriptor?.user as Record<string, unknown> | undefined
    assert.equal(pairedUser?.displayPreset, 'full', 'the same USER-owned field is updated')
    assert.equal(pairedUser?.theme, undefined, 'the Direct write does not pin an unrelated field')
    assert.equal(directSettings.get().displayPreset, 'full', 'the Direct volatile reference follows its commit')
    await config.describe()
    assert.equal(tuiSettings.get().displayPreset, 'full', 'Remote refresh reads the Direct-committed value from the same Host')
    assert.equal(config.configReadiness(), 'ready', 'both adapters remain current after the paired writes')
  } finally {
    // Each cleanup runs even when an earlier one throws: a broken UI teardown
    // must never leave the Client adapters or the Client runtime alive.
    try {
      disposeFixture?.()
    } finally {
      try {
        releaseReference?.()
      } finally {
        try {
          disposeAssembled?.()
        } finally {
          await runtime.dispose()
        }
      }
    }
  }
})

test('the REAL Host-owned Direct settings authority drives the /settings workspace (Theme → Host commit → authoritative re-read → Verified)', { timeout: 120_000 }, async (t) => {
  // The Direct counterpart of P16, over the SAME real Host config plane: the settings
  // port is the production `DirectConfigPort` whose `tuiSettings` is the production
  // `DirectTuiSettings` — built EXACTLY as `src/app/bootstrap.ts` builds it, from the
  // mounted `tui-app` plugin's own resolved volatile Config references and the official
  // Host `SettingsForms` service. The Host commit therefore lands in the real
  // profile-backed document, and the UI verifies against that authority.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { configPlane: true, captureTuiRowConfig: true })
  const rowConfig = (globalThis as { __m3aPreferencesConfig?: unknown }).__m3aPreferencesConfig
  assert.ok(rowConfig !== undefined, 'the mounted canonical preferences row exposed its resolved Config references')
  const forms = host.ctx.get('settings') as SettingsFormsLike | undefined
  assert.ok(forms !== undefined, 'the official Host settings service is mounted')
  const settings = new DirectTuiSettings(rowConfig as TuiConfigRefs, forms)
  const port = new DirectConfigPort(host.ctx as never, settings, () => undefined)
  const fixture = await mountSettingsWorkspace(host.anchorDir, port, 'direct')
  const hostDescriptor = (): { readonly ns: string; readonly value?: Record<string, unknown>; readonly user?: unknown } | undefined =>
    (host.ctx as unknown as {
      settings: { describe(): readonly { ns: string; value?: Record<string, unknown>; user?: unknown }[] }
    }).settings.describe().find(entry => entry.ns === 'pi-tui-preferences')
  try {
    assert.equal(port.configReadiness(), 'ready', 'Direct reads hit the in-process Host authority')
    assert.equal(settings.get().theme, 'auto', 'the profile schema default is the live reference value')

    await fixture.open()
    await fixture.selectCategory('Appearance')
    await fixture.key('\r') // L0 -> L1
    await fixture.key('\r') // writable L1 -> L2 inline choice
    assert.match(fixture.view(), /Configured theme/)
    const choiceFrame = fixture.view().replace(/\s+/gu, ' ')
    assert.match(choiceFrame, /Choose value/)
    assert.match(choiceFrame, /> auto/)
    assert.equal(settings.get().theme, 'auto', 'entering the choice is preview-only')
    // Pick a value that really CHANGES the runtime: the fresh TuiApp is painted dark,
    // so `light` proves the apply reached the live surface (and `auto` would leave the
    // terminal detection to decide).
    await fixture.key('\x1b[B') // auto -> dark
    await fixture.key('\x1b[B') // dark -> light
    assert.match(fixture.view(), /> light/)
    await fixture.key('\r') // confirm
    await fixture.settleUntil(/Status\s+Verified/, 'the theme write')
    assert.match(
      fixture.view().replace(/\s+/gu, ' '),
      /Status Verified · the authoritative read agrees/,
      `the UI verified the commit:\n${fixture.view()}`,
    )
    assert.match(fixture.view(), /Runtime\s+light/, 'the Detail names the runtime fact it applied')
    assert.equal(fixture.app.currentTheme(), 'light', 'and the live surface really changed')

    // The REAL Host authority: the effective value, the USER layer that owns exactly
    // the written field, the live volatile references and the profile document.
    const descriptor = hostDescriptor()
    assert.equal(descriptor?.value?.theme, 'light', 'the Host effective value carries the change')
    const user = descriptor?.user as Record<string, unknown> | undefined
    assert.equal(user?.theme, 'light', 'and the USER layer owns exactly that field')
    assert.equal(user?.displayPreset, undefined, 'no other field was pinned by the write')
    assert.equal(settings.get().theme, 'light', 'the live Config references followed the Host commit')
    const patch = readFileSync(join(host.workRoot, 'profile', 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /theme: light/, `the profile document really carries it:\n${patch}`)
  } finally {
    fixture.dispose()
  }
})

test('the official Web settings Remotes and /settings page use the same Host authority', { timeout: 120_000 }, async (t) => {
  // L5: one real Cordis Host with official SettingsForms/ConfigEditor/Web rows,
  // two generated Client Contexts and the generated settings/credentials faces.
  // PRODUCTION PREREQUISITES REPRODUCED: one profile manifest, its bundle patch,
  // the official Loader/ConfigEditor/SettingsForms, LocalCredentials, SettingsController,
  // and the generated Client settings/credentials namespaces.
  // TEST STAND-INS: the outer HTTP fetch only; the carrier is the historical
  // test-only in-process transport, not an OS split-process or packaged artifact.
  // DELIBERATELY ABSENT: external credentials/network, a physical terminal and
  // the user's real DSH_HOME/profile.
  // L6 below adds the mounted TUI.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { configPlane: true, webProviderPlane: true })
  const forms = host.ctx.get('settings') as {
    describe(...args: never[]): readonly { ns: string; value?: Record<string, unknown>; revision?: number }[]
    mutate(...args: never[]): Promise<unknown>
  }
  const initialSections = forms.describe()
  for (const ns of ['web', 'web-deepseek-api']) {
    const section = initialSections.find(entry => entry.ns === ns)
    assert.ok(section !== undefined, `the official Loader profile mounted ${ns}`)
    assert.equal(typeof section.revision, 'number', `${ns} carries the Host revision`)
  }
  const credentialHost = host.ctx.get('credentials') as {
    set(ref: string, value: string): Promise<void>
    unset(ref: string): Promise<void>
  }
  await credentialHost.set(credentialRef('DEEPSEEK_API_KEY'), 'f3-isolated-test-secret')

  const runtime = await composeRuntime(host)
  const assembled = await createRemoteBackendRuntime({
    runtime: runtime.client,
    promptSerializer: stubSerializer(),
    fetch: runtime.host.carrier.fetch,
  })
  let secondClient: Awaited<ReturnType<typeof createRemoteClientRuntime>> | undefined
  let secondAssembled: Awaited<ReturnType<typeof createRemoteBackendRuntime>> | undefined
  let fixture: Awaited<ReturnType<typeof mountSettingsWorkspace>> | undefined
  try {
    const config = assembled.backend.config
    const remoteConfig = config as RemoteConfigPort
    assert.equal(config.configReadiness(), 'ready')
    assert.equal(config.credentials.available(), true, 'the generated credential Remote is available on this generation')
    assert.equal(config.web.available(), true)
    assert.deepEqual(withoutWebAuthority(await config.web.read()), {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: {
        search: { baseId: 'deepseek-official', userSet: false, userId: undefined },
        fetch: { baseId: 'http', userSet: false, userId: undefined },
      },
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: true, source: 'file' },
    })
    const credentialProjection = JSON.stringify(await config.web.read())
    assert.doesNotMatch(credentialProjection, /f3-isolated-test-secret/u,
      'the generated credentials.describe result contains metadata only')
    const credentialProvider = host.ctx.get('credentials') as {
      describe(...args: never[]): Promise<unknown>
    }
    const originalCredentialDescribe = credentialProvider.describe
    credentialProvider.describe = function (this: unknown): Promise<unknown> {
      return Promise.reject(new Error('f3 credential authority unavailable'))
    }
    try {
      await assert.rejects(config.web.read(), /credentials\.describe\(DEEPSEEK_API_KEY\).*f3 credential authority unavailable/u)
    } finally {
      credentialProvider.describe = originalCredentialDescribe
    }

    await config.web.setSearchProvider('deepseek-search-api', await webCaptureOf(config))
    await config.web.setFetchProvider('deepseek-fetch-api', await webCaptureOf(config))
    await config.web.setSearchApiCount(20, await webCaptureOf(config))
    await config.web.setSendOriginalQuestion(false, await webCaptureOf(config))
    // rc.2's API writes are the two official billing enums: each CAS lands on
    // its exact `web-deepseek-api` field and both stay independent.
    await config.web.setSearchBilling('account', await webCaptureOf(config))
    await config.web.setFetchBilling('api-key', await webCaptureOf(config))
    assert.deepEqual(withoutWebAuthority(await config.web.read()), {
      searchProvider: 'deepseek-search-api',
      fetchProvider: 'deepseek-fetch-api',
      providerSelection: {
        search: { baseId: 'deepseek-official', userSet: true, userId: 'deepseek-search-api' },
        fetch: { baseId: 'http', userSet: true, userId: 'deepseek-fetch-api' },
      },
      api: { searchBilling: 'account', fetchBilling: 'api-key', count: 20, sendOriginalQuestion: false },
      advanced: {},
      credential: { configured: true, source: 'file' },
    }, 'all generated settings mutations are authoritative on read-back')
    const hostValues = forms.describe()
    assert.equal(hostValues.find(entry => entry.ns === 'web')?.value?.searchProvider, 'deepseek-search-api')
    assert.equal(hostValues.find(entry => entry.ns === 'web')?.value?.fetchProvider, 'deepseek-fetch-api')
    assert.equal(hostValues.find(entry => entry.ns === 'web-deepseek-api')?.value?.count, 20)
    assert.equal(hostValues.find(entry => entry.ns === 'web-deepseek-api')?.value?.sendOriginalQuestion, false)
    assert.equal(hostValues.find(entry => entry.ns === 'web-deepseek-api')?.value?.searchBilling, 'account')
    assert.equal(hostValues.find(entry => entry.ns === 'web-deepseek-api')?.value?.fetchBilling, 'api-key')
    const directWeb = new DirectWebProviderConfig(host.ctx as never)
    assert.deepEqual(withoutWebAuthority(await directWeb.read()), withoutWebAuthority(await config.web.read()),
      'Direct and Remote project the same Host fields and credential metadata')

    // The configured provider is the NEXT operation's actual Host authority.
    // Replace only the outer HTTP transport, then call the real ctx.web
    // consumer under its official Agent initiator scope.
    const webAgent = await host.harness.create(SessionId('m6-f3-web-consumer'), undefined, { cwd: host.anchorDir })
    const earlierQuestion = 'earlier private context that must not enter ori_question'
    const triggeringQuestion = 'the current human question for the Web search'
    webAgent.session.append('turn/start', { turn: 1 })
    webAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: earlierQuestion }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    webAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: triggeringQuestion }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    webAgent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const requests: Array<{ url: string; authorization: string | undefined; body: Record<string, unknown> | undefined }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | { readonly url: string }, init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      const headers = new Headers(init?.headers)
      requests.push({
        url,
        authorization: headers.get('authorization') ?? undefined,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined,
      })
      return new Response(JSON.stringify({ results: [{ url: 'https://result.example.test/f3', title: 'F3 result', snippet: 'ok', date: null }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    try {
      const agents = host.ctx.get('agents') as { withInitiator<T>(agent: unknown, operation: () => T): T }
      const web = host.ctx.get('web') as {
        search(request: { query: string }): Promise<{ sources: readonly { url: string }[] }>
      }
      // The Remote-written `account` billing is the official credential claim:
      // with NO signed-in account the real Host search fails closed (no
      // fallback, no dispatched request) instead of silently using the key.
      await assert.rejects(
        agents.withInitiator(webAgent, () => web.search({ query: 'f3 account probe' })),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, 'WEB_PROVIDER_CREDENTIAL_MISSING')
          assert.match((error as { message?: string }).message ?? '', /signed-in DeepSeek account/u)
          return true
        },
        'account billing without an account fails closed',
      )
      assert.equal(requests.length, 0, 'the failed account-billing probe dispatched no request')
      // Switch the SAME capability to `api-key` billing through the port: the
      // real Host search then runs on the API-key credential.
      await config.web.setSearchBilling('api-key', await webCaptureOf(config))
      const result = await agents.withInitiator(webAgent, () => web.search({ query: 'f3 route probe' }))
      assert.deepEqual(result.sources.map(source => source.url), ['https://result.example.test/f3'])
      assert.equal(requests.length, 1)
      assert.equal(requests[0]?.url, 'https://api.deepseek.com/v1/tools/search',
        'the Remote-written provider selects the real Host HTTP route (no endpoint override was ever written)')
      assert.equal(requests[0]?.authorization, 'Bearer f3-isolated-test-secret',
        'the api-key billing sends exactly the API-key credential')
      assert.deepEqual(requests[0]?.body, { query: 'f3 route probe', count: 20, need_content: false },
        'the Remote-written provider uses count 20 and omits ori_question when disabled')

      await config.web.setSendOriginalQuestion(true, await webCaptureOf(config))
      const withOriginalQuestion = await agents.withInitiator(webAgent, () => web.search({ query: 'f3 question probe' }))
      assert.deepEqual(withOriginalQuestion.sources.map(source => source.url), ['https://result.example.test/f3'])
      assert.deepEqual(requests[1]?.body, {
        query: 'f3 question probe',
        count: 20,
        need_content: false,
        ori_question: triggeringQuestion,
      }, 'the Remote-written true value sends only the latest triggering human question')
      assert.doesNotMatch(JSON.stringify(requests[1]?.body), /earlier private context/u,
        'the earlier turn history never enters the Web request')

      await directWeb.setSearchApiCount(21, await captureOf(directWeb))
      assert.equal((await config.web.read())?.api.count, 21,
        'Remote observes the same Host field written by Direct')
      const directConsumer = await agents.withInitiator(webAgent, () => web.search({ query: 'direct parity probe' }))
      assert.deepEqual(directConsumer.sources.map(source => source.url), ['https://result.example.test/f3'])
      assert.deepEqual(requests[2]?.body, {
        query: 'direct parity probe',
        count: 21,
        need_content: false,
        ori_question: triggeringQuestion,
      }, 'the same Host consumer applies the Direct-written value through the unchanged provider')
    } finally {
      globalThis.fetch = originalFetch
    }

    // The second generated Client is an independent Context attached to this
    // same Host. Hold Client A's official Host mutation after its revision was
    // selected, let Client B commit a custom route, then release A into CAS.
    secondClient = await createRemoteClientRuntime({ carrier: runtime.host.carrier })
    secondAssembled = await createRemoteBackendRuntime({
      runtime: secondClient,
      promptSerializer: stubSerializer(),
      fetch: runtime.host.carrier.fetch,
    })
    const secondConfig = secondAssembled.backend.config
    assert.equal(secondConfig.configReadiness(), 'ready')
    assert.equal((await secondConfig.web.read())?.searchProvider, 'deepseek-search-api')
    const originalMutate = forms.mutate
    let releaseA!: () => void
    let announceA!: () => void
    const waitA = new Promise<void>(resolve => { announceA = resolve })
    const release = new Promise<void>(resolve => { releaseA = resolve })
    let held = false
    forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
      const [ns, ops] = args as unknown as [string, readonly { op: string; path: readonly string[]; value?: unknown }[]]
      if (!held && ns === 'web' && ops.some(op => op.path[0] === 'searchProvider' && op.value === 'deepseek-official')) {
        held = true
        announceA()
        return release.then(() => originalMutate.apply(this, args))
      }
      return originalMutate.apply(this, args)
    }
    const staleWrite = config.web.setSearchProvider('deepseek-official', await webCaptureOf(config))
    await waitA
    try {
      const secondSettings = await secondClient.remote.settings.describe()
      assert.equal(secondSettings.ok, true)
      const secondWeb = secondSettings.value.namespaces.find(entry => entry.ns === 'web')
      assert.ok(secondWeb?.revision !== undefined)
      const secondWrite = await secondClient.remote.settings.mutate('web', [
        { op: 'set', path: ['searchProvider'], value: 'custom-f3-route' },
      ], secondWeb.revision)
      assert.equal(secondWrite.ok, true, 'Client B commits through the official generated Settings Remote')
      releaseA()
      const stale = await staleWrite
      assert.equal(stale.kind, 'conflict')
      assert.match(stale.reason, /revision|conflict/u)
    } finally {
      releaseA()
      forms.mutate = originalMutate
    }
    assert.equal(forms.describe().find(entry => entry.ns === 'web')?.value?.searchProvider, 'custom-f3-route',
      'the stale Client A write never overwrote Client B')
    await remoteConfig.describe()
    assert.equal((await config.web.read())?.searchProvider, 'custom-f3-route',
      'Client A refreshes the same Host winner')
    assert.deepEqual(withoutWebAuthority(await directWeb.read()), withoutWebAuthority(await config.web.read()),
      'custom provider ids and credential metadata remain identical in Direct and Remote')

    // Prove that the official Host document-updated event makes Client A's
    // previous mirror stale before its authoritative generated describe settles.
    let eventObserved = false
    let readinessAtEvent: 'ready' | 'stale' | 'unavailable' | undefined
    const offSettingsEvent = runtime.client.remote.$on('settings/document-updated', () => {
      eventObserved = true
      readinessAtEvent = config.configReadiness()
    })
    try {
      const eventBase = await secondClient.remote.settings.describe()
      assert.equal(eventBase.ok, true)
      const eventWeb = eventBase.value.namespaces.find(entry => entry.ns === 'web')
      assert.ok(eventWeb?.revision !== undefined)
      const eventWrite = await secondClient.remote.settings.mutate('web', [
        { op: 'set', path: ['searchProvider'], value: 'custom-f3-event' },
      ], eventWeb.revision)
      assert.equal(eventWrite.ok, true)
      await waitFor('Client A receives the official settings/document-updated event', () => eventObserved)
      assert.equal(readinessAtEvent, 'stale', 'the event invalidates the old Host snapshot synchronously')
      await waitFor('Client A commits the Host document update', () => config.configReadiness() === 'ready')
      assert.equal((await config.web.read())?.searchProvider, 'custom-f3-event',
        'the new generated describe supplies the only current value')
      const refreshedCustomRevision = forms.describe().find(entry => entry.ns === 'web')?.revision
      const customRefusal = await config.web.setSearchProvider('deepseek-search-api', await webCaptureOf(config))
      assert.equal(customRefusal.kind, 'rejected',
        'a stale provider intent entering the Remote setter after mirror refresh is still refused')
      assert.match(customRefusal.reason, /custom route/u)
      assert.equal(forms.describe().find(entry => entry.ns === 'web')?.revision, refreshedCustomRevision,
        'the real generated Remote never dispatches a setter based on the refreshed custom route')
    } finally {
      offSettingsEvent()
    }

    // The real Remote UI must project an unknown Host provider verbatim and
    // remove all confirmation candidates instead of normalizing it to a default.
    const customRevision = forms.describe().find(entry => entry.ns === 'web')?.revision
    assert.notEqual(customRevision, undefined)
    fixture = await mountSettingsWorkspace(host.anchorDir, config, 'remote')
    await fixture.open()
    await fixture.selectCategory('Tools')
    // Tools rows: Visual tools -> Shell execution -> Web Search / Fetch.
    await fixture.key('\r')
    await fixture.key('\x1b[B')
    await fixture.key('\x1b[B')
    await fixture.key('\r')
    assert.match(fixture.view(), /custom-f3-event/u)
    await fixture.key('\r')
    const customDetail = fixture.view()
    assert.match(customDetail, /Current: custom-f3-event/u)
    assert.match(customDetail, /CUSTOM route/u)
    assert.doesNotMatch(customDetail, /› DeepSeek Search API/u,
      'a custom route is never replaceable by another explicit official provider')
    assert.match(customDetail, /› DeepSeek server-side search · deployment default/u,
      'the deployment default is reachable ONLY through the official reset entry')
    assert.match(customDetail, /Confirm \[Enter\]/u, 'the reset entry is really executable')
    assert.equal(forms.describe().find(entry => entry.ns === 'web')?.revision, customRevision,
      'opening the Detail never writes or normalizes the custom Host route')
    fixture.dispose()
    fixture = undefined

    // Restore an official candidate through the second Client's official
    // Settings Remote: the WebProviderConfig rightly refuses to replace a
    // custom route, even when the test is preparing the next UI scenario.
    const restoreSnapshot = await secondClient.remote.settings.describe()
    assert.equal(restoreSnapshot.ok, true)
    const restoreWeb = restoreSnapshot.value.namespaces.find(entry => entry.ns === 'web')
    assert.ok(restoreWeb?.revision !== undefined)
    const restoreResult = await secondClient.remote.settings.mutate('web', [
      { op: 'set', path: ['searchProvider'], value: 'deepseek-official' },
    ], restoreWeb.revision)
    assert.equal(restoreResult.ok, true)
    await remoteConfig.describe()
    assert.equal((await config.web.read())?.searchProvider, 'deepseek-official',
      'the Host changed from the custom route only after a separate explicit writer')
    fixture = await mountSettingsWorkspace(host.anchorDir, config, 'remote')
    await fixture.open()
    await fixture.selectCategory('Tools')
    // Tools rows: Visual tools -> Shell execution -> Web Search / Fetch.
    await fixture.key('\r')
    await fixture.key('\x1b[B')
    await fixture.key('\x1b[B')
    await fixture.key('\r')
    assert.match(fixture.view(), /Web Search Provider/u, 'the existing specialist page is mounted')
    await fixture.key('\r')
    await fixture.key('\x1b[H')
    await fixture.key('\x1b[B')
    assert.match(fixture.view(), /› DeepSeek Search API/u, 'the intended candidate is highlighted before Confirm')
    await fixture.key('\r')
    await fixture.settleUntil(/Current: DeepSeek Search API/u, 'the Remote Web provider write from /settings')
    assert.match(fixture.view(), /Saved/u)
    assert.equal(forms.describe().find(entry => entry.ns === 'web')?.value?.searchProvider,
      'deepseek-search-api', 'the UI-confirmed setting is stored by the official Host authority')

    // Inject one official Host rejection. The generated Settings controller
    // maps an arbitrary Host mutate failure to `settings/rejected`, which
    // cannot prove the profile stayed unchanged (a post-persistence Loader
    // failure has the same shape). The command owner therefore reports
    // `Could not confirm save`, never a proven `Could not save`.
    const formsMutate = forms.mutate
    let failNextMutation = true
    forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
      const [ns] = args as unknown as [string]
      if (failNextMutation && ns === 'web') {
        failNextMutation = false
        return Promise.reject(Object.assign(new Error('f3 injected settings refusal'), { code: 'gateway/bad-request' }))
      }
      return formsMutate.apply(this, args)
    }
    try {
      await fixture.key('\x1b')
      await fixture.key('\r')
      await fixture.key('\x1b[A')
      await fixture.key('\r')
      await fixture.settleUntil(/Could not confirm save/u, 'the rejected Remote Web provider write')
      assert.match(fixture.view(), /The change may have been saved\. Refresh and check\./u)
      assert.doesNotMatch(fixture.view(), /Could not save/u)
      assert.equal(forms.describe().find(entry => entry.ns === 'web')?.value?.searchProvider,
        'deepseek-search-api', 'the rejected write leaves the Host value unchanged')
    } finally {
      forms.mutate = formsMutate
    }

    // The next official write succeeds at the Host, but its Remote read-back
    // is made unavailable. The command owner must report `Could not confirm
    // save`, not Saved or a proven refusal, while the Host's actual committed
    // value remains independently observable through the original unbound
    // method.
    const mutateBeforeReadback = forms.mutate
    const originalDescribe = forms.describe
    let failReadback = false
    forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
      const accepted = mutateBeforeReadback.apply(this, args)
      void Promise.resolve(accepted).then(() => { failReadback = true })
      return accepted
    }
    forms.describe = function (this: unknown, ...args: never[]): ReturnType<typeof originalDescribe> {
      if (failReadback) throw new Error('f3 injected read-back failure')
      return originalDescribe.apply(this, args)
    }
    try {
      await fixture.key('\r')
      await fixture.settleUntil(/Could not confirm save/u, 'the committed Remote Web write with unavailable read-back')
      const authoritative = originalDescribe.call(forms).find(entry => entry.ns === 'web')
      assert.equal(authoritative?.value?.searchProvider, 'deepseek-official',
        'the official Host mutation committed despite the unreadable Remote read-back')
      assert.doesNotMatch(fixture.view(), /Saved|Could not save/u,
        'an unreadable post-write authority is neither success nor a proven refusal')
    } finally {
      failReadback = false
      forms.describe = originalDescribe
      forms.mutate = mutateBeforeReadback
    }
  } finally {
    fixture?.dispose()
    secondAssembled?.dispose()
    await secondClient?.dispose()
    assembled.dispose()
    await runtime.dispose()
    await credentialHost.unset(credentialRef('DEEPSEEK_API_KEY'))
  }
})

test('an official Host missing either Web settings namespace keeps the generated Remote capability unavailable', { timeout: 120_000 }, async (t) => {
  // L5 negative composition probes: each Host still has one real profile,
  // SettingsForms, SettingsController and generated Client, but one exact Web
  // settings row is absent from that Host's Loader patch.
  const life = testLifecycle({ after: t.onTestFinished })
  for (const omitted of ['missing-web', 'missing-api'] as const) {
    const host = await createHostFixture(life, { configPlane: true, webProviderPlane: omitted })
    const forms = host.ctx.get('settings') as {
      describe(...args: never[]): readonly { ns: string; revision?: number }[]
      mutate(...args: never[]): Promise<unknown>
    }
    const before = forms.describe()
    assert.equal(before.some(entry => entry.ns === 'web'), omitted !== 'missing-web',
      `${omitted}: observed sections ${before.map(entry => entry.ns).join(', ')}`)
    assert.equal(before.some(entry => entry.ns === 'web-deepseek-api'), omitted !== 'missing-api',
      `${omitted}: observed sections ${before.map(entry => entry.ns).join(', ')}`)
    const runtime = await composeRuntime(host)
    const assembled = await createRemoteBackendRuntime({
      runtime: runtime.client,
      promptSerializer: stubSerializer(),
      fetch: runtime.host.carrier.fetch,
    })
    try {
      const config = assembled.backend.config
      assert.equal(config.configReadiness(), 'ready')
      assert.equal(config.web.available(), false, `${omitted}: both namespaces are required for availability`)
      assert.equal(await config.web.read(), undefined, `${omitted}: absent Host data is not replaced by defaults`)
      let mutations = 0
      const originalMutate = forms.mutate
      forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
        mutations += 1
        return originalMutate.apply(this, args)
      }
      try {
        // No readable capture exists for an absent namespace; the writer must
        // still refuse before touching the Host (a fabricated capture can never
        // be a negative-control success).
        const dummyCapture = { authority: { generation: {}, webRevision: 0, apiRevision: 0 } } as WebProviderSettings
        const refused = await config.web.setSearchApiCount(10, dummyCapture)
        assert.equal(refused.kind, 'rejected')
        assert.equal(mutations, 0, `${omitted}: the Remote adapter refuses before any Host write`)
      } finally {
        forms.mutate = originalMutate
      }
    } finally {
      assembled.dispose()
      await runtime.dispose()
    }
  }
})

test('the Remote Web page confirms each field, keeps credential values hidden, and settles a closed-page write once', { timeout: 120_000 }, async (t) => {
  // L6 surface qualification over the assembled Remote adapter and the same
  // real Host profile rows used by the generated-Remote test above.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { configPlane: true, webProviderPlane: true })
  const forms = host.ctx.get('settings') as {
    describe(...args: never[]): readonly { ns: string; value?: Record<string, unknown>; revision?: number }[]
    mutate(...args: never[]): Promise<unknown>
  }
  const credentialHost = host.ctx.get('credentials') as {
    set(ref: string, value: string): Promise<void>
    unset(ref: string): Promise<void>
    describe(...args: never[]): Promise<unknown>
  }
  await credentialHost.set(credentialRef('DEEPSEEK_API_KEY'), 'f3-ui-isolated-secret')
  const runtime = await composeRuntime(host)
  const assembled = await createRemoteBackendRuntime({
    runtime: runtime.client,
    promptSerializer: stubSerializer(),
    fetch: runtime.host.carrier.fetch,
  })
  let fixture: Awaited<ReturnType<typeof mountSettingsWorkspace>> | undefined
  try {
    const config = assembled.backend.config
    const remoteConfig = config as RemoteConfigPort
    assert.equal(config.configReadiness(), 'ready')
    assert.equal(config.credentials.available(), true, 'credential availability follows the current Client generation')
    await config.web.setSearchApiCount(7, await webCaptureOf(config))
    assert.equal((await config.web.read())?.api.count, 7)
    // Search Billing exists only for the official Search API route; the fixture
    // profile keeps the stored Messages selection, so switch routes first.
    await config.web.setSearchProvider('deepseek-search-api', await webCaptureOf(config))
    assert.equal((await config.web.read())?.searchProvider, 'deepseek-search-api')
    fixture = await mountSettingsWorkspace(host.anchorDir, config, 'remote')
    const page = fixture
    await page.open()
    await page.selectCategory('Tools')
    // Tools rows: Visual tools -> Shell execution -> Web Search / Fetch.
    await page.key('\r')
    await page.key('\x1b[B')
    await page.key('\x1b[B')
    await page.key('\r')
    await waitFor('the Remote Web page to read the Host', () =>
      page.view().includes('Web Search Provider') && !page.view().includes('Loading…'))

    type WebPageLevel = 'list' | 'detail'
    let pageLevel: WebPageLevel = 'list'
    const webListActionBars = [
      'Open [Enter] · Refresh [R] · Back [Esc]',
      'Open [Enter] · Back [Esc]',
      'Back [Esc]',
    ]
    const isWebPage = (): boolean => page.view().includes('Settings · Tools · Web Search / Fetch')
    const isWebList = (): boolean => isWebPage()
      && page.view().split('\n').some(line => webListActionBars.includes(line.trim()))
    const returnToList = async (): Promise<void> => {
      assert.ok(isWebPage(), `the Web specialist page owns the frame before list navigation:\n${page.view()}`)
      if (pageLevel !== 'list') {
        await page.key('\x1b')
        pageLevel = 'list'
      }
      assert.ok(isWebPage(), `navigation stayed inside the Web specialist page:\n${page.view()}`)
      assert.ok(isWebList(), `the complete or compact Web list Action Bar is painted:\n${page.view()}`)
    }
    const openRow = async (index: number): Promise<void> => {
      await returnToList()
      await page.key('\x1b[H')
      for (let step = 0; step < index; step += 1) await page.key('\x1b[B')
      await page.key('\r')
      pageLevel = 'detail'
    }
    const choose = async (index: number): Promise<void> => {
      await page.key('\x1b[H')
      for (let step = 0; step < index; step += 1) await page.key('\x1b[B')
    }

    // Confirming the official auto-selection is a real Verified no-op.
    await openRow(0)
    const searchRevision = forms.describe().find(entry => entry.ns === 'web')?.revision
    const originalMutate = forms.mutate
    let noOpMutationCalls = 0
    forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
      noOpMutationCalls += 1
      return originalMutate.apply(this, args)
    }
    try {
      await page.key('\r')
      await page.settleUntil(/No changes/u, 'the current default provider confirmation')
      assert.equal(noOpMutationCalls, 0, 'confirming the official default dispatches no Host mutation')
      assert.equal(forms.describe().find(entry => entry.ns === 'web')?.revision, searchRevision)
    } finally {
      forms.mutate = originalMutate
    }

    // A non-preset count remains visible while the human explicitly selects 20.
    await openRow(2)
    assert.match(page.view(), /Current: 7/u, "the Host's valid count outside the presets is shown verbatim")
    await choose(2)
    assert.match(page.view(), /› 20/u)
    await page.key('\r')
    await waitFor('the explicit Remote count confirmation reaches the Host', () =>
      forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.value?.count === 20)
    await page.settleUntil(/Current: 20/u, 'the confirmed count read-back')
    assert.match(page.view(), /Saved/u)

    // Share Original Question is independently confirmed, and the displayed
    // boolean agrees with the official Host form after read-back.
    await openRow(3)
    assert.match(page.view(), /Current: on/u)
    await choose(1)
    assert.match(page.view(), /› off/u)
    await page.key('\r')
    await waitFor('the original-question choice reaches the Host', () =>
      forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.value?.sendOriginalQuestion === false)
    await page.settleUntil(/Current: off/u, 'the original-question read-back')
    assert.match(page.view(), /Saved/u)

    // The rc.2 Search billing row replaces the retired single-endpoint editor:
    // browsing the candidates writes nothing, Esc cancels without a write, and
    // one explicit Confirm CASes the exact `web-deepseek-api.searchBilling`
    // field with the official read-back. Fetch billing stays independent.
    await openRow(4)
    assert.match(page.view(), /Current: Automatic/u, 'the stored billing mode is the raw Host value')
    assert.match(page.view(), /› Automatic/u)
    await choose(1)
    assert.match(page.view(), /› Account/u, 'the highlighted candidate is visible before Confirm')
    const apiRevisionBeforeCancel = forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.revision
    await page.key('\x1b')
    pageLevel = 'list'
    assert.equal(forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.revision, apiRevisionBeforeCancel,
      'browsing and Esc from the billing Detail writes nothing')

    await openRow(4)
    await choose(1)
    await page.key('\r')
    await waitFor('the Account billing Confirm is authoritative on the Host', () =>
      forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.value?.searchBilling === 'account')
    await page.settleUntil(/Current: Account/u, 'the confirmed Search billing read-back')
    assert.match(page.view(), /Saved/u)
    assert.equal((await config.web.read())?.api.searchBilling, 'account')
    assert.equal(forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.value?.fetchBilling, 'auto',
      'a Search billing write never touches the Fetch capability')

    // The read-only Fetch API override row: Enter only opens its Detail, and
    // the Host revision proves nothing was written from it.
    await openRow(7)
    assert.match(page.view(), /Current: Host YAML: not set/u,
      'the unset override follows the conversation route instead of a fabricated URL')
    const apiRevisionBeforeOverrideDetail = forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.revision
    await page.key('\r')
    await page.settleUntil(/Host YAML: not set/u, 'the read-only override Detail')
    assert.doesNotMatch(page.view(), /Enter confirm/u, 'the override row offers no Confirm affordance')
    assert.equal(forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.revision, apiRevisionBeforeOverrideDetail,
      'the read-only override row dispatches no Host write')
    await page.key('\x1b')
    pageLevel = 'list'

    // The page's credential reference reader shows only presence/source and
    // the Models hand-off; a provider failure paints Unavailable, not false.
    await openRow(8)
    await page.settleUntil(/State: Configured · source: file/u, 'the configured Remote credential reference')
    assert.match(page.view(), /Reference: DEEPSEEK_API_KEY/u)
    assert.match(page.view(), /Clear in Models…/u)
    assert.doesNotMatch(page.view(), /f3-ui-isolated-secret/u)

    // Hold one explicit count write after it reaches the official Host. Closing
    // the page and reconnecting the Client cannot replay it; the command owner
    // still settles the single dispatched mutation from Host authority.
    await openRow(2)
    await choose(3)
    assert.match(page.view(), /› 50/u)
    const originalHostMutate = forms.mutate
    let countMutationCalls = 0
    let releaseCountMutation!: () => void
    const countMutationGate = new Promise<void>(resolve => { releaseCountMutation = resolve })
    forms.mutate = function (this: unknown, ...args: never[]): Promise<unknown> {
      const [ns, ops] = args as unknown as [string, readonly { op: string; path: readonly string[]; value?: unknown }[]]
      if (ns === 'web-deepseek-api' && ops.some(op => op.path[0] === 'count' && op.value === 50)) {
        countMutationCalls += 1
        return countMutationGate.then(() => originalHostMutate.apply(this, args))
      }
      return originalHostMutate.apply(this, args)
    }
    const oldGeneration = runtime.client.connection.generation.getSnapshot()?.id
    assert.notEqual(oldGeneration, undefined)
    try {
      await page.key('\r')
      await waitFor("the confirmed count write reaches the Host boundary", () => countMutationCalls > 0)
      assert.match(page.view(), /Saving…/u)
      await page.key('\x1b')
      pageLevel = 'list'
      await page.key('\x1b')
      assert.doesNotMatch(page.view(), /Web Search Provider/u, 'the specialist page is closed while the Host write remains pending')
      runtime.client.connection.reconnect()
      await waitFor('the Client installs a new Connection generation', () =>
        runtime.client.connection.generation.getSnapshot()?.id !== oldGeneration)
      releaseCountMutation()
      await waitFor('the dispatched Host count write settles after page closure', () =>
        forms.describe().find(entry => entry.ns === 'web-deepseek-api')?.value?.count === 50)
      assert.equal(countMutationCalls, 1, 'disconnect and page disposal do not replay the dispatched mutation')
      await waitFor('Remote configuration refreshes from the current generation', () =>
        config.configReadiness() === 'ready')
      assert.equal((await remoteConfig.web.read())?.api.count, 50)
    } finally {
      releaseCountMutation()
      forms.mutate = originalHostMutate
    }

    // The page returned to its Tools row in the still-open Settings workspace;
    // re-enter that same lease instead of creating a second screen owner.
    await page.key('\r')
    await waitFor('the Remote Web page remounts in the existing Settings lease', () =>
      page.view().includes('Web Search Provider') && !page.view().includes('Loading…'))
    await openRow(8)
    await page.settleUntil(/State: Configured · source: file/u, 'the reopened credential reference')
    const originalCredentialDescribe = credentialHost.describe
    credentialHost.describe = function (this: unknown): Promise<unknown> {
      return Promise.reject(new Error('f3 UI credential failure'))
    }
    try {
      await page.key('r')
      await page.settleUntil(/Unavailable/u, 'the failed Remote credential reference read')
      assert.doesNotMatch(page.view(), /f3-ui-isolated-secret/u)
      assert.doesNotMatch(page.view(), /State: Not configured/u)
    } finally {
      credentialHost.describe = originalCredentialDescribe
    }
  } finally {
    fixture?.dispose()
    assembled.dispose()
    await runtime.dispose()
    await credentialHost.unset(credentialRef('DEEPSEEK_API_KEY'))
  }
})

test('without a settings service the Remote config fails closed', { timeout: 120_000 }, async (t) => {
  // The complementary contract, deliberately kept testable now that the config
  // plane is opt-in: on a deployment whose profile composition carries no
  // settings service the Remote configuration must never fabricate values and
  // must never report a local success.
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life)
  await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
  const runtime = await composeRuntime(host)
  const assembled = await createRemoteBackendRuntime({
    runtime: runtime.client,
    promptSerializer: stubSerializer(),
    fetch: runtime.host.carrier.fetch,
  })
  try {
    const config = assembled.backend.config
    assert.equal(config.configReadiness(), 'unavailable')
    const failure = (config as unknown as { lastRefreshFailure?: () => Error }).lastRefreshFailure?.()
    assert.match(
      String(failure?.message),
      /settings service is absent/u,
      'the Host diagnostic reaches the consumer instead of a fabricated value',
    )
    assert.equal(config.tuiSettings, undefined, 'no settings view is fabricated')
    await assert.rejects(
      () => config.permissions.setDefaultPreset('any-preset'),
      /settings\.describe failed|has not been read yet|not current/u,
      'a write against an unreadable Remote configuration is refused, never a local success',
    )
  } finally {
    assembled.dispose()
    await runtime.dispose()
  }
})

// ── S3-03 E: the real WebSocket compression negotiation ────────────────────

/** The M3 fixture above runs over the IN-PROCESS carrier: its stub `webServer`
 *  exposes no upgrade listener, so it cannot show the official `ws` handshake
 *  extension. This focused case mounts the SAME production Gateway rows
 *  (`WebServer` + Connection + `TypertGatewayService`) on a real loopback
 *  server and drives the carrier with a real `ws` client; no product code or
 *  wire protocol is changed for the test.
 *
 *  EVIDENCE LEVEL — TRANSPORT ONLY: the invoked method is a test-registered
 *  Typert service and the client is a raw `ws` peer, so this case proves the
 *  production Gateway carrier's `permessage-deflate` negotiation, a 1KiB+
 *  frame, and the admitted browser Peer identity. It does NOT prove the
 *  production Client read chain or an existing Session Remote endpoint, so the
 *  S3 Q14 qualification stays `UPSTREAM_VERIFIED / PRODUCT_NOT_MEASURED`
 *  (the upstream rc1 `gateway-stream.host.spec.ts` owns the compression-mode
 *  interop evidence); this local case is supplementary transport evidence,
 *  never a full product PASS. */
const S3_LARGE_PAYLOAD = `s3-large-${'x'.repeat(1_500)}`

class S3WireService extends TypertRemoteService {
  readonly peers: string[] = []

  constructor(ctx: Context) {
    super(ctx, 's3Wire')
  }

  *large(): Iterable<string> {
    this.peers.push(String(this.ctx.invocation?.peer.id))
    yield S3_LARGE_PAYLOAD
  }
}

/** Minimum in-memory credential owner a mounted Connection plugin needs. */
function provideBrowserCredentialsFixture(ctx: Context): void {
  const records = new Map<unknown, unknown>()
  ctx.provide('credentials', {
    async modifyRecord(key: unknown, mutate: (current: unknown) => Promise<unknown>): Promise<unknown> {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return next ?? records.get(key)
    },
  } as never)
}

/** The fixed test-only browser cookie this carrier fixture admits. The
 *  production BrowserAuth exchange is covered by its own Host contract; this
 *  case measures the stream carrier, so a registered verifier standing in for
 *  the cookie exchange never changes what the transport proves. */
const S3_TEST_COOKIE = 'dsh-s3-transport-test'

/** Admit exactly the fixture cookie as the Host Connection's own owner Peer. */
function provideS3BrowserAuthentication(ctx: Context): void {
  const connection = ctx.get('connection') as unknown as {
    readonly browserPeer: unknown
    readonly authentication: {
      register(provider: { authenticate(request: { readonly headers?: Record<string, unknown> }): unknown }): unknown
    }
  }
  connection.authentication.register({
    authenticate(request) {
      return request.headers?.cookie === S3_TEST_COOKIE ? connection.browserPeer : undefined
    },
  })
}

function rawSocketText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/** One real WebSocket-serving Gateway composition, configured with the
 *  explicit compression mode this case proves. */
async function mountS3WebSocketGateway(
  life: TestLifecycle,
  compression: 'deflate' | 'none',
): Promise<{ readonly ctx: Context; readonly service: S3WireService }> {
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  provideBrowserCredentialsFixture(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService, {
    websocketHeartbeatIntervalMs: 50,
    websocketCompression: compression,
  })
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  provideS3BrowserAuthentication(ctx)
  await ctx.plugin(S3WireService)
  ;(ctx.get('typert') as { register(definition: unknown): void }).register({
    package: '@xmoon76/dsh-pi-tui/test-s3-wire',
    face: 'host',
    schemas: [],
    model: { services: [], events: [], objects: [] },
    invocations: [{
      id: '@xmoon76/dsh-pi-tui/test-s3-wire#s3Wire/large',
      service: 's3Wire',
      namespace: 's3Wire',
      method: 'large',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
      result: { mode: 'strict', typeSymbol: '@xmoon76/dsh-pi-tui/test-s3-wire#Item', create: () => z.string() },
    }],
  })
  const traced = ctx.get('s3Wire') as S3WireService & { readonly [key: symbol]: unknown }
  return { ctx, service: (traced[symbols.original] ?? traced) as S3WireService }
}

test('the production Gateway negotiates permessage-deflate and delivers a 1KiB+ item over a real WebSocket', { timeout: 120_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deflate = await mountS3WebSocketGateway(life, 'deflate')
  const socket = new WebSocket(`ws://127.0.0.1:${String(deflate.ctx.webServer.port)}/api/remote.mux`, {
    headers: { cookie: S3_TEST_COOKIE },
  })
  await once(socket, 'open')
  assert.match(String(socket.extensions), /permessage-deflate/u,
    'the real WebSocket handshake negotiated permessage-deflate')
  const frames: Array<Record<string, unknown>> = []
  socket.on('message', data => { frames.push(JSON.parse(rawSocketText(data)) as Record<string, unknown>) })
  socket.send(JSON.stringify({ type: 'open', streamId: 'large', endpoint: 's3Wire/large', payload: { args: {} } }))
  await waitFor('the 1KiB+ stream item over the real WebSocket', () => frames.some(frame =>
    frame.type === 'item' && frame.streamId === 'large' && frame.value === S3_LARGE_PAYLOAD), 20_000)
  const item = frames.find(frame => frame.type === 'item' && frame.streamId === 'large')!
  assert.equal(item.value, S3_LARGE_PAYLOAD, 'the receiving side decodes the exact 1.5KiB text')
  assert.equal(String(item.value).length >= 1_024, true, 'the delivered frame is above the 1KiB compression threshold')
  await waitFor('the stream end after the large item', () =>
    frames.some(frame => frame.type === 'end' && frame.streamId === 'large'), 20_000)
  assert.equal(deflate.service.peers.at(0), String(deflate.ctx.connection.browserPeer.id),
    'the large item was delivered for the admitted browser Peer (identity preserved)')
  socket.close()
  await once(socket, 'close')

  // The NEGATIVE control: the SAME production carrier with the explicit
  // `none` mode negotiates no extension, so the setting owns the behavior.
  const plain = await mountS3WebSocketGateway(life, 'none')
  const plainSocket = new WebSocket(`ws://127.0.0.1:${String(plain.ctx.webServer.port)}/api/remote.mux`, {
    headers: { cookie: S3_TEST_COOKIE },
  })
  await once(plainSocket, 'open')
  assert.equal(String(plainSocket.extensions), '',
    'websocketCompression: none disables the extension on the same carrier')
  plainSocket.close()
  await once(plainSocket, 'close')
})

test('FR1 P0-E: the generated agentTeams namespace writes the real Root Team mode over one Host wire', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createHostFixture(life, { teamPlane: true })
  const { runtime } = await compose(host)
  try {
    const agent = await host.harness.create(SessionId(MAIN), undefined, { cwd: host.anchorDir })
    acquireMainSurfaceReference(runtime.client.sessions, SessionId(MAIN))
    await waitFor('the MAIN window to open', () =>
      runtime.client.sessions.binding(SessionId(MAIN))?.session.getSnapshot().openState === 'open')

    // The official generated namespace the split Client mounts is the ONE write
    // face; the port never falls back to Direct.
    assert.equal(typeof runtime.client.remote.agentTeams.setEnabled, 'function',
      'the mounted generated agentTeams namespace exposes setEnabled')
    const port = new RemoteTeamModePort(runtime.client)
    assert.deepEqual(port.read(MAIN), { kind: 'ready', enabled: false, modelRequestHistory: 'none' })

    const signal = new AbortController().signal
    assert.deepEqual(await port.setEnabled(MAIN, true, signal), { kind: 'committed' })
    const team = host.ctx.get('agentTeams') as { isEnabled(candidate: unknown): boolean }
    assert.equal(team.isEnabled(agent), true, 'the real Host Team service observes the Client write')
    assert.deepEqual(port.read(MAIN), { kind: 'ready', enabled: true, modelRequestHistory: 'none' })
    const modeEvents = host.ctx.sessions.get(SessionId(MAIN))!.snapshotEvents()
      .filter(event => event.type === 'team/mode')
    assert.equal(modeEvents.length, 1, 'exactly one durable team/mode crossed the wire')

    assert.deepEqual(await port.setEnabled(MAIN, false, signal), { kind: 'committed' })
    assert.equal(team.isEnabled(agent), false)
    assert.deepEqual(port.read(MAIN), { kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  } finally {
    await runtime.dispose().catch(() => {})
  }
})
