/**
 * Team mode default sync + progress-updates dedup over the REAL in-process
 * Host/Client wire.
 *
 * CASE A: the real `createRemoteApplicationHostFixture` Host, the real
 * `@deepseek-ai/dsh-agent-team` service registered as the official `agent-team`
 * settings row, the real generated `settings` Remote, the real RemoteConfigPort
 * teamDefault adapter, the real RemoteTeamModePort, and `createModelCommands`
 * (the `/model` Team control). The `/model` Team ON write must set the Session
 * selection AND the new-root `agent-team.defaultEnabled`, a new root Session
 * really inherits it, and a conflicting default save keeps the committed
 * Session change while notifying the upstream dsh-web copy.
 *
 * CASE B: the real Host `SystemPrompt` + the real
 * `@deepseek-ai/dsh-progress-updates` preset plugin + the real
 * `HostAgentPromptOwner`: on a non-TUI Turn the official
 * `behavior:progress-updates` section is untouched; on a TUI-eligible Turn the
 * section stays in `sections` with `text === ''` (never filtered) so its
 * admission is really withdrawn and only the TUI policy is sent; a TUI Focus
 * Turn empties both; returning to a non-TUI Turn restores the official text;
 * subagent/side Agents are never suppressed and owner disposal uninstalls the
 * waterfall exactly.
 *
 * ABSENT: a physical terminal and a real user DSH_HOME.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import SettingsForms from '@deepseek-ai/dsh-settings'
import { loadProfileDirectory, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { hostConnection } from '../support/host-connection.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteBackendRuntime } from '../../src/app/remote/runtime.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import { RemoteTeamModePort } from '../../src/runtime/remote/team-mode-remote.ts'
import { createModelCommands, TEAM_DEFAULT_SAVE_FAILED_NOTICE, type ModelCommandDeps } from '../../src/tui/commands/models.ts'
import type { ModelPickerRequest, ModelPresentation } from '../../src/app/command/model-presentation.ts'
import type { ModelDirectoryDto } from '../../src/runtime/catalog-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createRemoteApplicationHostFixture, testPromptSerializer, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { acquireMainSurfaceReference } from '../../src/runtime/remote/session-reference.ts'
import { PI_TUI_PROMPT_PRESENCE_NAMESPACE, parsePresenceSyncResult } from '../../src/runtime/remote/pi-tui-prompt-presence-contract.ts'
import { HostAgentPromptOwner } from '../../src/app/host/features/agent-prompt.ts'
import { OFFICIAL_PROGRESS_UPDATES_SECTION_NAME, PROGRESS_UPDATES_SECTION_NAME } from '../../src/domain/communication/policy.ts'

const AGENT_TEAM_ROW_ID = 'agent-team'

const DIRECTORY: ModelDirectoryDto = {
  default: { provider: 'smoke', model: 'smoke' },
  routableProviders: ['smoke'],
  groups: [{ id: 'smoke', name: 'Smoke', models: [{ id: 'smoke', name: 'Smoke' }] }],
  failures: [],
}

/**
 * Mount a disposable official Settings plane whose loader row IS the real
 * `@deepseek-ai/dsh-agent-team` plugin (row id = settings namespace).
 */
async function mountAgentTeamSettingsPlane(ctx: Context, root: string): Promise<void> {
  const profileDir = join(root, 'profile')
  const bundleDir = join(root, 'bundle')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'agent-team-settings-profile',
    private: true,
    dsh: { profile: { bundles: ['agent-team-settings-bundle'], patch: 'cordis.patch.yml' } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: 'agent-team-settings-bundle',
    version: '0.0.0',
    private: true,
    dsh: { bundle: { patch: ['./cordis.patch.yml'] } },
  }, null, 2))
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), [
    '- insert:',
    `    - id: ${AGENT_TEAM_ROW_ID}`,
    "      name: '@deepseek-ai/dsh-agent-team'",
    '      config:',
    '        maxTasks: 256',
    '',
  ].join('\n'))
  symlinkSync(bundleDir, join(profileDir, 'node_modules', 'agent-team-settings-bundle'), 'dir')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchPath, '[]\n')
  const anchor = join(process.cwd(), 'package.json')
  ctx.provide('profileContext', {
    name: 'agent-team-settings-profile',
    dir: profileDir,
    patchPath,
    installAnchor: anchor,
    cwd: root,
    home: root,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  } as never)
  await ctx.plugin(ConfigEditor)
  await ctx.plugin(SettingsForms)
  const profile = loadProfileDirectory('dsh', profileDir, anchor)
  await mountRootInclude(
    ctx,
    patchPath,
    [...profile.layers.flatMap(layer => layer.patches), ...profile.patches],
    pathToFileURL(anchor).href,
    'dsh',
  )
  await ctx.loader.await()
}

interface NotifyRecord {
  readonly text: string
  readonly kind?: 'info' | 'error'
}

/** Open the real `/model` command and capture its one ModelPickerRequest. */
async function openModelRequest(options: {
  readonly sessionId: string
  readonly config: unknown
  readonly teamMode: RemoteTeamModePort
  readonly notifies: NotifyRecord[]
  readonly diagLines: string[]
  readonly signal?: AbortSignal
}): Promise<ModelPickerRequest> {
  const signal = options.signal ?? new AbortController().signal
  const scope = { sessionId: options.sessionId } as never
  const liveScope = { sessionId: options.sessionId } as never
  let captured: ModelPickerRequest | undefined
  const presentation: ModelPresentation = {
    notify: (text: string, kind?: 'info' | 'error') => { options.notifies.push({ text, kind }) },
    open: (request) => {
      captured = request
      return {
        setLoading: () => {},
        setDirectory: () => {},
        setLoadError: () => {},
        isDisposed: () => false,
        close: () => {},
      }
    },
  }
  const runner = {
    signal,
    currentSessionId: options.sessionId,
    diag: createDiag({
      filePath: undefined,
      stderrLevel: 'off',
      sinks: [{ write: (line: string) => { options.diagLines.push(line) } }],
    }),
    catalog: {
      models: {
        available: () => true,
        loadDirectory: async () => DIRECTORY,
        sessionSelection: () => undefined,
        selectSessionModel: async () => ({ ownership: 'current', outcome: { kind: 'committed', value: { provider: 'smoke', model: 'smoke' } } }),
      },
      presets: { available: () => false },
      skills: { available: () => false },
    },
    captureSessionScope: () => scope,
    captureLiveSessionScope: () => liveScope,
    isSessionScopeCurrent: () => true,
    withWriter: async (_writerScope: unknown, task: () => unknown) => await task(),
    teamMode: options.teamMode,
    refreshStatus: () => {},
    updateWelcomeCard: () => {},
    setModelSelectionPending: () => {},
    sessionTransitionPending: () => false,
    backendKind: 'remote' as const,
    config: options.config,
  }
  const deps = {
    runner,
    app: {} as never,
    modelPresentation: presentation,
    registerOne: () => {},
    recordCommandDraftDisposition: () => {},
    notifyOutcome: () => {},
  } as unknown as ModelCommandDeps
  const commands = createModelCommands(deps)
  await commands.openModel('models')
  assert.ok(captured !== undefined, 'the /model command opened its presentation')
  return captured
}

interface HostSettingsFace {
  describe(): readonly { ns: string; revision?: number }[]
  mutate(
    ns: string,
    ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[],
    expectedRevision?: number,
  ): Promise<unknown>
}

test('the /model Team write updates the real agent-team.defaultEnabled through the Remote wire and new root Sessions inherit it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'team-default-wire')
  await host.ctx.plugin(SubagentRuntime)
  await mountAgentTeamSettingsPlane(host.ctx, join(host.workRoot, 'agent-team-plane'))

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  const assembled = await createRemoteBackendRuntime({
    runtime: client,
    promptSerializer: testPromptSerializer,
    fetch: hostRuntime.carrier.fetch,
  })
  t.onTestFinished(async () => {
    assembled.dispose()
    await client.dispose()
    await hostRuntime.dispose()
    await host.dispose()
  })

  const config = assembled.backend.config
  assert.ok(config instanceof RemoteConfigPort, 'the assembled backend uses the production Remote config adapter')
  assert.equal(config.configReadiness(), 'ready')
  const teamDefault = config.teamDefault
  assert.ok(teamDefault !== undefined, 'the Remote config port exposes the teamDefault sub-domain')
  const teamMode = new RemoteTeamModePort(client as never)

  const opened = teamDefault.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.deepEqual(opened.effective, { defaultEnabled: false })
  assert.deepEqual(opened.inherited, { defaultEnabled: false })
  assert.deepEqual(opened.overridden, { defaultEnabled: false })

  const team = host.ctx.get('agentTeams') as { isEnabled(agent: unknown): boolean }
  const s1 = SessionId('team-default-wire-s1')
  const agent1 = await host.harness.create(s1, { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  const ref1 = acquireMainSurfaceReference(client.sessions, s1)
  t.onTestFinished(() => { ref1.release() })
  await waitFor('the S1 Client binding to open', () => client.sessions.binding(s1)?.session.getSnapshot().openState === 'open')

  assert.equal(team.isEnabled(agent1), false, 'the Host Team service starts OFF for the first root Session')
  assert.deepEqual(teamMode.read(s1), { kind: 'ready', enabled: false, modelRequestHistory: 'none' })

  // ① /model Team ON: the real command attempt commits the Session selection
  // and then syncs `agent-team.defaultEnabled` through the same real settings wire.
  const first = await openModelRequest({ sessionId: s1, config, teamMode, notifies: [], diagLines: [] })
  const firstAdmission = first.team!.begin()
  assert.equal(firstAdmission.kind, 'admitted')
  if (firstAdmission.kind !== 'admitted') return
  assert.deepEqual(await firstAdmission.attempt.run(), { kind: 'committed' })
  assert.equal(team.isEnabled(agent1), true, 'the real Host Team service observes the committed /model write')
  await waitFor('S1 Team mode projects through the wire', () => {
    const read = teamMode.read(s1)
    return read.kind === 'ready' && read.enabled === true
  })
  const afterOn = teamDefault.read()
  assert.equal(afterOn.kind, 'ready')
  if (afterOn.kind === 'ready') assert.deepEqual(afterOn.effective, { defaultEnabled: true })

  // ② A new root Session really inherits the saved default at Host agent/created.
  const s2 = SessionId('team-default-wire-s2')
  const agent2 = await host.harness.create(s2, { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  await waitFor('S2 inherits the default through agent/created', () => team.isEnabled(agent2))
  assert.equal(team.isEnabled(agent2), true, 'the new root Session is Team-enabled by the Host default')

  // ③ Write the default false over the real settings wire: a later root stays
  // OFF, and the already-existing Sessions keep their own selection.
  const beforeOff = teamDefault.read()
  assert.equal(beforeOff.kind, 'ready')
  if (beforeOff.kind !== 'ready') return
  assert.deepEqual(await teamDefault.setDefaultEnabled(false, beforeOff.revision, beforeOff.generation), { kind: 'accepted' })
  const afterOff = teamDefault.read()
  assert.equal(afterOff.kind, 'ready')
  if (afterOff.kind === 'ready') assert.deepEqual(afterOff.effective, { defaultEnabled: false })
  const s3 = SessionId('team-default-wire-s3')
  const agent3 = await host.harness.create(s3, { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(team.isEnabled(agent3), false, 'a new root Session stays OFF after the default was cleared')
  assert.equal(team.isEnabled(agent1), true, 'the earlier root Session keeps its own Team selection')
  assert.equal(team.isEnabled(agent2), true, 'the earlier inherited root Session keeps its own Team selection')

  // ④ A conflicting default save (stale revision) still keeps the committed
  // Session change and surfaces the exact non-blocking dsh-web notice once.
  const s4 = SessionId('team-default-wire-s4')
  const agent4 = await host.harness.create(s4, { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  const ref4 = acquireMainSurfaceReference(client.sessions, s4)
  t.onTestFinished(() => { ref4.release() })
  await waitFor('the S4 Client binding to open', () => client.sessions.binding(s4)?.session.getSnapshot().openState === 'open')
  assert.equal(team.isEnabled(agent4), false)
  const beforeConflict = teamDefault.read()
  assert.equal(beforeConflict.kind, 'ready')
  if (beforeConflict.kind !== 'ready') return
  const hostSettings = (host.ctx as unknown as { settings: HostSettingsFace }).settings
  const live = hostSettings.describe().find(entry => entry.ns === AGENT_TEAM_ROW_ID)
  assert.ok(live !== undefined && live.revision !== undefined, 'the real agent-team settings row is visible')
  await hostSettings.mutate(AGENT_TEAM_ROW_ID, [{ op: 'set', path: ['defaultEnabled'], value: true }], live.revision)
  await config.describe()
  const directConflict = await teamDefault.setDefaultEnabled(true, beforeConflict.revision, beforeConflict.generation)
  assert.equal(directConflict.kind, 'conflict', 'the captured pre-mutation revision is a real Host conflict')
  const staleTeamDefault = {
    read: () => beforeConflict,
    setDefaultEnabled: (enabled: boolean, revision: number, generation: object) =>
      teamDefault.setDefaultEnabled(enabled, revision, generation),
  }
  const conflictConfig = new Proxy(config, {
    get: (target, property) => {
      if (property === 'teamDefault') return staleTeamDefault
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const notifies: NotifyRecord[] = []
  const diagLines: string[] = []
  const conflictRequest = await openModelRequest({ sessionId: s4, config: conflictConfig, teamMode, notifies, diagLines })
  const conflictAdmission = conflictRequest.team!.begin()
  assert.equal(conflictAdmission.kind, 'admitted')
  if (conflictAdmission.kind !== 'admitted') return
  assert.deepEqual(await conflictAdmission.attempt.run(), { kind: 'committed' },
    'a failed default save never turns the committed Session change into a failure')
  assert.equal(team.isEnabled(agent4), true, 'the committed Session toggle survives the failed default save')
  await waitFor('S4 Team mode projects through the wire', () => {
    const read = teamMode.read(s4)
    return read.kind === 'ready' && read.enabled === true
  })
  assert.deepEqual(notifies, [{ text: TEAM_DEFAULT_SAVE_FAILED_NOTICE, kind: 'info' }])
  assert.ok(diagLines.some(line => line.includes('team default save failed')))
  await config.describe()
  const afterConflict = teamDefault.read()
  assert.equal(afterConflict.kind, 'ready')
  if (afterConflict.kind !== 'ready') return
  assert.deepEqual(afterConflict.effective, { defaultEnabled: true }, 'the external write owns the Host default; the conflict left it untouched')
  assert.deepEqual(await teamDefault.setDefaultEnabled(false, afterConflict.revision, afterConflict.generation), { kind: 'accepted' })
  const restored = teamDefault.read()
  assert.equal(restored.kind, 'ready')
  if (restored.kind === 'ready') assert.deepEqual(restored.effective, { defaultEnabled: false })
})

// ── Case B: progress-updates dedup over the real SystemPrompt ──────────────

class ProgressCaptureAdapter extends LlmAdapter {
  readonly systemTexts: string[] = []
  readonly sectionSnapshots: Array<{
    readonly official: { readonly text: string; readonly retire?: boolean } | undefined
    readonly tui: string | undefined
  }> = []
  agent: { readonly ctx: { get(name: string): unknown }; readonly session: unknown } | undefined

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override listModels(): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider: 'smoke', id: 'smoke', name: 'smoke' }])
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const systems = options.messages.filter(message => message.role === 'system')
    const system = systems.at(-1)
    const blocks = (system?.content ?? []) as readonly { readonly type: string; readonly text?: string }[]
    this.systemTexts.push(blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join(''))
    if (this.agent !== undefined) {
      const systemPrompt = this.agent.ctx.get('systemPrompt') as {
        assemble(input: { scope: unknown; session: unknown }): Promise<{
          sections: Array<{ name: string; text: string; retire?: boolean }>
        }>
      }
      const assembly = await systemPrompt.assemble({ scope: scopeOf(this.agent.ctx as never), session: this.agent.session })
      const official = assembly.sections.find(section => section.name === OFFICIAL_PROGRESS_UPDATES_SECTION_NAME)
      const tui = assembly.sections.find(section => section.name === PROGRESS_UPDATES_SECTION_NAME)
      this.sectionSnapshots.push({
        official: official === undefined ? undefined : { text: official.text, ...(official.retire === undefined ? {} : { retire: official.retire }) },
        tui: tui?.text,
      })
    }
    yield { type: 'finish', reason: { kind: 'stop' } } as never
  }
}

async function runCapturedTurn(
  agent: { followup(message: unknown): unknown; whenIdle(): Promise<unknown> },
  adapter: ProgressCaptureAdapter,
): Promise<string> {
  const before = adapter.systemTexts.length
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(adapter.systemTexts.length, before + 1, 'exactly one model request per turn')
  return adapter.systemTexts[before] as string
}

async function syncPresence(
  host: { readonly ctx: Context & { readonly typertGateway: { invoke(input: unknown): Promise<unknown> } } },
  peer: PeerScope,
  viewedSessionId: string | null,
  displayPreset: 'focus' | 'full',
  revision: number,
): Promise<void> {
  const result = parsePresenceSyncResult(await host.ctx.typertGateway.invoke({
    namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
    method: 'syncView',
    args: { viewedSessionId, displayPreset, revision },
    peer,
    signal: new AbortController().signal,
  }))
  assert.deepEqual(result, { kind: 'applied', revision }, 'the viewer presence must be Host-ACKed before the Turn')
}

test('a TUI Turn withdraws the admitted official behavior:progress-updates via empty text and a non-TUI Turn restores it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const adapter = new ProgressCaptureAdapter()
  const requireFromPreset = createRequire(require.resolve('@deepseek-ai/dsh-agent-preset/package.json'))
  const progressUpdatesModule = requireFromPreset.resolve('@deepseek-ai/dsh-progress-updates')
  const host = await createRemoteApplicationHostFixture(life, 'progress-dedup-wire', {
    llmAdapter: adapter,
    preferences: { progressUpdates: 'off' },
    presetPlugins: [{ id: 'progress-updates', name: progressUpdatesModule }],
  })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  t.onTestFinished(async () => { await hostRuntime.dispose() })
  const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
  t.onTestFinished(async () => { await peer.dispose() })

  const sessionId = SessionId('progress-dedup-wire-s1')
  const agent = await host.harness.create(sessionId, { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  await (host.ctx.get('agentPresets') as { select(agent: unknown, id: string): Promise<unknown> }).select(agent, 'progress-dedup-wire')
  adapter.agent = agent as never

  // ① Non-TUI Turn (no verified TUI viewer): the official section is intact.
  const officialText = adapter.systemTexts.length === 0
  const nonTui = await runCapturedTurn(agent as never, adapter)
  assert.ok(officialText, 'no model text before the first turn')
  assert.match(nonTui, /Send the user a 1–2 sentence update before starting and at natural checkpoints/u)
  assert.equal(adapter.sectionSnapshots[0]?.official?.text.includes('1–2 sentence update before starting'), true)
  assert.equal(adapter.sectionSnapshots[0]?.tui, '', 'the TUI progress section is empty for progressUpdates off')

  // ② TUI-eligible Turn (full viewer): the official section is KEPT but text
  // becomes '' (withdrawal), and only the TUI Off instruction is sent.
  await syncPresence(host, peer, String(sessionId), 'full', 1)
  const tuiFull = await runCapturedTurn(agent as never, adapter)
  assert.equal(adapter.sectionSnapshots[1]?.official?.text, '', 'behavior:progress-updates stays in sections with empty text')
  assert.match(adapter.sectionSnapshots[1]?.tui ?? '', /# Progress updates: Off/u)
  assert.doesNotMatch(tuiFull, /1–2 sentence update before starting/u)
  assert.match(tuiFull, /# Progress updates: Off/u)

  // ③ TUI Focus Turn: both the official and the TUI progress sections are empty.
  await syncPresence(host, peer, String(sessionId), 'focus', 2)
  const tuiFocus = await runCapturedTurn(agent as never, adapter)
  assert.equal(adapter.sectionSnapshots[2]?.official?.text, '')
  assert.equal(adapter.sectionSnapshots[2]?.tui, '')
  assert.doesNotMatch(tuiFocus, /1–2 sentence update before starting/u)
  assert.doesNotMatch(tuiFocus, /# Progress updates:/u)

  // ④ Back to a non-TUI Turn: the official instruction is restored.
  await syncPresence(host, peer, null, 'full', 3)
  const backNonTui = await runCapturedTurn(agent as never, adapter)
  assert.match(backNonTui, /Send the user a 1–2 sentence update before starting and at natural checkpoints/u)
  assert.equal(adapter.sectionSnapshots[3]?.official?.text.includes('1–2 sentence update before starting'), true)
})

test('subagent and side Agents are not suppressed and owner.dispose() uninstalls the waterfall exactly', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const adapter = new ProgressCaptureAdapter()
  const requireFromPreset = createRequire(require.resolve('@deepseek-ai/dsh-agent-preset/package.json'))
  const progressUpdatesModule = requireFromPreset.resolve('@deepseek-ai/dsh-progress-updates')
  const host = await createRemoteApplicationHostFixture(life, 'progress-dedup-owner', {
    llmAdapter: adapter,
    preferences: { progressUpdates: 'off' },
    presetPlugins: [{ id: 'progress-updates', name: progressUpdatesModule }],
    withoutHostRuntime: true,
  })
  const owner = new HostAgentPromptOwner(host.ctx, {
    ctx: host.ctx,
    voters: { snapshotVoters: () => ({ eligible: true, focus: false }) },
    preferences: {
      progressUpdates: () => ({ mode: 'off' }),
      responseStyle: () => ({ style: 'default' }),
      gitAttribution: () => ({ mode: 'product' }),
    },
  })
  owner.installLiveAgents()
  t.onTestFinished(() => { owner.dispose() })

  const ordinary = await host.harness.create(SessionId('progress-owner-ordinary'), { provider: 'smoke', model: 'smoke' } as never, { cwd: host.anchorDir })
  await (host.ctx.get('agentPresets') as { select(agent: unknown, id: string): Promise<unknown> }).select(ordinary, 'progress-dedup-owner')
  adapter.agent = ordinary as never
  const tuiText = await runCapturedTurn(ordinary as never, adapter)
  assert.equal(adapter.sectionSnapshots[0]?.official?.text, '', 'the installed waterfall withdraws the official section on a TUI-eligible Turn')
  assert.doesNotMatch(tuiText, /1–2 sentence update before starting/u)

  // Subagent / side Agents never acquire the TUI prompt policy (and thus no
  // waterfall suppression) while the SAME owner is live: their official
  // section stays intact.
  for (const origin of ['subagent', 'side'] as const) {
    const sub = await host.harness.create(
      SessionId(`progress-owner-${origin}`),
      { provider: 'smoke', model: 'smoke' } as never,
      { cwd: host.anchorDir, origin } as never,
    )
    await (host.ctx.get('agentPresets') as { select(agent: unknown, id: string): Promise<unknown> }).select(sub, 'progress-dedup-owner')
    adapter.agent = sub as never
    adapter.sectionSnapshots.length = 0
    const text = await runCapturedTurn(sub as never, adapter)
    assert.match(text, /Send the user a 1–2 sentence update before starting and at natural checkpoints/u,
      `the ${origin} Agent keeps the official progress-updates instruction`)
    assert.equal(adapter.sectionSnapshots[0]?.official?.text.includes('1–2 sentence update before starting'), true)
    assert.equal(adapter.sectionSnapshots[0]?.tui, undefined, `the ${origin} Agent gets no TUI progress section`)
  }

  adapter.agent = ordinary as never
  owner.dispose()
  adapter.sectionSnapshots.length = 0
  const afterDispose = await runCapturedTurn(ordinary as never, adapter)
  assert.match(afterDispose, /Send the user a 1–2 sentence update before starting and at natural checkpoints/u,
    'owner.dispose() uninstalls the waterfall: the official section is restored')
  assert.equal(adapter.sectionSnapshots[0]?.official?.text.includes('1–2 sentence update before starting'), true)
})
