import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ActionCardId, ActionCardView } from '@deepseek-ai/dsh-action-cards/types'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import type { TuiSettingsDoc } from '../../src/runtime/config-port.ts'
import type { ActionCardsPort } from '../../src/runtime/action-cards-port.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { registerTuiCommands, type TuiCommandRunner, type TuiSettingsLike } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'
import { unavailableAcpAccess, unavailableMcpServers, unavailableWebAccess } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import {
  confirmSettingsChoice,
  openSettingsRows,
  paintedSelectedRowCell,
  selectSettingsRow,
} from '../support/settings-workspace-navigation.ts'
import { SettingsRegistry } from '../../src/extension/internal/settings-registry.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import type { SectionMutationOutcome } from '../../src/runtime/config-port.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

interface ActionCardsFixtureOptions {
  readonly section?: boolean
  readonly enabled?: boolean
  readonly inherited?: boolean
  readonly readiness?: 'ready' | 'stale'
  readonly write?: 'apply' | 'conflict' | 'rejected' | 'unconfirmed' | 'ignore'
  readonly port?: ActionCardsPort
}

function setupActionCards(options: ActionCardsFixtureOptions = {}) {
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
  }, options.port === undefined ? undefined : { actionCards: options.port })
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
  let revision = 3
  let enabled = options.enabled ?? true
  const inherited = options.inherited ?? enabled
  const writes: Array<{ readonly enabled: boolean; readonly revision: number; readonly generation: object }> = []
  const actionCards = {
    read: () => options.section === false
      ? { kind: 'unavailable' as const, reason: 'not mounted' }
      : options.readiness === 'stale'
        ? { kind: 'unreadable' as const, reason: 'not current' }
        : {
            kind: 'ready' as const,
            generation,
            revision,
            effective: { enabled },
            inherited: { enabled: inherited },
            overridden: { enabled: enabled !== inherited },
          },
    setEnabled: async (value: boolean, expectedRevision: number, expectedGeneration: object): Promise<SectionMutationOutcome> => {
      writes.push({ enabled: value, revision: expectedRevision, generation: expectedGeneration })
      if (options.write === 'conflict') return { kind: 'conflict', reason: 'the action-cards section changed' }
      if (options.write === 'rejected') return { kind: 'rejected', reason: 'Host refused the write' }
      if (options.write === 'unconfirmed') return { kind: 'outcome-unconfirmed', reason: 'reply lost' }
      if (options.write !== 'ignore') {
        enabled = value
        revision += 1
      }
      return { kind: 'accepted' }
    },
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
    get defaultIntentOutcome() { return undefined },
    ...sessionScopeFacts(() => undefined, () => 0),
    backendKind: 'remote',
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    policy: unconfiguredPolicyObservation(),
    policyGeneration: () => undefined,
    currentSessionId: undefined,
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    defaultSelection: () => undefined,
    defaultIntent: undefined,
    setDefaultIntent: () => {},
    defaultIntentRecord: undefined,
    settleIntent: () => {},
    tuiSettings: settings,
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      search: async () => ({ items: [], hasMore: false }),
      projectionBatch: async () => new Map(),
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    catalog: {
      models: { available: () => false },
      presets: { available: () => false },
      skills: { list: async () => ({ skills: [], complete: true }) },
    } as never,
    config: settingsDirectPageConfig({
      configReadiness: () => options.readiness ?? 'ready',
      actionCards,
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
    get pendingPreset() { return undefined },
    set pendingPreset(_id: string | undefined) {},
    get effectivePresetId() { return undefined },
    awaitPendingDefaultWrite: async () => {},
    trackDefaultWrite: () => {},
    setModelSelectionPending: () => {},
    reconcileDefaultIntent: () => {},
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
  const cardCommand = runner.clientCommands.get('card')
  const invokeCard = (rawInput: string): unknown => {
    assert.ok(cardCommand?.handler !== undefined, '/card handler missing')
    return cardCommand.handler({
      commandId: 'card' as never,
      agent: undefined as never,
      rawInput,
      attachments: [],
      signal: new AbortController().signal,
    })
  }
  return { app, vt, writes, invoke, invokeCard, view }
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

async function waitForPainted(vt: VirtualTerminal, predicate: (view: string) => boolean, label: string): Promise<string> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await vt.waitForRender()
    const view = stripTerminalSequences(vt.getViewport().join('\n'))
    if (predicate(view)) return view
  }
  assert.fail(`${label} was not painted:\n${stripTerminalSequences(vt.getViewport().join('\n'))}`)
}

function setupConnectedActionCard(): ReturnType<typeof setupActionCards> {
  const port: ActionCardsPort = {
    describePlugin: async () => ({
      status: 'available',
      title: { en: 'GitHub MCP' },
      description: { en: 'Manage issues and pull requests from chat.' },
      enabled: true,
      connector: true,
    }),
    act: async () => ({ status: 'accepted' }),
  }
  const fixture = setupActionCards({ port })
  fixture.app.setFullscreen(true)
  const folder = new TranscriptFolder()
  const text = [
    '```action-card',
    JSON.stringify({
      action: 'enable_official_plugin',
      title: 'GitHub MCP',
      brief: 'Manage issues and pull requests from chat.',
      details: { name: '@deepseek-ai/dsh-plugin-github' },
    }),
    '```',
  ].join('\n')
  const events = [
    { type: 'turn/start', seq: SessionSeq(10), time: 1_700_000_000_010, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: SessionSeq(11),
      time: 1_700_000_001_011,
      data: {
        turn: 1,
        step: 0,
        message: {
          id: MessageId('assistant-1'),
          role: 'assistant',
          content: [{ type: 'text', text }],
          source: { kind: 'model', provider: 'test', model: 'test' },
        },
        stream: [],
      },
    },
    { type: 'turn/end', seq: SessionSeq(12), time: 1_700_000_002_012, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as unknown as SessionEvent[]
  folder.hydrate(events)
  const cardView: ActionCardView = {
    proposals: {
      'assistant-1': {
        cardId: 'assistant-1' as ActionCardId,
        turn: 1,
        action: 'enable_official_plugin',
        title: 'GitHub MCP',
        brief: 'Manage issues and pull requests from chat.',
        details: { name: '@deepseek-ai/dsh-plugin-github' },
      },
    },
    decisions: {},
  }
  fixture.app.setActionCardView(cardView, 'session-1')
  fixture.app.setTranscript(folder.messages(), folder.turnActivities())
  return fixture
}

test('Conversation ends with the Action cards Host-profile switch and writes On/Off through CAS', async () => {
  const fixture = setupActionCards({ enabled: true, inherited: true })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Conversation')
    await selectSettingsRow(fixture.vt, 'Action cards')
    const selected = paintedSelectedRowCell(fixture.vt) ?? ''
    assert.match(selected, /^Action cards\b.*\bOn\b/u)
    const rows = await fixture.view()
    assert.match(rows, /Git attribution/u)
    assert.match(rows, /Action cards/u)
    assert.match(rows, /DSH Host profile · action-cards/u)

    await confirmSettingsChoice(fixture.vt, 'Off', () => fixture.writes.length === 1)
    assert.equal(fixture.writes.length, 1)
    assert.deepEqual({ ...fixture.writes[0], generation: typeof fixture.writes[0]?.generation }, { enabled: false, revision: 3, generation: 'object' })
    assert.match(await fixture.view(), /\bSaved\b/u)
    assert.match(await fixture.view(), /Off/u)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('Action cards reports definite conflicts as Could not save without changing the row', async () => {
  const fixture = setupActionCards({ enabled: true, write: 'conflict' })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Conversation')
    await selectSettingsRow(fixture.vt, 'Action cards')
    await confirmSettingsChoice(fixture.vt, 'Off', async () => /Could not save/u.test(await fixture.view()))
    assert.match(await fixture.view(), /Could not save/u)
    assert.equal(fixture.writes.length, 1)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('Action cards never claims Saved for a lost or disagreeing same-generation readback', async () => {
  const lost = setupActionCards({ enabled: true, write: 'unconfirmed' })
  try {
    await openSettingsRows(lost.vt, () => lost.invoke(), 'Conversation')
    await selectSettingsRow(lost.vt, 'Action cards')
    await confirmSettingsChoice(lost.vt, 'Off', async () => /Could not confirm save/u.test(await lost.view()))
    assert.match(await lost.view(), /Could not confirm save/u)
    assert.doesNotMatch(await lost.view(), /Retry save/u)
    assert.equal(lost.writes.length, 1)
  } finally {
    if (!lost.app.isDisposed()) lost.app.dispose()
  }
  const mismatch = setupActionCards({ enabled: true, write: 'ignore' })
  try {
    await openSettingsRows(mismatch.vt, () => mismatch.invoke(), 'Conversation')
    await selectSettingsRow(mismatch.vt, 'Action cards')
    await confirmSettingsChoice(mismatch.vt, 'Off', async () => /Could not confirm save/u.test(await mismatch.view()))
    assert.match(await mismatch.view(), /Could not confirm save/u)
    assert.doesNotMatch(await mismatch.view(), /Retry save/u)
    assert.equal(mismatch.writes.length, 1)
  } finally {
    if (!mismatch.app.isDisposed()) mismatch.app.dispose()
  }
})

test('Action cards row is hidden when the Host serves no action-cards section', async () => {
  const fixture = setupActionCards({ section: false })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Conversation')
    const view = await fixture.view()
    assert.match(view, /Git attribution/u)
    assert.doesNotMatch(view, /Action cards/u)
    assert.equal(fixture.writes.length, 0)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('Action cards row stays visible and truthful on a stale Host snapshot', async () => {
  const fixture = setupActionCards({ enabled: true, readiness: 'stale' })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Conversation')
    const view = await fixture.view()
    assert.match(view, /Action cards/u)
    assert.match(view, /Current unknown|Config Stale|Last-known|unavailable|not current/iu)
    assert.equal(fixture.writes.length, 0)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('Connect opens the real Settings Plugins workspace through the registered action-card opener', async () => {
  const fixture = setupConnectedActionCard()
  try {
    await waitForPainted(fixture.vt, view => view.includes('Connect'), 'Connect action')
    await clickText(fixture.vt, 'Connect')
    const opened = await waitForPainted(
      fixture.vt,
      view => view.includes('Settings') && view.includes('Plugins'),
      'Settings Plugins workspace',
    )
    assert.match(opened, /Settings/u)
    assert.match(opened, /Plugins/u)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('/card details shortcut opens the real Settings Plugins workspace through the same opener', async () => {
  const fixture = setupConnectedActionCard()
  try {
    await waitForPainted(fixture.vt, view => view.includes('Connect'), 'Connect action')
    const openedDetails = await fixture.invokeCard('details') as { kind?: string }
    assert.equal(openedDetails.kind, 'success')
    await waitForPainted(fixture.vt, view => view.includes('Open Settings → Plugins'), 'Details shortcut')
    await clickText(fixture.vt, 'Open Settings → Plugins')
    const opened = await waitForPainted(
      fixture.vt,
      view => view.includes('Settings') && view.includes('Plugins'),
      'Settings Plugins workspace',
    )
    assert.match(opened, /Settings/u)
    assert.match(opened, /Plugins/u)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})
