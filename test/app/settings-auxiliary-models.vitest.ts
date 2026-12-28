import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import type { TuiSettingsDoc } from '../../src/runtime/config-port.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { registerTuiCommands, type TuiCommandRunner, type TuiSettingsLike } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'
import { unavailableAcpAccess, unavailableMcpServers, unavailableWebAccess } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { openSettingsRows, selectSettingsRow } from '../support/settings-workspace-navigation.ts'
import { SettingsRegistry } from '../../src/extension/internal/settings-registry.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import type {
  AuxiliaryDefaultModelChoice,
  AuxiliaryDefaultPreference,
  AuxiliaryModelMutation,
  AuxiliaryTaskModelChoice,
  AuxiliaryTaskPreferenceValue,
  SectionMutationOutcome,
  SectionRead,
} from '../../src/runtime/config-port.ts'
import type { AuxiliaryAutomaticPreview, AuxiliarySlotDto, ModelDirectoryDto, ModelDirectoryGroupDto } from '../../src/runtime/catalog-port.ts'
import { AuxiliaryModelsSettingsController } from '../../src/app/command/auxiliary-models-settings.ts'
import { AuxiliaryModelsSettingsPage } from '../../src/tui/panels/auxiliary-models-settings-page.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

type WriteMode = 'apply' | 'conflict' | 'rejected' | 'unconfirmed' | 'ignore'

interface AuxiliaryFixtureOptions {
  readonly mounted?: boolean
  readonly readiness?: 'ready' | 'stale'
  readonly defaultPreference?: AuxiliaryDefaultPreference
  readonly taskPreferences?: Readonly<Record<string, AuxiliaryTaskPreferenceValue>>
  readonly slots?: readonly AuxiliarySlotDto[]
  readonly hiddenSlots?: readonly string[]
  readonly defaultRoute?: { readonly provider: string; readonly model: string }
  readonly auxiliaryAutomatic?: AuxiliaryAutomaticPreview
  readonly groups?: readonly ModelDirectoryGroupDto[]
  readonly write?: WriteMode
  readonly refreshFails?: boolean
}

const SESSION_TITLE_SLOT: AuxiliarySlotDto = {
  id: 'session-title',
  settingsNs: 'auxiliary-model-session-title',
  label: 'Session titles',
  defaultModel: 'auxiliary',
  defaultEffort: 'lowest',
  notice: 'sessionLog',
}

const DEFAULT_GROUPS: readonly ModelDirectoryGroupDto[] = [{
  id: 'p',
  name: 'Provider P',
  models: [
    { id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
    { id: 'm2', name: 'Model Two' },
  ],
}]

function setupAuxiliaryModels(options: AuxiliaryFixtureOptions = {}) {
  const ctx = new Context()
  const vt = new VirtualTerminal(120, 40)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: (_label, task, runOptions) => {
      void Promise.resolve().then(() => task()).then(
        result => runOptions.onResult?.(result),
        error => runOptions.onError?.(error),
      )
    },
  })
  app.start()
  startedApps.add(app)
  ctx.provide('settings', { describe: () => [{ ns: 'pi-tui-preferences', user: {} }] } as never)
  const doc: Record<string, unknown> = {
    theme: 'auto', footer: 'full', fullscreen: 'off', busyEnter: 'queue',
    localShellSandbox: 'bypass', homeEndKeys: 'viewport', focusMode: 'off',
    progressUpdates: 'milestones', responseStyle: 'default',
  }
  const settings: TuiSettingsLike = {
    get: () => ({ ...doc }) as unknown as TuiSettingsDoc,
    replace: (next: TuiSettingsDoc) => { Object.assign(doc, next); return undefined as unknown },
  }
  const generation = {}
  let revision = 4
  let readiness: 'ready' | 'stale' = options.readiness ?? 'ready'
  let writeMode: WriteMode = options.write ?? 'apply'
  let refreshFails = options.refreshFails ?? false
  const shared: { model: AuxiliaryDefaultModelChoice; reasoningEffort?: string } = {
    model: options.defaultPreference?.model ?? 'automatic',
    ...(options.defaultPreference?.reasoningEffort === undefined ? {} : { reasoningEffort: options.defaultPreference.reasoningEffort }),
  }
  const slots = [...(options.slots ?? [SESSION_TITLE_SLOT])]
  const hidden = new Set(options.hiddenSlots ?? [])
  const tasks = new Map<string, AuxiliaryTaskPreferenceValue>()
  for (const slot of slots) tasks.set(slot.settingsNs, { ...(options.taskPreferences?.[slot.settingsNs] ?? {}) })
  const writes: Array<{ readonly ns: string; readonly mutation: AuxiliaryModelMutation<unknown> }> = []
  const refreshCalls: number[] = []
  let revTask = new Map<string, number>()
  for (const slot of slots) revTask.set(slot.settingsNs, revision)

  const effectiveDefaultRead = (): SectionRead<AuxiliaryDefaultPreference> => {
    if (options.mounted === false) return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    if (readiness === 'stale') return { kind: 'ready', generation, revision, effective: { ...shared }, inherited: { model: 'automatic' }, overridden: { model: shared.model !== 'automatic', reasoningEffort: shared.reasoningEffort !== undefined } }
    return { kind: 'ready', generation, revision, effective: { ...shared }, inherited: { model: 'automatic' }, overridden: { model: shared.model !== 'automatic', reasoningEffort: shared.reasoningEffort !== undefined } }
  }
  const effectiveTaskRead = (ns: string): SectionRead<AuxiliaryTaskPreferenceValue> => {
    if (options.mounted === false || hidden.has(ns)) return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    if (!tasks.has(ns)) return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    const preference = tasks.get(ns) ?? {}
    return {
      kind: 'ready', generation, revision: revTask.get(ns) ?? revision,
      effective: { ...preference }, inherited: {},
      overridden: { model: preference.model !== undefined, reasoningEffort: preference.reasoningEffort !== undefined },
    }
  }
  const applyMutation = (target: { model?: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice; reasoningEffort?: string }, mutation: AuxiliaryModelMutation<unknown>): void => {
    if (mutation.kind === 'set-model') {
      target.model = mutation.model as AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice
      delete target.reasoningEffort
    } else if (mutation.kind === 'set-effort') {
      target.reasoningEffort = mutation.reasoningEffort
    } else {
      delete target.reasoningEffort
    }
  }
  const settleWrite = (ns: string): SectionMutationOutcome => {
    if (writeMode === 'conflict') return { kind: 'conflict', reason: 'the Host settings section changed since it was read' }
    if (writeMode === 'rejected') return { kind: 'rejected', reason: 'the Host refused the write' }
    if (writeMode === 'unconfirmed') return { kind: 'outcome-unconfirmed', reason: 'the reply was lost' }
    return { kind: 'accepted' }
  }
  const auxiliaryModels = {
    readDefault: (): SectionRead<AuxiliaryDefaultPreference> => effectiveDefaultRead(),
    readTask: (ns: string): SectionRead<AuxiliaryTaskPreferenceValue> => effectiveTaskRead(ns),
    refresh: async (): Promise<void> => {
      refreshCalls.push(1)
      if (refreshFails) throw new Error('settings refresh failed')
    },
    mutateDefault: async (mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice>, _rev: number, _gen: object): Promise<SectionMutationOutcome> => {
      writes.push({ ns: 'auxiliary-model', mutation: mutation as AuxiliaryModelMutation<unknown> })
      if (writeMode === 'apply') {
        applyMutation(shared as { model?: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice; reasoningEffort?: string }, mutation as AuxiliaryModelMutation<unknown>)
        revision += 1
      }
      return settleWrite('auxiliary-model')
    },
    mutateTask: async (ns: string, mutation: AuxiliaryModelMutation<AuxiliaryTaskModelChoice>, _rev: number, _gen: object): Promise<SectionMutationOutcome> => {
      writes.push({ ns, mutation: mutation as AuxiliaryModelMutation<unknown> })
      if (writeMode === 'apply') {
        const target = tasks.get(ns) ?? {}
        applyMutation(target as { model?: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice; reasoningEffort?: string }, mutation as AuxiliaryModelMutation<unknown>)
        tasks.set(ns, target)
        revTask.set(ns, (revTask.get(ns) ?? revision) + 1)
      }
      return settleWrite(ns)
    },
  }

  const directory: ModelDirectoryDto = {
    default: options.defaultRoute ?? { provider: 'p', model: 'm1' },
    routableProviders: ['p'],
    groups: options.groups ?? DEFAULT_GROUPS,
    failures: [],
    auxiliarySlots: slots,
    ...(options.auxiliaryAutomatic === undefined ? { auxiliaryAutomatic: 'primary' } : { auxiliaryAutomatic: options.auxiliaryAutomatic }),
  }

  const runner = {
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    beginClientWrite: () => () => {},
    deliveredFilesSnapshot: () => undefined,
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    ...sessionScopeFacts(() => undefined, () => 0),
    backendKind: 'remote',
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    policy: unconfiguredPolicyObservation(),
    policyGeneration: () => undefined,
    currentSessionId: undefined,
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    tuiSettings: settings,
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      search: async () => ({ items: [], hasMore: false, complete: true }),
      projectionBatch: async () => new Map(),
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    catalog: {
      models: { available: () => true, loadDirectory: async () => directory },
      presets: { available: () => false },
      skills: { list: async () => ({ skills: [], complete: true }) },
    } as never,
    config: settingsDirectPageConfig({
      configReadiness: () => readiness,
      auxiliaryModels,
      teamDefault: { read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }), setDefaultEnabled: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }) },
      permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined },
      footerCustomItems: {
        get: () => ({ items: [], invalidCount: 0, userCommandItemActivationIds: new Set(), userCommandItemFallbackActivationIds: new Set() }),
        rawForPersistence: () => ({ kind: 'available' as const, value: undefined }),
      },
      web: { available: () => false, read: async () => undefined },
      subagentLimits: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) },
      subagentModelSelection: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) },
    }) as never,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: {
      listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }),
      resolveReference: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }),
      canonicalizeMentions: async (_scope: unknown, text: string) => text,
    },
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    interaction: {
      questions: {
        onRequest: () => true, subscribe: () => undefined, snapshot: () => undefined,
        claimTimedWait: async () => undefined, answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
    },
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareTransportMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }),
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: { prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() }
    },
    currentPreset: () => undefined,
    set pendingPreset(_id: string | undefined) {},
    get effectivePresetId() { return undefined },
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    applyFooterSettings: () => {},
    displayPreset: () => 'full',
    setDisplayPreset: () => ({ kind: 'applied' as const, preset: 'full' }),
    setNotificationMode: () => {},
    currentNotificationMode: () => 'unfocused',
    currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {},
    setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {},
    openScheduleWorkspace: () => ({ kind: 'success' as const }),
    createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    requestExit: () => {},
    extensions: { themes: new ThemeRegistry(), settings: new SettingsRegistry() } as never,
    exit: () => {},
  } as unknown as TuiCommandRunner
  registerTuiCommands(runner)
  const definition = runner.clientCommands.get('settings')
  assert.ok(definition?.handler !== undefined, 'settings handler missing')
  const invoke = (): unknown => definition.handler({
    commandId: 'x' as never,
    agent: undefined as never,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  const view = async (): Promise<string> => {
    await vt.waitForRender()
    return stripTerminalSequences(vt.getViewport().join('\n'))
  }
  return {
    app, vt, invoke, view, writes, refreshCalls,
    shared, tasks, slots, config: runner.config, directory,
    setWriteMode: (mode: WriteMode) => { writeMode = mode },
    setFeasibility: (next: 'ready' | 'stale') => { readiness = next },
    setRefreshFails: (next: boolean) => { refreshFails = next },
    bumpRevision: () => { revision += 1 },
    close: () => { if (!app.isDisposed()) app.dispose() },
  }
}

async function openAuxiliaryPage(fixture: ReturnType<typeof setupAuxiliaryModels>): Promise<void> {
  await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
  await selectSettingsRow(fixture.vt, 'Auxiliary models')
  fixture.vt.sendInput('\r')
  await fixture.vt.waitForRender()
}

async function waitForView(fixture: { view(): Promise<string>; vt: VirtualTerminal }, pattern: RegExp): Promise<string> {
  let view = await fixture.view()
  for (let round = 0; round < 40; round += 1) {
    if (pattern.test(view)) return view
    await fixture.vt.waitForRender()
    view = await fixture.view()
  }
  assert.match(view, pattern)
  return view
}

function findTextCell(vt: VirtualTerminal, text: string): { row: number; col: number } | undefined {
  const lines = vt.getViewport().map(line => stripTerminalSequences(line))
  for (const [row, line] of lines.entries()) {
    const index = line.indexOf(text)
    if (index >= 0) return { row, col: visibleWidth(line.slice(0, index)) }
  }
  return undefined
}

async function clickText(vt: VirtualTerminal, text: string): Promise<void> {
  const cell = findTextCell(vt, text)
  assert.ok(cell !== undefined, `expected painted ${JSON.stringify(text)} in:\n${stripTerminalSequences(vt.getViewport().join('\n'))}`)
  vt.sendInput(`\x1b[<0;${cell.col + 1};${cell.row + 1}M`)
  vt.sendInput(`\x1b[<0;${cell.col + 1};${cell.row + 1}m`)
  await vt.waitForRender()
}

function directPage(fixture: ReturnType<typeof setupAuxiliaryModels>) {
  const config = fixture.config as unknown as {
    auxiliaryModels: import('../../src/runtime/config-port.ts').AuxiliaryModelsConfigPort
    configReadiness: () => 'ready' | 'stale' | 'unavailable'
  }
  const controller = new AuxiliaryModelsSettingsController({
    config: config.auxiliaryModels,
    configReadiness: () => config.configReadiness(),
    catalog: { loadDirectory: async () => fixture.directory },
    requestRender: () => {},
    runOwned: (_label, task) => { void task() },
  })
  return new AuxiliaryModelsSettingsPage({ controller, requestRender: () => {}, done: () => {} })
}

test('Auxiliary models is hidden when the Host serves no auxiliary-model section', async () => {
  const fixture = setupAuxiliaryModels({ mounted: false })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    const view = await fixture.view()
    assert.match(view, /Subagent settings/u)
    assert.doesNotMatch(view, /Auxiliary models/u)
  } finally {
    fixture.close()
  }
})

test('Auxiliary models shows the shared default and only the mounted active task slots with their notice', async () => {
  const hiddenSlot: AuxiliarySlotDto = {
    id: 'hidden-slot', settingsNs: 'auxiliary-model-hidden-slot', label: 'Hidden slot',
    defaultModel: 'primary', defaultEffort: 'inherit',
  }
  const fixture = setupAuxiliaryModels({ slots: [SESSION_TITLE_SLOT, hiddenSlot], hiddenSlots: ['auxiliary-model-hidden-slot'] })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    await selectSettingsRow(fixture.vt, 'Auxiliary models')
    const selected = stripTerminalSequences(fixture.vt.getViewport().join('\n'))
    assert.match(selected, /Auxiliary models\b/)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    const view = await fixture.view()
    assert.match(view, /Default auxiliary model/u)
    assert.match(view, /Session titles/u)
    assert.doesNotMatch(view, /hidden-slot/u)
    assert.doesNotMatch(view, /Hidden slot/u)
    assert.match(view, /DSH Host profile · auxiliary-model/u)
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /Title requests can go to another provider/u)
  } finally {
    fixture.close()
  }
})

test('the keyboard flow switches the shared default to an exact route, clearing the old effort and rendering Saved', async () => {
  const fixture = setupAuxiliaryModels({ defaultPreference: { model: 'automatic', reasoningEffort: 'high' } })
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /Model · Default auxiliary model/u)
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.length, 1)
    assert.equal(fixture.writes[0]!.mutation.kind, 'set-model')
    assert.deepEqual(fixture.shared.model, { provider: 'p', model: 'm1' })
    assert.equal(fixture.shared.reasoningEffort, undefined)
    await waitForView(fixture, /\bSaved\b/u)
  } finally {
    fixture.close()
  }
})

test('a task override selects Use primary model, an exact route and an effort while keeping the model', async () => {
  const fixture = setupAuxiliaryModels()
  try {
    await openAuxiliaryPage(fixture)
    // select the session-title task row (second row)
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.tasks.get('auxiliary-model-session-title')?.model, 'primary')
    await waitForView(fixture, /\bSaved\b/u)

    // exact route
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.deepEqual(fixture.tasks.get('auxiliary-model-session-title')?.model, { provider: 'p', model: 'm1' })

    // effort: keeps the chosen exact model
    fixture.vt.sendInput('e')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /Reasoning effort · Session titles/u)
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.tasks.get('auxiliary-model-session-title')?.reasoningEffort, 'high')
    assert.deepEqual(fixture.tasks.get('auxiliary-model-session-title')?.model, { provider: 'p', model: 'm1' })
    await waitForView(fixture, /\bSaved\b/u)

    // Default effort sends clear-effort
    fixture.vt.sendInput('e')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.at(-1)?.mutation.kind, 'clear-effort')
    assert.equal(fixture.tasks.get('auxiliary-model-session-title')?.reasoningEffort, undefined)
  } finally {
    fixture.close()
  }
})

test('a conflict reports Could not save, locks the row until Refresh, then recovers', async () => {
  const fixture = setupAuxiliaryModels({ write: 'conflict' })
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.length, 1)
    await waitForView(fixture, /Could not save/u)
    // locked: Enter no longer opens the picker
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.doesNotMatch(await fixture.view(), /Model · Default auxiliary model/u)
    // Refresh clears the lock and succeeds afterwards
    fixture.setWriteMode('apply')
    fixture.vt.sendInput('r')
    await fixture.vt.waitForRender()
    assert.doesNotMatch(await fixture.view(), /Could not save/u)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /Model · Default auxiliary model/u)
  } finally {
    fixture.close()
  }

  const unconfirmed = setupAuxiliaryModels({ write: 'unconfirmed' })
  try {
    await openAuxiliaryPage(unconfirmed)
    unconfirmed.vt.sendInput('\r')
    await unconfirmed.vt.waitForRender()
    unconfirmed.vt.sendInput('\x1b[B')
    await unconfirmed.vt.waitForRender()
    unconfirmed.vt.sendInput('\x1b[B')
    await unconfirmed.vt.waitForRender()
    unconfirmed.vt.sendInput('\r')
    await unconfirmed.vt.waitForRender()
    await waitForView(unconfirmed, /Could not confirm save/u)
  } finally {
    unconfirmed.close()
  }
})

test('a readback mismatch reports Could not confirm save and stays locked', async () => {
  const fixture = setupAuxiliaryModels({ write: 'ignore' })
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    await waitForView(fixture, /Could not confirm save/u)
  } finally {
    fixture.close()
  }
})

test('an external edit while the picker is open is never silently rebased', async () => {
  const fixture = setupAuxiliaryModels()
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.bumpRevision()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.length, 0, 'zero RPC after the captured revision went stale')
    await waitForView(fixture, /Could not save/u)
    assert.doesNotMatch(await fixture.view(), /Model · Default auxiliary model/u, 'returned to browse')
    assert.match(await fixture.view(), /Default auxiliary model/u)
    fixture.vt.sendInput('r')
    await fixture.vt.waitForRender()
    assert.doesNotMatch(await fixture.view(), /Could not save/u)
  } finally {
    fixture.close()
  }
})

test('a refresh failure keeps the last-known value read-only and preserves the conflict lock', async () => {
  const fixture = setupAuxiliaryModels({ write: 'conflict' })
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    await waitForView(fixture, /Could not save/u)
    fixture.setRefreshFails(true)
    fixture.vt.sendInput('r')
    await fixture.vt.waitForRender()
    const view = await waitForView(fixture, /settings refresh failed/u)
    assert.match(view, /Could not save/u)
    assert.match(view, /Last-known · read-only/u)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.doesNotMatch(await fixture.view(), /Model · Default auxiliary model/u)
  } finally {
    fixture.close()
  }
})

test('a stale Host snapshot stays read-only', async () => {
  const fixture = setupAuxiliaryModels({ readiness: 'stale' })
  try {
    await openAuxiliaryPage(fixture)
    const view = await fixture.view()
    assert.match(view, /Default auxiliary model/u)
    await waitForView(fixture, /Last-known · read-only/u)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.doesNotMatch(await fixture.view(), /Model · Default auxiliary model/u)
  } finally {
    fixture.close()
  }
})

test('the empty-sentinel default route never renders a malformed preview', async () => {
  const fixture = setupAuxiliaryModels({ defaultRoute: { provider: '', model: '' }, auxiliaryAutomatic: 'primary' })
  try {
    await openAuxiliaryPage(fixture)
    const view = await fixture.view()
    assert.doesNotMatch(view, /Preview: \//u)
  } finally {
    fixture.close()
  }
})

test('picker candidate labels and browse facts are sanitized before styling', async () => {
  const evilModelId = 'm1\r\n\x1b[31mINJECTED'
  const evilEffortName = '\x1b[31mEFFORT\x1b[0m\r\ninjected'
  const evilModelName = '\x1b[31mEVIL\x1b[0m\r\ninjected'
  const evilRoute = { provider: 'p', model: evilModelId }
  const options: AuxiliaryFixtureOptions = {
    groups: [{
      id: 'p',
      name: 'Provider P',
      models: [{
        id: evilModelId,
        name: evilModelName,
        reasoning: { efforts: [{ id: 'low', name: evilEffortName }], defaultEffort: 'low' },
      }],
    }],
    defaultPreference: { model: evilRoute, reasoningEffort: evilEffortName },
    auxiliaryAutomatic: evilRoute,
  }
  const assertSanitizedRender = (lines: readonly string[], expected: string): void => {
    assert.ok(
      lines.map(stripTerminalSequences).some(line => line.includes(expected)),
      `expected ${JSON.stringify(expected)} in rendered lines:\n${lines.map(stripTerminalSequences).join('\n')}`,
    )
    for (const line of lines) {
      assert.equal(line.includes('\r'), false, 'a rendered row must not contain a raw carriage return')
      assert.equal(line.includes('\n'), false, 'a rendered row must not contain a raw line feed')
      assert.equal(line.includes('\x1b[31m'), false, 'a rendered row must not contain the injected SGR sequence')
    }
  }

  // Raw page output: browse selected-row facts (exact route, malicious effort
  // name and preview) plus both picker builders keep one sanitized row each.
  const rawFixture = setupAuxiliaryModels(options)
  try {
    const page = directPage(rawFixture)
    await new Promise<void>(resolve => setImmediate(resolve))
    page.setMaxRows(30)
    let raw = page.render(120)
    assertSanitizedRender(raw, 'Model  p/m1 INJECTED')
    assertSanitizedRender(raw, 'Reasoning  EFFORT injected')
    page.handleInput('\x1b[B')
    raw = page.render(120)
    assertSanitizedRender(raw, 'Follows default: p/m1 INJECTED')
    assertSanitizedRender(raw, 'Reasoning  Default (EFFORT injected)')
    page.handleInput('\x1b[A')
    page.render(120)
    page.handleInput('\r')
    raw = page.render(120)
    assertSanitizedRender(raw, 'EVIL injected')
    page.handleInput('\x1b')
    page.render(120)
    page.handleInput('e')
    raw = page.render(120)
    assertSanitizedRender(raw, 'EFFORT injected')
    page.handleInput('\x1b')
    page.render(120)
    page.handleInput('\r')
    page.render(120)
    page.handleInput('\r')
    await new Promise<void>(resolve => setImmediate(resolve))
    raw = page.render(120)
    assertSanitizedRender(raw, 'Preview: m1 INJECTED')
    page.dispose()
  } finally {
    rawFixture.close()
  }

  // The mounted settings page presents the same sanitized text to the terminal.
  const fixture = setupAuxiliaryModels(options)
  try {
    await openAuxiliaryPage(fixture)
    await waitForView(fixture, /Model  p\/m1 INJECTED/u)
    const browseDefault = await fixture.view()
    assert.match(browseDefault, /Model  p\/m1 INJECTED/u)
    assert.match(browseDefault, /Reasoning  EFFORT injected/u)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /EVIL injected/u)
    fixture.vt.sendInput('\x1b')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('e')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /EFFORT injected/u)
    fixture.vt.sendInput('\x1b')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    const task = await fixture.view()
    assert.match(task, /Follows default: p\/m1 INJECTED/u)
    assert.match(task, /Reasoning  Default \(EFFORT injected\)/u)
    fixture.vt.sendInput('\x1b[A')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitForView(fixture, /Preview: m1 INJECTED/u)
    assert.match(await fixture.view(), /Preview: m1 INJECTED/u)
    assert.equal(fixture.vt.writes.join('').includes('\x1b[31m'), false,
      'the mounted terminal stream must never carry the injected SGR sequence')
  } finally {
    fixture.close()
  }
})

test('a saved exact route missing from the catalog is shown unavailable and cannot be confirmed', async () => {
  const fixture = setupAuxiliaryModels({ defaultPreference: { model: { provider: 'p', model: 'gone' } } })
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    const view = await fixture.view()
    assert.match(view, /p\/gone \[unavailable\]/u)
    fixture.vt.sendInput('\x1b[B')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.length, 0, 'a disabled unavailable choice cannot confirm')
    assert.match(await fixture.view(), /Model · Default auxiliary model/u, 'a disabled choice keeps the picker open')
  } finally {
    fixture.close()
  }
})

test('choosing the current effective value with no effort is a no-op (zero RPC)', async () => {
  const fixture = setupAuxiliaryModels()
  try {
    await openAuxiliaryPage(fixture)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.length, 0)
    assert.match(await fixture.view(), /Default auxiliary model/u)
  } finally {
    fixture.close()
  }
})

test('blocksParentNavigation and requestParentLeave refuse pickers and allow clean browse', async () => {
  const fixture = setupAuxiliaryModels()
  try {
    const page = directPage(fixture)
    for (let turn = 0; turn < 10 && page.blocksParentNavigation(); turn += 1) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    assert.equal(page.blocksParentNavigation(), false)
    assert.equal(page.requestParentLeave({} as never, () => {}), 'allow')
    page.setMaxRows(20)
    page.render(120)
    page.handleInput('\r')
    assert.equal(page.blocksParentNavigation(), true)
    assert.equal(page.requestParentLeave({} as never, () => {}), 'refuse')
    page.dispose()
  } finally {
    fixture.close()
  }
})

test('Tab in the model picker keeps the page mounted while Tab in clean browse yields parent focus', async () => {
  const fixture = setupAuxiliaryModels()
  try {
    await openAuxiliaryPage(fixture)
    await waitForView(fixture, /Model \[Enter\]/u)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    await waitForView(fixture, /Model · Default auxiliary model/u)
    fixture.vt.sendInput('\t')
    await fixture.vt.waitForRender()
    const picker = await fixture.view()
    assert.match(picker, /Model · Default auxiliary model/u, 'Tab inside the picker must not leave the page')
    assert.match(picker, /> Model One · Provider P/u, 'Tab moves the picker candidate cursor locally')
    assert.doesNotMatch(picker, /\[Categories \(10\)\]/u)
    fixture.vt.sendInput('\x1b')
    await fixture.vt.waitForRender()
    await waitForView(fixture, /Model \[Enter\]/u)
    fixture.vt.sendInput('\t')
    await fixture.vt.waitForRender()
    const parent = await fixture.view()
    assert.match(parent, /\[Categories \(10\)\]/u, 'clean browse Tab yields focus back to the Categories rail')
    assert.doesNotMatch(parent, /Model \[Enter\]/u, 'the mounted detail tenant closed when the parent navigation was allowed')
  } finally {
    fixture.close()
  }
})

test('rowGrant === 1 is exactly one Back [Esc] bar and the 44-column page renders without corruption', () => {
  const fixture = setupAuxiliaryModels()
  try {
    const page = directPage(fixture)
    page.setMaxRows(1)
    const barOnly = page.render(44).map(stripTerminalSequences)
    assert.equal(barOnly.length, 1)
    assert.match(barOnly[0]!, /Back \[Esc\]/u)
    page.setMaxRows(10)
    const narrow = page.render(44).map(stripTerminalSequences)
    assert.equal(narrow.length, 10)
    for (const line of narrow) assert.ok(visibleWidth(line) <= 44)
    page.dispose()
  } finally {
    fixture.close()
  }
})

test('the fullscreen pointer journey clicks the row, model, candidate and Back [Esc]', async () => {
  const fixture = setupAuxiliaryModels()
  try {
    fixture.app.setFullscreen(true)
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    await clickText(fixture.vt, 'Auxiliary models')
    await fixture.vt.waitForRender()
    const afterRow = await fixture.view()
    assert.match(afterRow, /Open…/u)
    await clickText(fixture.vt, 'Open…')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /Default auxiliary model/u)

    await clickText(fixture.vt, 'Session titles')
    await fixture.vt.waitForRender()
    await clickText(fixture.vt, 'Model [Enter]')
    await fixture.vt.waitForRender()
    await clickText(fixture.vt, 'Model One · Provider P')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /\bSaved\b/u)

    await clickText(fixture.vt, 'Back [Esc]')
    await fixture.vt.waitForRender()
    assert.match(await fixture.view(), /Settings · Agent · Rows/u)
  } finally {
    fixture.close()
  }
})
