/**
 * Production Settings decisions over the REAL Direct configuration plane:
 * Visual tools and the two Subagent settings namespaces.
 *
 * ```text
 * TuiApp / SettingsWorkspacePanel
 *   -> /settings → Agent → Subagent settings (real keyboard)
 *   -> SubagentSettingsPage → SubagentSettingsController staged Save
 *   -> DirectConfigPort.subagentLimits / subagentModelSelection
 *   -> official SettingsForms.mutate → real ConfigEditor USER profile write
 *   -> real Loader volatile commit → the live Host setting read by the next delegation
 * ```
 *
 * Visual tools keeps its own regression chain:
 *
 * ```text
 * TuiApp / SettingsWorkspacePanel Confirm
 *   -> commitSettingsWorkspaceField -> DirectConfigPort.visualTools.setEnabled
 *   -> official SettingsForms.mutate -> real ConfigEditor/USER profile write
 *   -> real Loader volatile commit -> loader/volatile-update
 *   -> real Host ToolRuntime register/unregister
 *   -> the next real AgentLoop request's tool catalog / PTC SDK
 * ```
 *
 * EVIDENCE: the Subagent cases drive the production page through real terminal
 * input into the real official Loader/ConfigEditor/SettingsForms and the real
 * profile document; the live `subagentModelSelection` Host setting is the
 * model-facing sink. The only substituted boundary is the model
 * endpoint in the visual-tools case.
 *
 * FIXTURE MANIFEST
 * - REAL: TuiApp + VirtualTerminal + the registered `/settings` command, the
 *   production DirectConfigPort, the real profile/bundle Loader,
 *   ConfigEditor/SettingsForms, the official `subagent` and
 *   `subagent-model-selection-settings` rows, the real AgentLoop/Agent creation
 *   and an in-process recording LLM adapter.
 * - STAND-INS: application capabilities these command paths never exercise
 *   (sessions/readers, clipboard, providers/account/authorization seams) are
 *   inert stubs, exactly like the established Settings visual harness; they
 *   answer no Host fact these cases assert.
 * - ABSENT: a physical terminal and a real user DSH_HOME.
 * @module @xmoon76/dsh-pi-tui/test/integration/visual-tools-settings-ui
 */

import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { join } from 'node:path'
import { Context, symbols } from '@deepseek-ai/cordis'
import type SettingsForms from '@deepseek-ai/dsh-settings'
import type { SectionRead } from '../../src/runtime/config-port.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'
import {
  CHART_TOOL_NAME,
  PRESENT_VISUAL_TOOL_NAME,
  SVG_TOOL_NAME,
} from '../../src/domain/visual/tools.ts'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import { visibleWidth, stripTerminalSequences } from '@xmoon76/pi-tui'
import { TuiApp, type OwnedRunner, type TuiAppEvents } from '../../src/tui-app.ts'
import type { TuiCommandRunner } from '../../src/commands.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { waitForFrame } from '../support/frame-wait.ts'
import { mountVisualToolsSettingsPlane } from '../support/visual-tools-plane.ts'
import { mountPermissionDefaultPlane } from '../support/permission-default-fixture.ts'
import { mountSubagentSectionPlane } from '../support/subagent-section-fixture.ts'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as tool from '@deepseek-ai/dsh-tool-subagent'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { mountHostSectionsPlane } from '../support/host-sections-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

/** The PTC SDK rendering of the current Host registry (the same definitions a
 *  PTC-mode request presents). */
function ptcSdkOf(ctx: Context): string {
  const schemas = ctx.tools.getAll().flatMap((schema) => {
    const definition = ctx.tools.get(schema.name)
    return definition === undefined
      ? []
      : [{
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
          output: definition.output.schema,
        }]
  })
  return renderToolsSdk(schemas)
}

/** The one substituted boundary: a recording model endpoint. */
class RecordingAdapter extends LlmAdapter {
  /** Every request's tool-name list, in request order. */
  readonly requests: string[][] = []

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: provider }
  }

  override listModels(provider: string): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider, id: 'm', name: 'M' }])
  }

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(((options as unknown as { tools?: readonly { name: string }[] }).tools ?? []).map(tool => tool.name))
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** One provider with one model, for the UI-driven allowlist catalog. */
class CatalogAdapterForUi extends LlmAdapter {
  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: provider }
  }

  override listModels(provider: string): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider, id: 'fast', name: 'Fast' }])
  }

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Run one real AgentLoop request and answer the tool names it carried. */
async function requestTools(
  ctx: Context,
  provider: string,
  sessionId: string,
): Promise<string[]> {
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter([provider], adapter)
  const handle = await ctx.agents.create({
    sessionId: SessionId(sessionId) as never,
    agentOptions: { provider, model: 'm' },
  })
  const agent = handle.agent as unknown as {
    followup(message: unknown): void
    whenIdle(): Promise<void>
  }
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const request = adapter.requests[0]
  assert.ok(request !== undefined, 'the agent must issue at least one model request')
  return request
}

interface UiHarness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly invoke: (name?: string) => void
  dispose(): void
}

/** Mount the REAL `/settings` command over the production Direct config port.
 *  The inert stubs mirror the established Settings visual harness; this path
 *  never reads them for the Tools row. */
/** Optional live-session composition seams. A test that exercises a
 *  SESSION-SCOPED Agent row must present the captured scope as current (the
 *  production gate for that row), which a sessionless mount deliberately does
 *  not. */
interface LiveSessionSeams {
  readonly sessionId: string
  readonly approvalOverride: () => 'ask' | 'never' | undefined
  /** sessionId -> the live Agent the production interaction port resolves to. */
  readonly agentFor: (sessionId: string) => unknown
  /** The official approval service this composition really writes through. */
  readonly officialApproval: { setPolicy(agent: unknown, policy: 'ask' | 'never'): void }
}

function mountSettingsUi(port: DirectConfigPort, live?: LiveSessionSeams): UiHarness {
  const vt = new VirtualTerminal(120, 40)
  const owned: OwnedRunner = (_label, task, options) => {
    const run = (): void => {
      void Promise.resolve()
        .then(() => task())
        .then(result => options.onResult?.(result), error => options.onError?.(error))
    }
    run()
  }
  const events: TuiAppEvents = { onSubmit: () => {}, onExit: () => {}, runOwned: owned }
  const app = new TuiApp(vt, events, { copySelection: async () => true })
  app.start()
  const defs: { name: string; handler?: unknown }[] = []
  const commands = {
    register: (definition: { name: string; handler?: unknown }) => { defs.push(definition); return () => {} },
    list: () => [],
    find: () => undefined,
    execute: async () => undefined,
  }
  const clientCtx = new Context()
  clientCtx.provide('commands', commands as never)
  clientCtx.provide('skills', {
    list: async () => [],
    get: async () => undefined,
    find: () => undefined,
    execute: async () => undefined,
  } as never)
  const base: Record<string, unknown> = {
    ctx: clientCtx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    cwd: '/ws',
    sessionCwd: () => '/ws',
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
    currentSessionId: live?.sessionId,
    captureLiveSessionScope: () => live === undefined ? undefined : { sessionId: live.sessionId },
    isSessionScopeCurrent: (scope: { sessionId?: string } | undefined) =>
      live !== undefined && scope?.sessionId === live.sessionId,
    // M6-1 F8: the ONE session-policy observation owner (the approval row's
    // read source) + the transport-neutral async exact-session write. This
    // mirrors the production DirectSessionPolicyPort: the official service
    // reads the exact session override, the scope gate refuses a stale owner,
    // and the write returns the two independent axes.
    policy: {
      readSnapshot: (sessionId: string) => {
        if (live === undefined || sessionId !== live.sessionId) return { kind: 'checking' as const }
        const override = live.approvalOverride()
        return {
          kind: 'ready' as const,
          read: {
            kind: 'ready' as const,
            sessionId,
            approval: override === undefined
              ? { state: 'ready' as const, effective: 'ask' as const }
              : { state: 'ready' as const, effective: override, override },
            sandbox: { state: 'unavailable' as const, reason: 'service-not-installed' as const },
          },
        }
      },
      refresh: async (sessionId: string) => {
        if (live === undefined || sessionId !== live.sessionId) return { kind: 'checking' as const }
        const override = live.approvalOverride()
        return {
          kind: 'ready' as const,
          read: {
            kind: 'ready' as const,
            sessionId,
            approval: override === undefined
              ? { state: 'ready' as const, effective: 'ask' as const }
              : { state: 'ready' as const, effective: override, override },
            sandbox: { state: 'unavailable' as const, reason: 'service-not-installed' as const },
          },
        }
      },
      invalidate: () => {},
      subscribe: () => () => {},
      dispose: () => {},
    },
    setSessionApprovalPolicy: async (scope: { sessionId?: string } | undefined, value: 'ask' | 'never') => {
      if (live === undefined || scope?.sessionId !== live.sessionId) return { ownership: 'superseded' as const, outcome: undefined }
      const target = live.agentFor(scope.sessionId)
      if (target === undefined) return { ownership: 'superseded' as const, outcome: undefined }
      live.officialApproval.setPolicy(target, value)
      return { ownership: 'current' as const, outcome: { kind: 'applied' as const, sessionId: scope.sessionId } }
    },
    currentSessionStats: async () => undefined,
    sessionReader: { measureContext: () => undefined, sessionStatus: () => undefined },
    forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
    backendKind: 'direct' as const,
    subscribeSessionScopeInvalidation: () => () => {},
    listScopedCommands: () => [],
    displayPreset: () => app.displayPreset(),
    setDisplayPreset: (preset: string) => ({ kind: 'unchanged' as const, preset }),
    refreshStatus: () => {},
    copyToClipboard: async () => true,
    tuiSettings: undefined,
    extensions: undefined,
    createPluginManagerPage: () => undefined,
    config: port,
    // The Agent category's delegation rows need the model catalog as well as the
    // official section; the section's own directory read is what the picker uses,
    // so this only has to REPORT availability.
    catalog: { models: { available: () => true, loadDirectory: async () => ({ default: { provider: 'alpha', model: 'fast' }, routableProviders: ['alpha'], groups: [{ id: 'alpha', name: 'alpha', models: [{ id: 'fast', name: 'Fast' }] }], failures: [] }) } },
  }
  const runner = new Proxy(base, {
    get: (target, property) => property in target ? target[property as string] : () => undefined,
  }) as unknown as TuiCommandRunner
  registerTuiCommandsWithDirectSeams(runner)
  const invoke = (name = 'settings'): void => {
    const definition = defs.find(candidate => candidate.name === name)
    assert.ok(definition?.handler !== undefined, `/${name} must be registered`)
    ;(definition.handler as (invocation: { rawInput: string }) => unknown)({ rawInput: '' })
  }
  let disposed = false
  return {
    vt,
    app,
    invoke,
    dispose: () => {
      if (disposed) return
      disposed = true
      if (!app.isDisposed()) app.dispose()
    },
  }
}

/** The REAL official permission plane's PREREQUISITES (the shell capability,
 *  the approval service and the turn-outline row the plugin injects). The
 *  `permission` service itself is mounted as a real profile ROW by
 *  `mountPermissionDefaultPlane`, because only a configurable plugin entry gets
 *  the `permission` settings namespace the default write targets. */
async function mountPermissionPrerequisites(ctx: Context): Promise<void> {
  ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await ctx.plugin((approval as unknown as { default: unknown }).default as never, undefined as never)
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await ctx.plugin(turnOutline as never, undefined as never)
}

test('a real Settings Confirm of the permission default is what the NEXT Session samples', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(Loader)
  await mountPermissionPrerequisites(ctx)
  await mountPermissionDefaultPlane(ctx, life.tempDir('permission-default-plane-'))
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const presets = ctx.get('permissionPresets') as unknown as {
    readonly names: readonly string[]
    readonly defaultPreset: string
    current(session: unknown): string
  }
  const approval = ctx.get('approval') as unknown as { overrideOf(session: unknown): 'ask' | 'never' | undefined }

  // The Host default is the shipped workspace-write before the UI runs.
  assert.deepEqual([...presets.names], ['workspace-write', 'danger-full-access'])
  assert.equal(presets.defaultPreset, 'workspace-write')

  const ui = mountSettingsUi(port)
  t.onTestFinished(() => ui.dispose())
  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Agent')
  // L0 -> L1. The approval row is absent (sessionless), so the FIRST Agent row
  // is the default-permission row already.
  ui.vt.sendInput('\r')
  await ui.vt.waitForRender()
  const rowsFrame = ui.vt.getViewport().join('\n')
  assert.match(rowsFrame, /Settings · Agent · Rows/u, 'the Agent rows level owns the frame')
  assert.match(rowsFrame, /> Default permission/u,
    'a sessionless composition opens on the default-permission row')
  // L1 -> L2 inline choice, then move to the OTHER preset and confirm.
  ui.vt.sendInput('\r')
  await ui.vt.waitForRender()
  assert.match(ui.vt.getViewport().join('\n'), /Choose value/u)
  ui.vt.sendInput('\x1b[B')
  await ui.vt.waitForRender()
  ui.vt.sendInput('\r')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Status\s+Verified/u.test(frame),
    () => ui.vt.waitForRender(),
    'the Settings Confirm must settle as Verified',
  )

  // The UI decision reached the REAL Host permission default.
  assert.equal(presets.defaultPreset, 'danger-full-access',
    'the official permission.defaultPreset mutation really committed')

  // SOURCE -> SINK: a Session created AFTER the confirm samples that default.
  const handle = await ctx.agents.create({ sessionId: SessionId('perm-default-after-confirm') as never })
  const session = (handle.agent as unknown as { session: unknown }).session
  assert.equal(presets.current(session), 'danger-full-access',
    'the NEW Session was pinned with the updated Host default')
  assert.equal(approval.overrideOf(session), 'never',
    'and the preset bundle it sampled carries the never-approval knob')
})

/**
 * A transport whose first turn asks tool `r3_approval_probe` (so the ask happens
 * INSIDE an open turn, which the official approval audit requires), then closes
 * the turn with text. The tool body itself calls the official approval seat and
 * records the outcome the policy produced.
 */
class ApprovalProbeAdapter extends LlmAdapter {
  outcome: string | undefined
  private turns = 0
  private readonly toolName: string

  constructor(toolName = 'r3_approval_probe') {
    super()
    this.toolName = toolName
  }

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: provider }
  }

  override listModels(provider: string): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider, id: 'm', name: 'M' }])
  }

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(): AsyncIterable<StreamChunk> {
    this.turns += 1
    if (this.turns === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'r3-approval-call' as never,
        name: this.toolName,
        argumentsDelta: '{}',
      }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: 'r3-approval-call' as never, name: this.toolName, arguments: '{}' },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'turn complete' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'turn complete' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('a real Approval policy Confirm is what THAT Session\'s next approval request resolves under', async t => {
  // R3-02's authority is the PER-SESSION approval override captured with the live
  // Agent (NOT the Host `permission.defaultPreset`, which only seeds new Sessions).
  // So this drives the previous chain in the other direction: the approval row
  // writes `never` onto the CURRENT Session through the interaction port, and the
  // NEXT approval request of that SAME Session must consume it.
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(Loader)
  await mountPermissionPrerequisites(ctx)
  await mountPermissionDefaultPlane(ctx, life.tempDir('approval-policy-plane-'))
  const port = new DirectConfigPort(ctx, undefined, () => undefined)

  // A tool whose body IS the requested action, so "rejected" is observable as
  // "the body never ran": it asks the official seat first and only then acts.
  let bodyRuns = 0
  let requestOutcome: string | undefined
  const probeAdapter = new ApprovalProbeAdapter()
  ctx.tools.register({
    name: 'r3_approval_probe',
    description: 'asks the official approval seat before acting',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => false,
    execute: async (_args: unknown, toolCtx: { agent?: unknown }) => {
      const approval = ctx.get('approval') as unknown as { request(request: unknown): Promise<string> }
      requestOutcome = await approval.request({
        agent: toolCtx.agent,
        toolName: 'r3_approval_probe',
        reason: 'the R3-02 approval consumer probe',
      })
      if (requestOutcome === 'allowed-once') { bodyRuns += 1; return 'ran' }
      return 'refused'
    },
  } as never)

  // The LIVE Session, composed BEFORE the policy is changed — the override must
  // apply to THIS Session, exactly as the per-session row promises.
  ctx.llm.registerAdapter(['approval-probe'], probeAdapter)
  const handle = await ctx.agents.create({
    sessionId: SessionId('r3-approval-consumer') as never,
    agentOptions: { provider: 'approval-probe', model: 'm' },
  })
  const agent = handle.agent as unknown as { session: unknown }
  const session = agent.session
  const approval = ctx.get('approval') as unknown as { overrideOf(session: unknown): 'ask' | 'never' | undefined }
  // The standing composition seeds its own override; what matters is that the UI
  // CHANGE lands on this exact Session and is what the request consumes.
  const beforeOverride = approval.overrideOf(session)
  assert.notEqual(beforeOverride, 'never', `the Session does not start at never (got ${String(beforeOverride)})`)

  // The REAL UI: /settings -> Agent -> Approval policy (this session) -> never.
  // A live Session makes this row the FIRST Agent row.
  const ui = mountSettingsUi(port, {
    sessionId: 'r3-approval-consumer',
    approvalOverride: () => approval.overrideOf(session),
    agentFor: (sessionId: string) => sessionId === 'r3-approval-consumer' ? handle.agent : undefined,
    officialApproval: approval as unknown as { setPolicy(agent: unknown, policy: 'ask' | 'never'): void },
  })
  t.onTestFinished(() => ui.dispose())
  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Agent')
  ui.vt.sendInput('\r')
  await ui.vt.waitForRender()
  assert.match(ui.vt.getViewport().join('\n'), /> Approval policy \(this session\)/u,
    `the session-scoped approval row is the one being edited:\n${ui.vt.getViewport().join('\n')}`)
  ui.vt.sendInput('\r')
  await ui.vt.waitForRender()
  assert.match(ui.vt.getViewport().join('\n'), /Choose value/u, 'the inline choice is open')
  // ask -> never (the candidate list starts on the current `ask`).
  ui.vt.sendInput('\x1b[B')
  await ui.vt.waitForRender()
  ui.vt.sendInput('\r')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Status\s+Verified/u.test(frame),
    () => ui.vt.waitForRender(),
    'the per-session Approval policy Confirm must settle as Verified',
  )
  assert.equal(approval.overrideOf(session), 'never',
    'the UI wrote the per-session override onto the CAPTURED Session')

  // SOURCE -> SINK: that SAME Session's next real turn asks the official seat.
  const asked: string[] = []
  ctx.on('approval/request' as never, (() => { asked.push('asked') }) as never)
  const liveAgent = handle.agent as unknown as {
    followup(message: unknown): void
    whenIdle(): Promise<void>
  }
  liveAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await liveAgent.whenIdle()

  assert.equal(requestOutcome, 'rejected',
    'the SAME Session\'s next approval request consumed the per-session override')
  assert.equal(bodyRuns, 0, 'a rejected approval never runs the requested body')
  assert.equal(asked.length, 0,
    'under `never` no answerer-facing approval/request event is dispatched')
  const events = (session as unknown as {
    snapshotEvents(): readonly { readonly type: string }[]
  }).snapshotEvents()
  assert.ok(events.some(event => event.type === 'approval/asked'), 'the durable asked audit exists')
  assert.ok(events.some(event => event.type === 'approval/decided'), 'the durable decided audit exists')

  // NEGATIVE CONTROL: a DIFFERENT Session keeps its own policy — the override is
  // per-session, so the same probe there must still consult the answerer seat.
  const bystanderAdapter = new ApprovalProbeAdapter('r3_approval_probe_other')
  ctx.llm.registerAdapter(['approval-bystander'], bystanderAdapter)
  const other = await ctx.agents.create({
    sessionId: SessionId('r3-approval-bystander') as never,
    agentOptions: { provider: 'approval-bystander', model: 'm' },
  })
  const otherSession = (other.agent as unknown as { session: unknown }).session
  assert.notEqual(approval.overrideOf(otherSession), 'never',
    'the other Session was never given the override')
  let otherOutcome: string | undefined
  ctx.tools.register({
    name: 'r3_approval_probe_other',
    description: 'asks the official approval seat before acting',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => false,
    execute: async (_args: unknown, toolCtx: { agent?: unknown }) => {
      const seat = ctx.get('approval') as unknown as { request(request: unknown): Promise<string> }
      otherOutcome = await seat.request({ agent: toolCtx.agent, toolName: 'r3_approval_probe_other', reason: 'bystander' })
      return 'asked'
    },
  } as never)
  ;(other.agent as unknown as { followup(message: unknown): void }).followup(
    createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }),
  )
  await (other.agent as unknown as { whenIdle(): Promise<void> }).whenIdle()
  // The bystander's ask must NOT resolve the way the overridden Session's did:
  // it reaches the answerer waterfall instead of being refused by `never`.
  assert.notEqual(otherOutcome, 'rejected',
    `the per-session override did not leak to another Session (got ${String(otherOutcome)})`)
  assert.ok(otherOutcome !== undefined, 'the bystander really performed an approval ask')
})

function readySection<T extends object>(read: SectionRead<T>): Extract<SectionRead<T>, { kind: 'ready' }> {
  if (read.kind !== 'ready') assert.fail(`the official section must be ready: ${read.reason}`)
  return read
}

async function settingsKey(ui: UiHarness, data: string): Promise<void> {
  ui.vt.sendInput(data)
  await ui.vt.waitForRender()
}

const SUBAGENT_BROWSE_LABEL: Readonly<Record<string, string>> = {
  'Maximum recursion depth': 'Maximum depth',
  'Subagent parallelism limit': 'Parallelism',
  Enabled: 'Enabled',
  'Allowed models': 'Allowed models',
}

async function openSubagentSettings(ui: UiHarness): Promise<void> {
  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Agent')
  await settingsKey(ui, '\r')
  for (let step = 0; step < 6 && !/> Subagent settings/u.test(ui.vt.getViewport().join('\n')); step += 1) {
    await settingsKey(ui, '\x1b[B')
  }
  assert.match(ui.vt.getViewport().join('\n'), /> Subagent settings/u)
  await settingsKey(ui, '\r')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Settings · Agent · Subagent settings/u.test(frame) && /> Maximum depth/u.test(frame) && /Model selection/u.test(frame),
    () => ui.vt.waitForRender(),
    'the production Subagent Detail tenant must finish its authoritative refresh',
  )
}

async function selectSubagentField(ui: UiHarness, label: string): Promise<void> {
  const short = SUBAGENT_BROWSE_LABEL[label] ?? label
  for (const direction of ['\x1b[B', '\x1b[A'] as const) {
    for (let step = 0; step < 4 && !ui.vt.getViewport().some(line => line.includes(`> ${short}`)); step += 1) {
      await settingsKey(ui, direction)
    }
    if (ui.vt.getViewport().some(line => line.includes(`> ${short}`))) break
  }
  assert.ok(ui.vt.getViewport().some(line => line.includes(`> ${short}`)), `field ${label} must be selected:\n${ui.vt.getViewport().join('\n')}`)
}

async function stageSubagentNumber(ui: UiHarness, label: string, value: string): Promise<void> {
  await selectSubagentField(ui, label)
  await settingsKey(ui, '\r')
  assert.match(ui.vt.getViewport().join('\n'), new RegExp(`Edit ${label}`, 'u'))
  await settingsKey(ui, '\x15')
  await settingsKey(ui, value)
  await settingsKey(ui, '\r')
  await ui.vt.waitForRender()
}

async function toggleSubagentEnabled(ui: UiHarness): Promise<void> {
  await selectSubagentField(ui, 'Enabled')
  await settingsKey(ui, '\r')
  await ui.vt.waitForRender()
}

async function resetSubagentField(ui: UiHarness, label: string): Promise<void> {
  await selectSubagentField(ui, label)
  await settingsKey(ui, '?')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Reset to inherited…/u.test(frame),
    () => ui.vt.waitForRender(), `the ${label} Advanced must paint its complete reset action`)
  await clickPainted(ui, 'Reset to inherited…')
  await ui.vt.waitForRender()
}

let lastUiPointerCell: { readonly row: number; readonly column: number; readonly at: number } | undefined

async function clickPainted(ui: UiHarness, text: string, rowHint?: number): Promise<void> {
  const lines = ui.vt.getViewport().map(stripTerminalSequences)
  const row = rowHint ?? lines.findIndex(line => line.includes(text))
  assert.ok(row >= 0 && row < lines.length, `painted row ${JSON.stringify(text)} must exist:\n${lines.join('\n')}`)
  const line = lines[row]!
  const offset = line.indexOf(text)
  assert.ok(offset >= 0, `painted cell ${JSON.stringify(text)} must exist on row ${row}: ${line}`)
  const column = visibleWidth(line.slice(0, offset))
  // The fork treats a second press on the SAME cell inside its multi-click
  // window as a double-click and withholds the click; two REAL gestures on the
  // same control wait that window out.
  if (lastUiPointerCell !== undefined && lastUiPointerCell.row === row && lastUiPointerCell.column === column) {
    const remaining = 600 - (Date.now() - lastUiPointerCell.at)
    if (remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, remaining))
  }
  lastUiPointerCell = { row, column, at: Date.now() }
  ui.vt.sendInput(`\x1b[<0;${column + 1};${row + 1}M`)
  if (row !== lines.length - 1) await ui.vt.waitForRender()
  ui.vt.sendInput(`\x1b[<0;${column + 1};${row + 1}m`)
  await ui.vt.waitForRender()
}

function recordOfficialSubagentMutations(ctx: Context, t: TestContext) {
  const proxy = ctx.get('settings') as SettingsForms & { readonly [symbols.original]?: SettingsForms }
  const official = proxy[symbols.original] ?? proxy
  const original = official.mutate
  const calls: Array<{ ns: string; ops: Parameters<SettingsForms['mutate']>[1]; revision: number | undefined }> = []
  const spy = vi.spyOn(official, 'mutate').mockImplementation(function (this: SettingsForms, ...args: Parameters<SettingsForms['mutate']>) {
    calls.push({ ns: args[0], ops: structuredClone(args[1]), revision: args[2] })
    return original.apply(this, args)
  })
  t.onTestFinished(() => { spy.mockRestore() })
  return { official, calls }
}

test('Subagent settings Save persists both namespaces and the live selection setting governs next delegations', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const route = [{ provider: 'alpha', model: 'fast' }]
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-section-plane-'), {
    enabled: true, allowedModels: route,
  })
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const recorder = recordOfficialSubagentMutations(ctx, t)
  ctx.llm.registerAdapter(['alpha'], new CatalogAdapterForUi())
  const preset = createScope(ctx, { preset: 'subagent-settings' })
  await preset.ctx.plugin(tool, { provider: 'spawn', modelSelection: true, modelDiscovery: true })
  const createSession = async (id: string) => ctx.agents.create({
    sessionId: SessionId(id) as never,
    setup: agentCtx => { bindScopeParent(scopeOf(agentCtx)!, scopeOf(preset.ctx)!) },
  })
  const liveRoutes = (): readonly { provider: string; model: string }[] | undefined => {
    const selection = ctx.get('subagentModelSelection') as unknown as {
      allowedRoutes(): readonly { provider: string; model: string }[] | undefined
    }
    return selection.allowedRoutes()
  }
  const durablePolicies = (agent: unknown): readonly unknown[] => {
    const session = (agent as { session: { snapshotEvents(): readonly { type: string }[] } }).session
    return session.snapshotEvents().filter(event => event.type === 'subagent/model-selection-policy')
  }
  const declaresRoutes = (agent: unknown): boolean => {
    const schema = ctx.tools.getAll(agent as never).find(candidate => candidate.name === 'subagent')
    const properties = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
    return properties?.provider !== undefined && properties?.model !== undefined
  }
  const before = await createSession('subagent-settings-before')
  assert.deepEqual(liveRoutes(), route)
  assert.equal(declaresRoutes(before.agent), true)
  assert.deepEqual(durablePolicies(before.agent), [],
    'DSH 0.3.0 reads the live setting at each delegation; no durable policy event is sampled')

  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)
  const limitsOpened = readySection(port.subagentLimits.read())
  const selectionOpened = readySection(port.subagentModelSelection.read())
  await toggleSubagentEnabled(ui)
  await stageSubagentNumber(ui, 'Maximum recursion depth', '0')
  await stageSubagentNumber(ui, 'Subagent parallelism limit', '2')
  assert.equal(recorder.calls.length, 0, 'staging through real keyboard input writes neither namespace')
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 1, maxActiveSubagents: 8 })
  assert.equal(readySection(port.subagentModelSelection.read()).effective.enabled, true)
  await settingsKey(ui, 's')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Limits: Saved/u.test(frame) && /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'both independent namespace writes must verify',
  )
  assert.deepEqual(recorder.calls, [
    { ns: 'subagent', ops: [
      { op: 'set', path: ['maxDepth'], value: 0 },
      { op: 'set', path: ['maxActiveSubagents'], value: 2 },
    ], revision: limitsOpened.revision },
    { ns: 'subagent-model-selection-settings', ops: [{ op: 'set', path: ['enabled'], value: false }], revision: selectionOpened.revision },
  ])
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 0, maxActiveSubagents: 2 })
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 0, maxActiveSubagents: 2 })
  const afterDisable = readySection(port.subagentModelSelection.read())
  assert.deepEqual(afterDisable.effective, { enabled: false, allowedModels: route })
  assert.deepEqual(plane.userConfig('subagent-model-selection-settings'), afterDisable.effective,
    'the real profile document preserves the untouched routes')
  assert.equal(liveRoutes(), undefined, 'the disabled live setting authorizes no route')
  const after = await createSession('subagent-settings-disabled')
  assert.deepEqual(durablePolicies(after.agent), [], 'no durable policy event is written for a new Session')
  assert.equal(declaresRoutes(after.agent), true, 'the tool schema stays static in the current official preset')

  await toggleSubagentEnabled(ui)
  assert.equal(readySection(port.subagentModelSelection.read()).effective.enabled, false)
  await settingsKey(ui, 's')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'the re-enable Save must verify')
  assert.deepEqual(recorder.calls.at(-1), {
    ns: 'subagent-model-selection-settings', ops: [{ op: 'set', path: ['enabled'], value: true }], revision: selectionOpened.revision + 1,
  })
  assert.deepEqual(readySection(port.subagentModelSelection.read()).effective, { enabled: true, allowedModels: route })
  const reEnabled = await createSession('subagent-settings-reenabled')
  assert.deepEqual(liveRoutes(), route, 're-enabling restores the live authorized routes')
  assert.deepEqual(durablePolicies(reEnabled.agent), [], 'no durable policy event is written on re-enable')
  assert.deepEqual(durablePolicies(before.agent), [])
  assert.deepEqual(durablePolicies(after.agent), [])
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 0, maxActiveSubagents: 2 },
    'a selection-only Save preserves both limits')
})

test('a Root pointer journey stages both namespaces, saves to Host, and discards before exit', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const route = [{ provider: 'alpha', model: 'fast' }]
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-pointer-plane-'), {
    enabled: false, allowedModels: route,
    limits: { maxDepth: 1, maxActiveSubagents: 8 },
    userLimits: { maxDepth: 3, maxActiveSubagents: 5 },
  })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const { calls } = recordOfficialSubagentMutations(ctx, t)
  const openedLimits = readySection(port.subagentLimits.read())
  const openedSelection = readySection(port.subagentModelSelection.read())
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())

  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Agent')
  await settingsKey(ui, '\r')
  await clickPainted(ui, 'Subagent settings')
  assert.doesNotMatch(ui.vt.getViewport().join('\n'), /> Maximum depth/u, 'a row click only SELECTS')
  await clickPainted(ui, 'Open…')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Settings · Agent · Subagent settings/u.test(frame) && /> Maximum depth/u.test(frame),
    () => ui.vt.waitForRender(), 'the painted Detail Open entry opens the real tenant')

  // Pointer-open the numeric input, type its value, then use the painted Stage.
  // Reset is a separate Advanced operation on the sibling capacity field.
  await clickPainted(ui, 'Maximum depth')
  await clickPainted(ui, 'Edit [Enter]', ui.vt.getViewport().length - 1)
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '0')
  await clickPainted(ui, 'Stage [Enter]', ui.vt.getViewport().length - 1)
  await resetSubagentField(ui, 'Subagent parallelism limit')
  await clickPainted(ui, 'Allowed models')
  await clickPainted(ui, 'Manage [Enter]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Fast/u.test(frame),
    () => ui.vt.waitForRender(), 'the current provider directory is painted')
  assert.match(ui.vt.getViewport().join('\n'), /Fast/u, 'the current provider directory is painted')
  await clickPainted(ui, 'Fast')
  await clickPainted(ui, 'Remove route [Enter]', ui.vt.getViewport().length - 1)
  assert.equal(calls.length, 0, 'Root and directory clicks stage only; neither section mutates before Save')
  await clickPainted(ui, 'Back [Esc]', ui.vt.getViewport().length - 1)
  await clickPainted(ui, 'Save [S]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Limits: Saved/u.test(frame) && /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'the painted Root Save settles both official sections')

  assert.deepEqual(calls, [
    { ns: 'subagent', ops: [
      { op: 'set', path: ['maxDepth'], value: 0 },
      { op: 'unset', path: ['maxActiveSubagents'] },
    ], revision: openedLimits.revision },
    { ns: 'subagent-model-selection-settings', ops: [
      { op: 'set', path: ['allowedModels'], value: [] },
    ], revision: openedSelection.revision },
  ])
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 0, maxActiveSubagents: 8 })
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 0, maxActiveSubagents: 8 })
  assert.deepEqual(readySection(port.subagentModelSelection.read()).effective, { enabled: false, allowedModels: [] })
  assert.deepEqual(plane.userConfig('subagent-model-selection-settings'), { enabled: false, allowedModels: [] })

  // Pointer-only exit: a second numeric edit is kept dirty until Back opens the
  // painted question, and only the explicit discard returns to the Agent rows.
  await clickPainted(ui, 'Maximum depth')
  await clickPainted(ui, 'Edit [Enter]', ui.vt.getViewport().length - 1)
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '1')
  await clickPainted(ui, 'Stage [Enter]', ui.vt.getViewport().length - 1)
  await clickPainted(ui, 'Back [Esc]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Discard and leave loses staged values\./u.test(frame),
    () => ui.vt.waitForRender(), 'Back exposes the dirty decision')
  await clickPainted(ui, 'Discard and leave [D]', ui.vt.getViewport().length - 1)
  assert.match(ui.vt.getViewport().join('\n'), /Settings · Agent · Rows/u)
  assert.equal(calls.length, 2, 'discard does not issue another official mutation')
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 0, maxActiveSubagents: 8 })
})

test('a Root pointer Save keeps an official partial result visible and lets the user Refresh and exit', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const route = [{ provider: 'alpha', model: 'fast' }]
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-pointer-partial-plane-'), {
    enabled: false, allowedModels: route,
    limits: { maxDepth: 1, maxActiveSubagents: 8 },
    overlayLimits: { maxDepth: 4, maxActiveSubagents: 8 },
  })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const { calls } = recordOfficialSubagentMutations(ctx, t)
  const openedLimits = readySection(port.subagentLimits.read())
  const openedSelection = readySection(port.subagentModelSelection.read())
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)

  await toggleSubagentEnabled(ui)
  await stageSubagentNumber(ui, 'Maximum recursion depth', '0')
  assert.equal(calls.length, 0, 'the painted Save remains the first Host mutation')
  await clickPainted(ui, 'Save [S]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Limits: Could not confirm save/u.test(frame) && /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'the Root bar must show each official section result independently')
  assert.deepEqual(calls, [
    { ns: 'subagent', ops: [{ op: 'set', path: ['maxDepth'], value: 0 }], revision: openedLimits.revision },
    { ns: 'subagent-model-selection-settings', ops: [{ op: 'set', path: ['enabled'], value: true }], revision: openedSelection.revision },
  ])
  assert.equal(plane.userConfig('subagent'), undefined, 'the command-line overlay leaves Limits unpersisted')
  assert.deepEqual(plane.userConfig('subagent-model-selection-settings'), { enabled: true, allowedModels: route },
    'the independent Selection write reaches the real profile despite the Limits refusal')
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 4, maxActiveSubagents: 8 })
  assert.deepEqual(readySection(port.subagentModelSelection.read()).effective, { enabled: true, allowedModels: route })

  await clickPainted(ui, 'Refresh [R]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Refresh discards unsaved edits\./u.test(frame),
    () => ui.vt.waitForRender(), 'Refresh from a partial Save requests explicit draft discard')
  await clickPainted(ui, 'Refresh [R]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Maximum depth\s+4/u.test(frame) && !/Could not confirm save/u.test(frame),
    () => ui.vt.waitForRender(), 'the painted Refresh action re-reads both official sections')
  await clickPainted(ui, 'Back [Esc]', ui.vt.getViewport().length - 1)
  assert.match(ui.vt.getViewport().join('\n'), /Settings · Agent · Rows/u, 'Back exits to the Agent rows after refresh')
  assert.equal(calls.length, 2, 'discard and refresh never replay either official mutation')
  assert.equal(plane.userConfig('subagent'), undefined)
})

test('Subagent Reset sends official unset at the captured revision and verifies effective inheritance with USER materialization', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const baseRoutes = [{ provider: 'alpha', model: 'fast' }]
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-reset-plane-'), {
    enabled: false, allowedModels: baseRoutes,
    limits: { maxDepth: 3, maxActiveSubagents: 8 },
    userSelection: { enabled: true, allowedModels: [{ provider: 'saved', model: 'unlisted' }] },
    userLimits: { maxDepth: 5, maxActiveSubagents: 2 },
  })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const { official, calls } = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)
  const opened = readySection(port.subagentModelSelection.read())
  assert.deepEqual(opened.overridden, { enabled: true, allowedModels: true })
  await resetSubagentField(ui, 'Allowed models')
  assert.equal(calls.length, 0, 'Reset stages an operation rather than committing it')
  assert.deepEqual(readySection(port.subagentModelSelection.read()).effective.allowedModels, [{ provider: 'saved', model: 'unlisted' }])
  await settingsKey(ui, 's')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'an accepted unset with authoritative readback must verify')
  assert.deepEqual(calls, [{ ns: 'subagent-model-selection-settings', ops: [{ op: 'unset', path: ['allowedModels'] }], revision: opened.revision }])
  const readback = readySection(port.subagentModelSelection.read())
  assert.deepEqual(readback.effective, { enabled: true, allowedModels: baseRoutes })
  assert.deepEqual(readback.overridden, { enabled: true, allowedModels: false }, 'Source compares effective values with inherited values')
  const descriptor = official.describe().find(row => row.ns === 'subagent-model-selection-settings')
  assert.deepEqual(descriptor?.user, { enabled: true, allowedModels: baseRoutes }, 'official USER readback may materialize the inherited array')
  assert.deepEqual(plane.userConfig('subagent-model-selection-settings'), descriptor?.user)
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 5, maxActiveSubagents: 2 })

  const limitsOpened = readySection(port.subagentLimits.read())
  await resetSubagentField(ui, 'Maximum recursion depth')
  await settingsKey(ui, 's')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Limits: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'the limit Reset must verify through the same page')
  assert.deepEqual(calls[1], { ns: 'subagent', ops: [{ op: 'unset', path: ['maxDepth'] }], revision: limitsOpened.revision })
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 3, maxActiveSubagents: 2 }, 'Reset preserves the sibling capacity override')
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 3, maxActiveSubagents: 2 })
  assert.deepEqual(readySection(port.subagentModelSelection.read()).effective, readback.effective)

  const countBeforeInvalid = calls.length
  await stageSubagentNumber(ui, 'Subagent parallelism limit', '0')
  assert.match(ui.vt.getViewport().join('\n'), /Enter a safe integer from 1 to/u)
  assert.equal(calls.length, countBeforeInvalid, 'capacity zero cannot cross the official mutation boundary')
  await settingsKey(ui, '\x1b')
  await stageSubagentNumber(ui, 'Subagent parallelism limit', String(Number.MAX_SAFE_INTEGER))
  await settingsKey(ui, 's')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Limits: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'a safe capacity endpoint must verify')
  assert.equal(readySection(port.subagentLimits.read()).effective.maxActiveSubagents, Number.MAX_SAFE_INTEGER)
})

test('a stale Subagent editor cannot overwrite a newer official profile revision', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-conflict-plane-'), { enabled: false, allowedModels: [] })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const otherEditor = new DirectConfigPort(ctx, undefined, () => undefined)
  const { calls } = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)
  const opened = readySection(port.subagentLimits.read())
  await stageSubagentNumber(ui, 'Maximum recursion depth', '2')
  // TuiApp owns a process-global terminal slot, so the second editor here is
  // a separate production Direct port over the same real Settings service.
  const newer = readySection(otherEditor.subagentLimits.read())
  assert.deepEqual(await otherEditor.subagentLimits.mutate({ maxDepth: { kind: 'set', value: 0 } }, newer.revision, newer.generation), { kind: 'accepted' })
  const landedCalls = calls.length
  ui.app.requestRender()
  await ui.vt.waitForRender()
  assert.match(ui.vt.getViewport().join('\n'), /Last-known · read-only/u)
  await settingsKey(ui, 's')
  assert.equal(calls.length, landedCalls, 'the stale painted editor dispatches no save')
  const refused = await port.subagentLimits.mutate({ maxDepth: { kind: 'set', value: 2 } }, opened.revision, opened.generation)
  assert.equal(refused.kind, 'conflict', 'the official SettingsForms CAS also refuses direct stale dispatch')
  assert.deepEqual(calls.at(-1), { ns: 'subagent', ops: [{ op: 'set', path: ['maxDepth'], value: 2 }], revision: opened.revision })
  assert.equal(readySection(port.subagentLimits.read()).effective.maxDepth, 0)
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 0, maxActiveSubagents: 8 })
})

test('a stale Limits namespace does not block a current Selection Save from the Root keyboard', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const route = [{ provider: 'alpha', model: 'fast' }]
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-stale-keyboard-plane-'), {
    enabled: false, allowedModels: route,
    limits: { maxDepth: 1, maxActiveSubagents: 8 },
  })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const otherEditor = new DirectConfigPort(ctx, undefined, () => undefined)
  const { calls } = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)
  const openedSelection = readySection(port.subagentModelSelection.read())
  await stageSubagentNumber(ui, 'Maximum recursion depth', '2')
  await toggleSubagentEnabled(ui)
  assert.match(ui.vt.getViewport().join('\n'), /2 unsaved changes · Limits 1 · Model selection 1/u)

  const newer = readySection(otherEditor.subagentLimits.read())
  assert.deepEqual(await otherEditor.subagentLimits.mutate({ maxDepth: { kind: 'set', value: 4 } }, newer.revision, newer.generation), { kind: 'accepted' })
  ui.app.requestRender()
  await waitForFrame(() => ui.vt.getViewport().join('\n'),
    frame => /Limits\s+Last-known · read-only/u.test(frame) && /Save \[S\]/u.test(frame),
    () => ui.vt.waitForRender(), 'a stale sibling must keep the current dirty namespace Save reachable')
  await settingsKey(ui, 's')
  await waitForFrame(() => ui.vt.getViewport().join('\n'),
    frame => /Limits: Could not save/u.test(frame) && /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'the current Selection namespace settles independently')

  assert.deepEqual(calls.slice(1), [{
    ns: 'subagent-model-selection-settings',
    ops: [{ op: 'set', path: ['enabled'], value: true }],
    revision: openedSelection.revision,
  }])
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 4, maxActiveSubagents: 8 })
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 4, maxActiveSubagents: 8 })
  assert.deepEqual(plane.userConfig('subagent-model-selection-settings'), { enabled: true, allowedModels: route })
})

test('a stale Limits namespace does not hide the current Selection Save from the Root pointer', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const route = [{ provider: 'alpha', model: 'fast' }]
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-stale-pointer-plane-'), {
    enabled: false, allowedModels: route,
    limits: { maxDepth: 1, maxActiveSubagents: 8 },
  })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const otherEditor = new DirectConfigPort(ctx, undefined, () => undefined)
  const { calls } = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)
  const openedSelection = readySection(port.subagentModelSelection.read())
  await stageSubagentNumber(ui, 'Maximum recursion depth', '2')
  await toggleSubagentEnabled(ui)
  assert.match(ui.vt.getViewport().join('\n'), /2 unsaved changes · Limits 1 · Model selection 1/u)

  const newer = readySection(otherEditor.subagentLimits.read())
  assert.deepEqual(await otherEditor.subagentLimits.mutate({ maxDepth: { kind: 'set', value: 4 } }, newer.revision, newer.generation), { kind: 'accepted' })
  ui.app.requestRender()
  await waitForFrame(() => ui.vt.getViewport().join('\n'),
    frame => /Limits\s+Last-known · read-only/u.test(frame) && /Save \[S\]/u.test(frame),
    () => ui.vt.waitForRender(), 'the Root bar must keep the independently committable Save span')
  await clickPainted(ui, 'Save [S]', ui.vt.getViewport().length - 1)
  await waitForFrame(() => ui.vt.getViewport().join('\n'),
    frame => /Limits: Could not save/u.test(frame) && /Selection: Saved/u.test(frame),
    () => ui.vt.waitForRender(), 'the pointer Save must settle the current Selection namespace')

  assert.deepEqual(calls.slice(1), [{
    ns: 'subagent-model-selection-settings',
    ops: [{ op: 'set', path: ['enabled'], value: true }],
    revision: openedSelection.revision,
  }])
  assert.deepEqual(readySection(port.subagentLimits.read()).effective, { maxDepth: 4, maxActiveSubagents: 8 })
  assert.deepEqual(plane.userConfig('subagent'), { maxDepth: 4, maxActiveSubagents: 8 })
  assert.deepEqual(plane.userConfig('subagent-model-selection-settings'), { enabled: true, allowedModels: route })
})

test('a Subagent profile write blocked by a command-line overlay stays unverified and preserves the document', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Loader)
  const plane = await mountSubagentSectionPlane(ctx, life.tempDir('subagent-overlay-plane-'), {
    enabled: false, allowedModels: [], overlayLimits: { maxDepth: 4, maxActiveSubagents: 8 },
  })
  const port = new DirectConfigPort(ctx, undefined, () => undefined)
  const { calls } = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  await openSubagentSettings(ui)
  const opened = readySection(port.subagentLimits.read())
  assert.equal(opened.effective.maxDepth, 4)
  await stageSubagentNumber(ui, 'Maximum recursion depth', '0')
  await settingsKey(ui, 's')
  await waitForFrame(() => ui.vt.getViewport().join('\n'), frame => /Limits: Could not confirm save/u.test(frame),
    () => ui.vt.waitForRender(), 'the official overlay refusal must never paint Verified')
  assert.deepEqual(calls, [{ ns: 'subagent', ops: [{ op: 'set', path: ['maxDepth'], value: 0 }], revision: opened.revision }])
  assert.equal(readySection(port.subagentLimits.read()).effective.maxDepth, 4)
  assert.equal(plane.userConfig('subagent'), undefined, 'the ConfigEditor refusal did not create a profile override')
  const frame = ui.vt.getViewport()
  const detailsHeader = frame.find(line => line.includes('[Details]'))
  assert.ok(detailsHeader !== undefined, 'the wide frame keeps the Details column')
  const detailStart = detailsHeader.indexOf('[Details]')
  const detailRegion = frame.map(line => line.slice(detailStart)).join(' ').replace(/\s+/gu, ' ')
  assert.match(detailRegion, /is overridden by a home patch or command-line/u)
  assert.doesNotMatch(ui.vt.getViewport().join('\n'), /Limits: Saved/u)
})

test('a real Settings Confirm drives the Host registry and the next model request', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  // The production visual row injects the official Session read service; this
  // suite proves the REGISTRY/catalog contract, so a stand-in that never serves
  // an observation is sufficient (no model turn publishes here).
  await ctx.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
  await ctx.plugin(Loader)
  await mountVisualToolsSettingsPlane(ctx, join(life.tempDir('visual-tools-ui-host-'), 'plane'))
  const port = new DirectConfigPort(ctx, undefined, () => undefined)

  // An unrelated resident tool proves the switch changes only the visual group.
  ctx.tools.register({
    name: 'probe_unrelated_tool',
    description: 'an unrelated Host tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    execute: async () => 'unrelated',
  } as unknown as ToolDefinition)

  assert.equal(port.visualTools.read()?.enabled, true)
  const before = await requestTools(ctx, 'ui-probe-before', 'ui-before')
  assert.ok(before.includes(CHART_TOOL_NAME))
  assert.ok(before.includes(SVG_TOOL_NAME))
  assert.ok(before.includes(PRESENT_VISUAL_TOOL_NAME), 'the NEXT request carries the publication tool')
  assert.ok(before.includes('probe_unrelated_tool'))

  const ui = mountSettingsUi(port)
  t.onTestFinished(() => ui.dispose())
  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Tools')

  // L0 -> L1 -> L2 inline choice; On is current, so Down selects Off.
  ui.vt.sendInput('\r')
  await ui.vt.waitForRender()
  ui.vt.sendInput('\r')
  await ui.vt.waitForRender()
  assert.match(ui.vt.getViewport().join('\n'), /Choose value/)
  ui.vt.sendInput('\x1b[B')
  await ui.vt.waitForRender()
  ui.vt.sendInput('\r')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /\bSaved\b/.test(frame),
    () => ui.vt.waitForRender(),
    'the Settings Confirm Off must settle as Verified',
  )
  assert.doesNotMatch(ui.vt.getViewport().join('\n'), /Status\s+Saved/u,
    'the Root scalar paints the short feedback without the Status label')

  // The UI decision reached the real Host configuration and registry.
  assert.equal(port.visualTools.read()?.enabled, false)
  assert.equal(port.visualTools.read()?.applied, false)
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), undefined)
  assert.equal(ctx.tools.get(SVG_TOOL_NAME), undefined)
  assert.equal(ctx.tools.get(PRESENT_VISUAL_TOOL_NAME), undefined)
  assert.notEqual(ctx.tools.get('probe_unrelated_tool'), undefined, 'the unrelated tool was untouched')
  assert.doesNotMatch(ptcSdkOf(ctx), /dsh_pi_tui_chart/u)
  assert.doesNotMatch(ptcSdkOf(ctx), /dsh_pi_tui_svg/u)
  assert.doesNotMatch(ptcSdkOf(ctx), /present_visual/u)
  assert.match(ptcSdkOf(ctx), /probe_unrelated_tool/u)
  const afterOff = await requestTools(ctx, 'ui-probe-off', 'ui-off')
  assert.equal(afterOff.includes(CHART_TOOL_NAME), false, 'the NEXT model request does not carry the chart tool')
  assert.equal(afterOff.includes(SVG_TOOL_NAME), false, 'the NEXT model request does not carry the SVG tool')
  assert.equal(afterOff.includes(PRESENT_VISUAL_TOOL_NAME), false, 'nor the publication tool')
  assert.ok(afterOff.includes('probe_unrelated_tool'), 'and unrelated tools stay in the request catalog')

  // Confirm On again through the SAME workspace and Host: both definitions
  // return, and the next request carries them exactly once.
  ui.vt.sendInput('\r') // reopen the settled row's choice
  await ui.vt.waitForRender()
  ui.vt.sendInput('\x1b[A') // Off -> On
  await ui.vt.waitForRender()
  ui.vt.sendInput('\r')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /\bSaved\b/.test(frame) && /On\b/.test(frame),
    () => ui.vt.waitForRender(),
    'the Settings Confirm On must settle as Verified',
  )
  assert.doesNotMatch(ui.vt.getViewport().join('\n'), /Status\s+Saved/u,
    'the Root scalar paints the short feedback without the Status label')
  assert.equal(port.visualTools.read()?.enabled, true)
  assert.equal(port.visualTools.read()?.applied, true)
  assert.notEqual(ctx.tools.get(CHART_TOOL_NAME), undefined)
  assert.notEqual(ctx.tools.get(SVG_TOOL_NAME), undefined)
  assert.notEqual(ctx.tools.get(PRESENT_VISUAL_TOOL_NAME), undefined)
  assert.match(ptcSdkOf(ctx), /dsh_pi_tui_chart/u)
  assert.match(ptcSdkOf(ctx), /dsh_pi_tui_svg/u)
  assert.match(ptcSdkOf(ctx), /present_visual/u)
  const afterOn = await requestTools(ctx, 'ui-probe-on', 'ui-on')
  assert.equal(afterOn.filter(name => name === CHART_TOOL_NAME).length, 1)
  assert.equal(afterOn.filter(name => name === SVG_TOOL_NAME).length, 1)
  assert.equal(afterOn.filter(name => name === PRESENT_VISUAL_TOOL_NAME).length, 1)
})

/** Mount the real FR5-B rows (agent-loop + bash-sandbox + session log) over a
 *  real profile/bundle. The sandbox services are the official local ones. */
async function bootHostSectionsUi(
  ctx: Context,
  workRoot: string,
  initial: Parameters<typeof mountHostSectionsPlane>[2] = {},
): Promise<DirectConfigPort> {
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(SubprocessLocal)
  await ctx.plugin(SandboxLocal)
  await ctx.plugin(SandboxPolicy)
  await ctx.plugin(Loader)
  await mountHostSectionsPlane(ctx, workRoot, initial)
  return new DirectConfigPort(ctx, undefined, () => undefined)
}

/** Click one painted control through the real Root hit map (press -> repaint -> release). */
async function clickUiPainted(ui: UiHarness, text: string, rowHint?: number): Promise<void> {
  await clickPainted(ui, text, rowHint)
}

test('Root pointer journeys save the real Agent-loop and Shell-execution pages through the official plane', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  const port = await bootHostSectionsUi(ctx, life.tempDir('fr5b-ui-plane-'), {
    agentLoop: { maxParallelToolCalls: 1 },
    bashSandbox: { timeoutMs: 60_000 },
  })
  const recorder = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())

  // ── Agent loop: explicit Rows entry -> the SAME Detail tenant -> one Confirm
  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Agent')
  await settingsKey(ui, '\r')
  for (let step = 0; step < 8 && !/> Parallel tool calls/u.test(ui.vt.getViewport().join('\n')); step += 1) {
    await settingsKey(ui, '\x1b[B')
  }
  const selectedFrame = ui.vt.getViewport().join('\n')
  assert.match(selectedFrame, /> Parallel tool calls/u, 'the Rows selection reaches the single value')
  assert.doesNotMatch(selectedFrame, /Current value/u, 'selecting the row alone never mounts the tenant')
  // The painted Rows forward hint IS the explicit entry (one press+release).
  await clickUiPainted(ui, 'Enter change')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Settings · Agent · Parallel tool calls/u.test(frame) && /Value:\s*1/u.test(frame),
    () => ui.vt.waitForRender(), 'the tenant opens its raw Input inside the SAME Detail pane',
  )
  const loopOpened = readySection(port.agentLoopSettings.read())
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '3')
  await clickUiPainted(ui, 'Confirm [Enter]')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /\bSaved\b/u.test(frame) && /Current value\s+3/u.test(frame),
    () => ui.vt.waitForRender(), 'ONE Confirm verifies against the real Host readback',
  )
  assert.equal(recorder.calls.length, 1, 'ONE Confirm is exactly ONE official mutation')
  assert.deepEqual(recorder.calls.at(-1), {
    ns: 'agent-loop',
    ops: [{ op: 'set', path: ['maxParallelToolCalls'], value: 3 }],
    revision: loopOpened.revision,
  })
  assert.equal(readySection(port.agentLoopSettings.read()).effective.maxParallelToolCalls, 3)
  assert.equal(ctx.agentLoop.config.maxParallelToolCalls.get(), 3,
    'the official Host the next Agent step reads is the saved value')
  // Back returns to the SAME Rows selection with the fresh authoritative row.
  await clickUiPainted(ui, 'Back [Esc]')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Settings · Agent · Rows/u.test(frame) && /Parallel tool calls\s+3/u.test(frame),
    () => ui.vt.waitForRender(), 'the Row follows the official readback',
  )
  assert.equal(recorder.calls.length, 1, 'leaving never writes again')

  // A raw Input owns its keys: the parent region key is refused, Cancel drops
  // the draft with ZERO writes and the clean tenant leaves on its own Esc.
  await settingsKey(ui, '\r')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Value:\s*3/u.test(frame),
    () => ui.vt.waitForRender(), 'the fresh Change re-enters the Input',
  )
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '4')
  await settingsKey(ui, '\t')
  assert.match(ui.vt.getViewport().join('\n'), /Value:\s*4/u, 'the parent Tab never leaves a raw Input')
  assert.equal(recorder.calls.length, 1, 'parent navigation never dispatched a write')
  await settingsKey(ui, '\x1b') // Cancel the Input
  await settingsKey(ui, '\x1b') // clean Back -> the SAME Rows
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Settings · Agent · Rows/u.test(frame),
    () => ui.vt.waitForRender(), 'a cancelled draft never reaches the Host',
  )
  assert.equal(recorder.calls.length, 1, 'the discarded draft never reached the Host')

  // ── Shell execution: the grouped Detail tenant, ONE official batch ────────
  await ui.vt.sendInput('\x1b') // Agent rows -> the category rail
  await ui.vt.waitForRender()
  await ui.vt.sendInput('\x1b[H') // the rail walk is absolute from About
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Tools')
  await settingsKey(ui, '\r')
  for (let step = 0; step < 8 && !/> Shell execution/u.test(ui.vt.getViewport().join('\n')); step += 1) {
    await settingsKey(ui, '\x1b[B')
  }
  const shellFrame = (): string => ui.vt.getViewport().join('\n')
  // Selecting the row is NOT a mount; the painted `Open…` body entry IS.
  await clickUiPainted(ui, '> Shell execution')
  assert.doesNotMatch(shellFrame(), /Command timeout/u, 'a row click only selects the row')
  assert.match(shellFrame(), /Open…/u, 'the Detail preview paints its explicit OPEN entry')
  assert.equal(recorder.calls.length, 1, 'selecting the row never writes and never mounts the group')
  await clickUiPainted(ui, 'Open…')
  await waitForFrame(
    () => shellFrame(),
    frame => /Settings · Tools · Shell execution/u.test(frame) && /Command timeout\s+60 s/u.test(frame),
    () => ui.vt.waitForRender(), 'the real Root opens the grouped Shell tenant',
  )
  const shellOpened = readySection(port.shellExecutionSettings.read())
  // A field click only SELECTS; the explicit Edit opens the raw Input.
  await clickUiPainted(ui, 'Command timeout')
  assert.doesNotMatch(shellFrame(), /Value:|Edit Command timeout/u, 'a field click never starts the editor')
  await clickUiPainted(ui, 'Edit [Enter]')
  await waitForFrame(
    () => shellFrame(),
    frame => /Edit Command timeout \(ms\)/u.test(frame) && /Stage \[Enter\]/u.test(frame),
    () => ui.vt.waitForRender(), 'the explicit Edit opens the field Input',
  )
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '45000')
  await clickUiPainted(ui, 'Stage [Enter]')
  await waitForFrame(
    () => shellFrame(),
    frame => /Command timeout\s+45 s/u.test(frame) && /1 unsaved change/u.test(frame),
    () => ui.vt.waitForRender(), 'Stage only stages the local draft',
  )
  assert.equal(recorder.calls.length, 1, 'Stage never dispatches an official mutation')
  assert.equal(readySection(port.shellExecutionSettings.read()).effective.timeoutMs, 60_000,
    'the Host still serves the old timeout')
  // The second field gets its OWN explicit Edit -> Stage.
  await clickUiPainted(ui, 'Output cap per stream')
  await clickUiPainted(ui, 'Edit [Enter]')
  await waitForFrame(
    () => shellFrame(),
    frame => /Edit Output cap per stream \(bytes\)/u.test(frame),
    () => ui.vt.waitForRender(), 'the second field opens its own editor',
  )
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '128000')
  await clickUiPainted(ui, 'Stage [Enter]')
  await waitForFrame(
    () => shellFrame(),
    frame => /2 unsaved changes/u.test(frame) && /Command timeout\s+45 s/u.test(frame)
      && /Output cap per stream\s+128 kB/u.test(frame),
    () => ui.vt.waitForRender(), 'both local drafts stay in the same group',
  )
  assert.equal(recorder.calls.length, 1, 'two local Stages still write nothing')
  assert.equal(readySection(port.shellExecutionSettings.read()).effective.maxOutputBytes, 64_000,
    'the second cap has not moved either')
  await clickUiPainted(ui, 'Save [S]')
  await waitForFrame(
    () => shellFrame(),
    frame => /\bSaved\b/u.test(frame),
    () => ui.vt.waitForRender(), 'ONE Save verifies the grouped batch',
  )
  assert.equal(recorder.calls.length, 2)
  assert.deepEqual(recorder.calls.at(-1), {
    ns: 'bash-sandbox',
    ops: [
      { op: 'set', path: ['timeoutMs'], value: 45_000 },
      { op: 'set', path: ['maxOutputBytes'], value: 128_000 },
    ],
    revision: shellOpened.revision,
  })
  assert.deepEqual(readySection(port.shellExecutionSettings.read()).effective, {
    executor: 'bash', timeoutMs: 45_000, maxOutputBytes: 128_000,
  })
  const liveShell = ctx.shell as unknown as { config: { timeoutMs: { get(): number }; maxOutputBytes: { get(): number } } }
  assert.equal(liveShell.config.timeoutMs.get(), 45_000)
  assert.equal(liveShell.config.maxOutputBytes.get(), 128_000)
  assert.match(shellFrame(), /Settings · Tools · Shell execution/u, 'Save stays in the SAME group')

  // ── second batch: set ONE cap and officially unset the other ─────────────
  const second = readySection(port.shellExecutionSettings.read())
  await clickUiPainted(ui, 'Command timeout')
  await clickUiPainted(ui, 'Edit [Enter]')
  await waitForFrame(
    () => shellFrame(),
    frame => /Edit Command timeout \(ms\)/u.test(frame),
    () => ui.vt.waitForRender(), 'the fresh Edit re-opens the field',
  )
  await settingsKey(ui, '\x15')
  await settingsKey(ui, '5000')
  await clickUiPainted(ui, 'Stage [Enter]')
  await waitForFrame(
    () => shellFrame(),
    frame => /Command timeout\s+5 s/u.test(frame),
    () => ui.vt.waitForRender(), 'the next timeout is staged locally',
  )
  await clickUiPainted(ui, 'Output cap per stream')
  await clickUiPainted(ui, 'Details…')
  await waitForFrame(
    () => shellFrame(),
    frame => /Reset to inherited…/u.test(frame) && new RegExp(`Inherited\\s+${second.inherited.maxOutputBytes} bytes`, 'u').test(frame),
    () => ui.vt.waitForRender(), 'the selected field Advanced paints the REAL inherited value',
  )
  await clickUiPainted(ui, 'Reset to inherited…')
  await waitForFrame(
    () => shellFrame(),
    frame => /Reset staged/u.test(frame) && /2 unsaved changes/u.test(frame),
    () => ui.vt.waitForRender(), 'the official unset is STAGED, never written immediately',
  )
  assert.equal(recorder.calls.length, 2, 'no official write before the explicit Save')
  assert.deepEqual(readySection(port.shellExecutionSettings.read()).effective, {
    executor: 'bash', timeoutMs: 45_000, maxOutputBytes: 128_000,
  }, 'the Host section really keeps the previous batch until Save')
  await clickUiPainted(ui, 'Save [S]')
  await waitForFrame(
    () => shellFrame(),
    frame => /\bSaved\b/u.test(frame),
    () => ui.vt.waitForRender(), 'the mixed set + official unset batch verifies',
  )
  assert.equal(recorder.calls.length, 3)
  assert.deepEqual(recorder.calls.at(-1), {
    ns: 'bash-sandbox',
    ops: [
      { op: 'set', path: ['timeoutMs'], value: 5_000 },
      { op: 'unset', path: ['maxOutputBytes'] },
    ],
    revision: second.revision,
  })
  const afterReset = readySection(port.shellExecutionSettings.read()).effective
  assert.deepEqual(afterReset, {
    executor: 'bash', timeoutMs: 5_000, maxOutputBytes: second.inherited.maxOutputBytes,
  }, 'the readback is the REAL inherited cap, never a guessed default')
  assert.equal(liveShell.config.timeoutMs.get(), 5_000)
  assert.equal(liveShell.config.maxOutputBytes.get(), second.inherited.maxOutputBytes)
  const inheritedCap = second.inherited.maxOutputBytes % 1000 === 0
    ? `${second.inherited.maxOutputBytes / 1000} kB`
    : `${second.inherited.maxOutputBytes} bytes`
  await clickUiPainted(ui, 'Back [Esc]')
  await waitForFrame(
    () => shellFrame(),
    frame => /Settings · Tools · Rows/u.test(frame) && new RegExp(`> Shell execution\\s+5 s · ${inheritedCap}`, 'u').test(frame)
      && new RegExp(`Value\\s+5 s · ${inheritedCap}`, 'u').test(frame),
    () => ui.vt.waitForRender(), 'the Rows summary and its Detail preview follow the official readback',
  )
})

test('the scoped Details Reset on the real Agent-loop tenant sends the official unset and reads the Host back', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  const port = await bootHostSectionsUi(ctx, life.tempDir('fr5b-ui-reset-plane-'), {
    agentLoop: { maxParallelToolCalls: 1 },
    user: { 'agent-loop': { maxParallelToolCalls: 5 } },
  })
  const recorder = recordOfficialSubagentMutations(ctx, t)
  const ui = mountSettingsUi(port)
  life.defer(() => ui.dispose())
  ui.invoke('settings')
  await ui.vt.waitForRender()
  await selectSettingsCategory(ui.vt, 'Agent')
  await settingsKey(ui, '\r')
  for (let step = 0; step < 8 && !/> Parallel tool calls/u.test(ui.vt.getViewport().join('\n')); step += 1) {
    await settingsKey(ui, '\x1b[B')
  }
  assert.match(ui.vt.getViewport().join('\n'), /Parallel tool calls\s+5/u,
    'the row states the authoritative USER override')
  // The scoped `?` is the Details command: it opens Advanced WITHOUT passing
  // through the raw Input, so the Reset journey never becomes an edit detour.
  await settingsKey(ui, '?')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Effective\s+5/u.test(frame) && /Inherited\s+1/u.test(frame) && /Differs from base/u.test(frame),
    () => ui.vt.waitForRender(), 'the scoped Details opens the Advanced disclosure in place',
  )
  assert.doesNotMatch(ui.vt.getViewport().join('\n'), /Value:\s/u, 'Advanced shares the SAME pane')
  // Cancel the confirmation first: zero writes, back on Advanced.
  await clickUiPainted(ui, 'Reset to inherited…')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /The Host readback decides the value\./u.test(frame) && /Confirm \[Enter\]/u.test(frame),
    () => ui.vt.waitForRender(), 'the confirmation paints its necessary risk copy',
  )
  await settingsKey(ui, '\x1b')
  assert.match(ui.vt.getViewport().join('\n'), /Effective\s+5/u, 'Cancel returns to Advanced')
  assert.equal(recorder.calls.length, 0, 'opening or cancelling the confirmation never writes')
  // The real official unset, then the same-generation readback.
  await settingsKey(ui, 'x')
  await clickUiPainted(ui, 'Confirm [Enter]')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /\bSaved\b/u.test(frame) && /Current value\s+1/u.test(frame),
    () => ui.vt.waitForRender(), 'Reset reads back the inherited bundle value',
  )
  assert.deepEqual(recorder.calls.at(-1)?.ops, [{ op: 'unset', path: ['maxParallelToolCalls'] }],
    'Reset is the official unset, never set(inherited)')
  const readback = readySection(port.agentLoopSettings.read())
  assert.equal(readback.effective.maxParallelToolCalls, 1)
  assert.equal(ctx.agentLoop.config.maxParallelToolCalls.get(), 1)
  // An explicit Reset is an INTENT even when effective == inherited: the next
  // confirmation dispatches the official unset again.
  const beforeRepeat = recorder.calls.length
  await settingsKey(ui, '?')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /Matches base/u.test(frame),
    () => ui.vt.waitForRender(), 'the equal-inherited state is stated truthfully',
  )
  await settingsKey(ui, 'x')
  await clickUiPainted(ui, 'Confirm [Enter]')
  await waitForFrame(
    () => ui.vt.getViewport().join('\n'),
    frame => /\bSaved\b/u.test(frame),
    () => ui.vt.waitForRender(), 'the repeated explicit Reset verifies',
  )
  assert.equal(recorder.calls.length, beforeRepeat + 1, 'the repeated intent really dispatched once')
  assert.deepEqual(recorder.calls.at(-1)?.ops, [{ op: 'unset', path: ['maxParallelToolCalls'] }],
    'effective == inherited still sends the official unset')
})
