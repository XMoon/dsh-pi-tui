/**
 * Git attribution /settings integration tests (the prompt-migration plan
 * §11/§15/§17): the settings row renders the persisted mode, cycling it
 * updates the LIVE holder synchronously (the next prompt assembly follows),
 * persists `gitAttribution` through the whole-document transaction while
 * preserving unrelated fields, and a failed write keeps the runtime change
 * with a notification.
 * @module @xmoon76/dsh-pi-tui/git-attribution-settings.test
 */

import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { TuiSettingsDoc } from '../../src/runtime/config-port.ts'
import { registerTuiCommands, type TuiCommandRunner, type TuiSettingsLike } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import {
  GIT_ATTRIBUTION_SECTION_NAME,
  parseGitAttributionMode,
} from '../../src/domain/communication/git-attribution.ts'
import { installGitAttributionSection, liveDisplayTurnPolicy, type SystemPromptLike } from '../../src/app/agent/prompt-sections.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import { confirmSettingsChoice, openSettingsRows, paintedSelectedRowCell, selectSettingsRow } from '../support/settings-workspace-navigation.ts'
import { SettingsRegistry } from '../../src/extension/internal/settings-registry.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test (the process slot is released by the FINAL
 * dispose, never by stop()). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A fake TuiSettingsLike recording every replace. */
function fakeSettings(doc: Record<string, unknown>) {
  const writes: Array<Record<string, unknown>> = []
  return {
    writes,
    value: {
      get: () => ({ ...doc }) as unknown as TuiSettingsLike['get'] extends () => infer R ? R : never,
      replace: (next: TuiSettingsDoc) => {
        writes.push({ ...next })
        Object.assign(doc, next)
        return undefined as unknown
      },
    },
  }
}

function setupSettings(options: { gitAttribution?: string; failWrite?: boolean } = {}) {
  const ctx = new Context()
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    // The REAL owned-task entry a Settings write runs through.
    runOwned: (_label, task, runOptions) => {
      void Promise.resolve()
        .then(() => task())
        .then(
          result => runOptions.onResult?.(result),
          error => runOptions.onError?.(error),
        )
    },
  })
  app.start()
  startedApps.add(app)
  const defs: { name: string; handler?: unknown }[] = []
  ctx.provide('commands', {
    register: (def: { name: string; handler?: unknown }): (() => void) => {
      defs.push(def)
      return () => {}
    },
    list: () => [],
    find: () => undefined,
    execute: async () => undefined,
  } as never)
  ctx.provide('settings', { describe: () => [{ ns: 'pi-tui-preferences', user: {} }] } as never)
  const settings = fakeSettings({
    theme: 'auto',
    footer: 'full',
    fullscreen: 'on',
    busyEnter: 'queue',
    localShellSandbox: 'bypass',
    homeEndKeys: 'viewport',
    focusMode: 'off',
    progressUpdates: 'milestones',
    responseStyle: 'default',
    keybindings: { 'app.transcript.toggle': ['ctrl+o'] },
    customExtension: { enabled: true },
    ...(options.gitAttribution === undefined ? {} : { gitAttribution: options.gitAttribution }),
  })
  if (options.failWrite) settings.value.replace = () => { throw new Error('settings unavailable') }
  const sections = new Map<string, Parameters<SystemPromptLike['section']>[0]>()
  const systemPrompt: SystemPromptLike = {
    section: section => { sections.set(section.name, section); return () => { sections.delete(section.name) } },
  }
  installGitAttributionSection(systemPrompt, liveDisplayTurnPolicy({ preset: 'full' }), () => ({
    mode: parseGitAttributionMode(settings.value.get().gitAttribution),
  }))
  const attributionPrompt = (): string => {
    const text = sections.get(GIT_ATTRIBUTION_SECTION_NAME)!.text
    return typeof text === 'function' ? text({}) : text
  }
  const runner: TuiCommandRunner = {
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
    currentSessionId: undefined,
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    defaultSelection: () => undefined,
    defaultIntent: undefined,
    setDefaultIntent: () => {},
    defaultIntentRecord: undefined,
    settleIntent: () => {},
    tuiSettings: settings.value,
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      search: async () => ({ items: [], hasMore: false }),
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined, sessionStatus: () => undefined,
    },
    catalog: { models: { available: () => false }, presets: { available: () => false }, skills: { list: async () => ({ skills: [], complete: true }) } } as never,
    config: settingsDirectPageConfig({ configReadiness: () => 'ready' as const, permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined }, footerCustomItems: { get: () => ({ items: [], invalidCount: 0, userCommandItemActivationIds: new Set(), userCommandItemFallbackActivationIds: new Set() }), rawForPersistence: () => ({ kind: 'available' as const, value: undefined }) }, web: { available: () => false, read: async () => undefined }, subagentLimits: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) }, subagentModelSelection: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) } }) as never,
    commandRegistry: undefined,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: { listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), resolveReference: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), canonicalizeMentions: async (_scope: unknown, text: string) => text },
    hostShellCompletion: { pathAuthority: 'client', pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    interaction: {
      questions: {
        onRequest: () => true,
        subscribe: () => undefined,
        snapshot: () => undefined,
        claimTimedWait: async () => undefined,
        answerContinued: async () => 'not-continued' as const,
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
    transitionTo: async <T>(steps: { target?: { id: string; header?: { cwd?: string } }; prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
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
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {}, setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {}, openScheduleWorkspace: () => ({ kind: 'success' } as const), createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    requestExit: () => {},
    // The minimal REAL extension registries: these cases exercise the static
    // Git attribution row, not extension contributions.
    extensions: { themes: new ThemeRegistry(), settings: new SettingsRegistry() } as never,
    exit: () => {},
  }
  registerTuiCommandsWithDirectSeams(runner)
  const def = runner.clientCommands.get('settings')
  assert.ok(def?.handler !== undefined, 'settings handler missing')
  const invoke = (): unknown => def!.handler({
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
  return { app, vt, settings, invoke, view, attributionPrompt }
}

test('the Conversation Git attribution row reports an invalid persisted value honestly', async () => {
  const t = setupSettings({ gitAttribution: 'garbage' })
  try {
    await openSettingsRows(t.vt, () => t.invoke(), 'Conversation')
    await selectSettingsRow(t.vt, 'Git attribution')
    const rows = await t.view()
    const row = paintedSelectedRowCell(t.vt) ?? ''
    assert.ok(row.includes('invalid stored value'), `an invalid persisted value is reported honestly:\n${rows}`)
    t.vt.sendInput('\t') // the ROOT Tab enters the Detail (no choice)
    const detail = await t.view()
    assert.match(detail, /Value\s+invalid stored value: garbage/u, `the primary fact is the persisted value:\n${detail}`)
    assert.match(detail, /Source\s+garbage/u, `the persisted raw value is its own fact:\n${detail}`)
  } finally {
    if (!t.app.isDisposed()) t.app.dispose()
  }
})

test('explicit Confirms walk every Git attribution candidate through state, prompt and document', async () => {
  const t = setupSettings({ gitAttribution: 'off' })
  try {
    await openSettingsRows(t.vt, () => t.invoke(), 'Conversation')
    await selectSettingsRow(t.vt, 'Git attribution')
    for (const candidate of ['product', 'product-model'] as const) {
      await confirmSettingsChoice(t.vt, candidate, () => t.settings.writes.some(write => write.gitAttribution === candidate))
      assert.match(t.attributionPrompt(), /Co-Authored-By: @xmoon76\/dsh-pi-tui/u,
        `the registered prompt section reads the persisted state (${candidate})`)
      assert.equal(t.settings.writes.at(-1)?.gitAttribution, candidate, 'the document stores the raw candidate')
      if (candidate === 'product-model') {
        assert.match(t.attributionPrompt(), /Assisted-By: \{\{provider\}\}\/\{\{model\}\}/u)
        assert.equal(t.settings.writes.at(-1)?.theme, 'auto', 'the whole-document replace preserves other fields')
        assert.deepEqual(t.settings.writes.at(-1)?.customExtension, { enabled: true }, 'unknown fields ride verbatim')
      }
      await t.view()
      t.vt.sendInput('\u001b') // settled Detail -> the SAME lease's Rows
      await t.view()
    }
  } finally {
    if (!t.app.isDisposed()) t.app.dispose()
  }
})

test('a failed persistence write never claims Verified', async () => {
  const t = setupSettings({ gitAttribution: 'off', failWrite: true })
  try {
    await openSettingsRows(t.vt, () => t.invoke(), 'Conversation')
    await selectSettingsRow(t.vt, 'Git attribution')
    await confirmSettingsChoice(t.vt, 'product', async () => /Not saved|Outcome unknown/u.test(await t.view()))
    assert.equal(t.settings.writes.length, 0, 'the refused write recorded no persisted commit')
    const detail = await t.view()
    assert.match(detail, /Not saved|Outcome unknown/u, `the refusal is reported:\n${detail}`)
    assert.doesNotMatch(detail, /Status\s+Verified/u, 'a refused write is never Verified')
  } finally {
    if (!t.app.isDisposed()) t.app.dispose()
  }
})
