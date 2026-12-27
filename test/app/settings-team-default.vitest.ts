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

interface TeamDefaultFixtureOptions {
  readonly section?: boolean
  readonly defaultEnabled?: boolean
  readonly inherited?: boolean
  readonly readiness?: 'ready' | 'stale'
  readonly write?: 'apply' | 'conflict' | 'rejected' | 'unconfirmed' | 'ignore'
}

function setupTeamDefault(options: TeamDefaultFixtureOptions = {}) {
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
  let defaultEnabled = options.defaultEnabled ?? false
  const inherited = options.inherited ?? defaultEnabled
  const writes: Array<{ readonly enabled: boolean; readonly revision: number; readonly generation: object }> = []
  const teamDefault = {
    read: () => options.section === false
      ? { kind: 'unavailable' as const, reason: 'not mounted' }
      : options.readiness === 'stale'
        ? { kind: 'unreadable' as const, reason: 'not current' }
        : {
            kind: 'ready' as const,
            generation,
            revision,
            effective: { defaultEnabled },
            inherited: { defaultEnabled: inherited },
            overridden: { defaultEnabled: defaultEnabled !== inherited },
          },
    setDefaultEnabled: async (value: boolean, expectedRevision: number, expectedGeneration: object): Promise<SectionMutationOutcome> => {
      writes.push({ enabled: value, revision: expectedRevision, generation: expectedGeneration })
      if (options.write === 'conflict') return { kind: 'conflict', reason: 'the agent-team section changed' }
      if (options.write === 'rejected') return { kind: 'rejected', reason: 'Host refused the write' }
      if (options.write === 'unconfirmed') return { kind: 'outcome-unconfirmed', reason: 'reply lost' }
      if (options.write !== 'ignore') {
        defaultEnabled = value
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
      models: { available: () => false },
      presets: { available: () => false },
      skills: { list: async () => ({ skills: [], complete: true }) },
    } as never,
    config: settingsDirectPageConfig({
      configReadiness: () => options.readiness ?? 'ready',
      teamDefault,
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
  return { app, vt, writes, invoke, view }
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

test('Default Team mode is hidden when the Host serves no agent-team section', async () => {
  const fixture = setupTeamDefault({ section: false })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    const view = await fixture.view()
    assert.match(view, /Subagent settings/u)
    assert.doesNotMatch(view, /Default Team mode/u)
    assert.equal(fixture.writes.length, 0)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('Default Team mode shows On/Off and writes through CAS plus same-generation readback Saved', async () => {
  const fixture = setupTeamDefault({ defaultEnabled: false, inherited: false })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    await selectSettingsRow(fixture.vt, 'Default Team mode')
    const selected = paintedSelectedRowCell(fixture.vt) ?? ''
    assert.match(selected, /^Default Team mode\b.*\bOff\b/u)
    const rows = await fixture.view()
    assert.match(rows, /Default Team mode/u)
    assert.match(rows, /DSH Host profile · agent-team/u)

    await confirmSettingsChoice(fixture.vt, 'On', () => fixture.writes.length === 1)
    assert.equal(fixture.writes.length, 1)
    assert.deepEqual({ ...fixture.writes[0], generation: typeof fixture.writes[0]?.generation }, { enabled: true, revision: 4, generation: 'object' })
    assert.match(await fixture.view(), /\bSaved\b/u)
    assert.match(await fixture.view(), /On/u)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('Default Team mode reports definite conflicts and refusals as Could not save without changing the row', async () => {
  for (const write of ['conflict', 'rejected'] as const) {
    const fixture = setupTeamDefault({ defaultEnabled: false, write })
    try {
      await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
      await selectSettingsRow(fixture.vt, 'Default Team mode')
      await confirmSettingsChoice(fixture.vt, 'On', async () => /Could not save/u.test(await fixture.view()))
      assert.match(await fixture.view(), /Could not save/u)
      assert.equal(fixture.writes.length, 1)
    } finally {
      if (!fixture.app.isDisposed()) fixture.app.dispose()
    }
  }
})

test('Default Team mode never claims Saved for a lost or disagreeing same-generation readback', async () => {
  const lost = setupTeamDefault({ defaultEnabled: false, write: 'unconfirmed' })
  try {
    await openSettingsRows(lost.vt, () => lost.invoke(), 'Agent')
    await selectSettingsRow(lost.vt, 'Default Team mode')
    await confirmSettingsChoice(lost.vt, 'On', async () => /Could not confirm save/u.test(await lost.view()))
    assert.match(await lost.view(), /Could not confirm save/u)
    assert.doesNotMatch(await lost.view(), /Retry save/u)
    assert.equal(lost.writes.length, 1)
  } finally {
    if (!lost.app.isDisposed()) lost.app.dispose()
  }
  const mismatch = setupTeamDefault({ defaultEnabled: false, write: 'ignore' })
  try {
    await openSettingsRows(mismatch.vt, () => mismatch.invoke(), 'Agent')
    await selectSettingsRow(mismatch.vt, 'Default Team mode')
    await confirmSettingsChoice(mismatch.vt, 'On', async () => /Could not confirm save/u.test(await mismatch.view()))
    assert.match(await mismatch.view(), /Could not confirm save/u)
    assert.doesNotMatch(await mismatch.view(), /Retry save/u)
    assert.equal(mismatch.writes.length, 1)
  } finally {
    if (!mismatch.app.isDisposed()) mismatch.app.dispose()
  }
})

test('Default Team mode row stays visible and truthful on a stale Host snapshot', async () => {
  const fixture = setupTeamDefault({ defaultEnabled: false, readiness: 'stale' })
  try {
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    const view = await fixture.view()
    assert.match(view, /Default Team mode/u)
    assert.match(view, /Current unknown|Config Stale|Last-known|unavailable|not current/iu)
    assert.equal(fixture.writes.length, 0)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})

test('the fullscreen pointer journey selects the Default Team mode row and confirms its candidate', async () => {
  const fixture = setupTeamDefault({ defaultEnabled: false })
  try {
    fixture.app.setFullscreen(true)
    await openSettingsRows(fixture.vt, () => fixture.invoke(), 'Agent')
    await clickText(fixture.vt, 'Default Team mode')
    assert.match(paintedSelectedRowCell(fixture.vt) ?? '', /^Default Team mode\b/u)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    await clickText(fixture.vt, 'On')
    await clickText(fixture.vt, 'Confirm')
    await fixture.vt.waitForRender()
    assert.equal(fixture.writes.length, 1)
    assert.match(await fixture.view(), /\bSaved\b/u)
  } finally {
    if (!fixture.app.isDisposed()) fixture.app.dispose()
  }
})
