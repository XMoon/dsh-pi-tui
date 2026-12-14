/**
 * Footer command and same-lease Settings routes, including the persist-first
 * execution boundary. External settings storage is controlled; the command,
 * page, real Settings owner and mounted footer runtime are not mirrored.
 */
import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { Context } from '@deepseek-ai/cordis'
import { TuiApp } from '../../src/tui-app.ts'
import { type TuiCommandRunner, type TuiSettingsLike } from '../../src/commands.ts'
import { COMPACT_FOOTER_LAYOUT } from '../../src/domain/footer/presets.ts'
import type { FooterLayoutV1 } from '../../src/tui/footer/presentation-types.ts'
import { FooterCommandRunner } from '../../src/tui/footer/command-runner.ts'
import { createSettingsRuntime } from '../../src/app/surface/settings-runtime.ts'
import { serializeTuiSettingsMutation } from '../../src/runtime/config-port.ts'
import { parseFooterCustomItems } from '../../src/domain/footer/custom-items.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { emptyStatusSnapshot } from '../../src/domain/status/types.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { waitForFrame } from '../support/frame-wait.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'


const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
  vi.restoreAllMocks()
})

/** Capture the ONE Footer-page `onSave` the `/footer` deeplink builds through
 *  `TuiApp.openSettingsWorkspace` → `createFooterConfiguratorPage` →
 *  `createFooterConfiguratorPanel`, without mounting a second screen. */
function captureFooterSaves(app: TuiApp): {
  readonly saves: Array<Parameters<TuiApp['createFooterConfiguratorPanel']>[0]['onSave']>
  /** The LAST `/footer` deeplink's full workspace intents (same-lease page,
   *  serialized row writer and keybinding page factory). */
  readonly workspace: () => Parameters<TuiApp['openSettingsWorkspace']>[1] | undefined
} {
  const saves: Array<Parameters<TuiApp['createFooterConfiguratorPanel']>[0]['onSave']> = []
  let lastOptions: Parameters<TuiApp['openSettingsWorkspace']>[1] | undefined
  app.createFooterConfiguratorPanel = ((options: Parameters<TuiApp['createFooterConfiguratorPanel']>[0]) => {
    saves.push(options.onSave)
    return {
      title: 'Footer layout',
      focused: false,
      handleInput: () => {},
      setMaxRows: () => {},
      dispose: () => {},
      isDisposed: () => false,
      render: () => [''],
    } as unknown as ReturnType<TuiApp['createFooterConfiguratorPanel']>
  }) as TuiApp['createFooterConfiguratorPanel']
  app.openSettingsWorkspace = ((_source: Parameters<TuiApp['openSettingsWorkspace']>[0], options: Parameters<TuiApp['openSettingsWorkspace']>[1]) => {
    lastOptions = options
    // ONLY the footer deeplink mounts the page; `/settings` merely exposes the
    // workspace intents (row writer + keyboard page).
    if (options.initialSpecialist === 'footer-configurator') {
      options.createFooterConfiguratorPage?.(() => {}, () => {})
    }
    return {
      close: () => {},
      refreshRow: () => {},
      invalidateChoice: () => {},
      whenInitialSpecialistSettled: async () => ({ ok: true as const }),
    }
  }) as TuiApp['openSettingsWorkspace']
  return {
    saves,
    workspace: () => lastOptions,
  }
}

/** A ready-backend view over one real ConfigPort (the port's other semantics are
 *  unchanged): the Footer-mode row only offers candidates on a current backend. */
function readyConfig(port: TuiCommandRunner['config']): TuiCommandRunner['config'] {
  return new Proxy(port, {
    get: (target, property) => property === 'configReadiness'
      ? () => 'ready' as const
      : Reflect.get(target, property, target),
  })
}

/** A fake commands service capturing registrations. */
function fakeCommands(): { defs: Array<{ name: string; handler?: unknown }>; service: unknown } {
  const defs: Array<{ name: string; handler?: unknown }> = []
  return {
    defs,
    service: {
      register: (def: { name: string; handler?: unknown }): (() => void) => {
        defs.push(def)
        return () => {}
      },
      list: () => [],
      find: () => undefined,
      execute: async () => undefined,
    },
  }
}

type Doc = ReturnType<TuiSettingsLike['get']>
type PendingWrite = { next: Doc; resolve: () => void; reject: (error: Error) => void }

function mount(initial: Partial<Doc> = {}) {
  const ctx = new Context()
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, {
    onSubmit: () => {}, onExit: () => {},
    runOwned: ((_label: string, task: () => unknown, options: {
      onResult?: (value: unknown) => void
      onError?: (error: unknown) => void
    }) => {
      Promise.resolve().then(task).then(value => options.onResult?.(value), error => options.onError?.(error))
    }) as never,
  })
  app.start()
  startedApps.add(app)
  const commands = fakeCommands()
  ctx.provide('commands', commands.service as never)
  let doc: Doc = {
    theme: 'auto', iconStyle: 'emoji', footer: 'default', fullscreen: 'on',
    busyEnter: 'queue', localShellSandbox: 'bypass', homeEndKeys: 'viewport', wheelScrollLines: '1',
    notificationMode: 'unfocused', terminalProgress: 'on', notificationMethod: 'auto',
    ...initial,
  }
  let userRaw: unknown = doc.footerCustomItems
  let deferWrites = false
  let writeFailure: Error | undefined
  const writes: Doc[] = []
  const pending: PendingWrite[] = []
  const commit = (next: Doc) => { doc = { ...next }; userRaw = next.footerCustomItems }
  const settings: TuiSettingsLike = {
    get: () => ({ ...doc }),
    replace: next => {
      writes.push(next)
      if (writeFailure !== undefined) throw writeFailure
      if (!deferWrites) { commit(next); return }
      return new Promise<void>((resolve, reject) => pending.push({ next, resolve: () => { commit(next); resolve() }, reject }))
    },
  }
  ctx.provide('settings', { describe: () => [{ ns: 'pi-tui-preferences', value: doc, user: { ...doc, footerCustomItems: userRaw } }] } as never)
  const config = readyConfig(settingsDirectPageConfig({
    configReadiness: () => 'ready' as const,
    permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined },
    footerCustomItems: {
      get: () => ({
        ...parseFooterCustomItems(userRaw),
        userCommandItemActivationIds: new Set<string>(),
        userCommandItemFallbackActivationIds: new Set<string>(),
      }),
      rawForPersistence: () => ({ kind: 'available' as const, value: structuredClone(userRaw) }),
    },
    footerCommandTrust: {
      command: undefined,
      userFooterMode: doc.footer,
      userCommandItemActivationIds: new Set<string>(),
      userCommandItemFallbackActivationIds: new Set<string>(),
    },
    web: { available: () => false, read: async () => undefined },
    subagentLimits: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) },
    subagentModelSelection: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) },
  }) as never)
  const controller = new AbortController()
  const noop = () => {}
  const runtime = createSettingsRuntime({
    surface: { app, status: { snapshot: emptyStatusSnapshot, subscribe: () => noop } },
    signal: controller.signal, tuiSettings: settings, settingsForms: undefined,
    isCleanedUp: () => app.isDisposed(), backend: { config },
    diag: { debug: noop, info: noop, warn: noop, error: noop, dispose: noop } as never,
    status: { refresh: noop }, extensions: () => undefined,
  })
  runtime.applyFooterSettings(doc)
  const notify = vi.spyOn(app, 'notify')
  const runner: TuiCommandRunner = {
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    beginClientWrite: () => () => {},
    deliveredFilesSnapshot: () => undefined,
    ctx,
    app,
    diag: { warn: () => {}, error: () => {}, info: () => {} } as never,
    get defaultIntentOutcome() { return undefined },
    ...sessionScopeFacts(() => undefined, () => 0),
    backendKind: 'remote',
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    policy: unconfiguredPolicyObservation(),
    hostShellCompletion: { pathAuthority: 'client', pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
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
    sessionReader: { list: async () => [], search: async () => ({ items: [], hasMore: false }), projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined },
    sessionWriter: { prompt: async () => ({ kind: 'committed' as const, value: undefined }), updateQueue: async () => ({ kind: 'committed' as const, value: undefined }), cancel: async () => ({ kind: 'committed' as const, value: undefined }), rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }), refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }) },

    interaction: { questions: { subscribe: () => undefined,  onRequest: () => true, snapshot: () => undefined, claimTimedWait: async () => undefined, answerContinued: async () => 'not-continued' as const }, onApprovalRequest: () => {} },
    catalog: { models: { available: () => false }, presets: { available: () => false }, skills: { list: async () => ({ skills: [], complete: true }) } } as never,
    config,
    hostFile: { listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), resolveReference: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), canonicalizeMentions: async (_scope: unknown, text: string) => text },
    commandRegistry: undefined,
    clientCommands: createClientCommandRegistry(parseCommand),
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: {} as never,
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareTransportMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }),
    signal: controller.signal,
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
    displayPreset: () => 'full' as const, setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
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
    extensions: undefined,
    exit: () => {},
    applyFooterSettings: runtime.applyFooterSettings,
  }
  registerTuiCommandsWithDirectSeams(runner)
  const invoke = async (name: string) => {
    const handler = runner.clientCommands.get(name)?.handler
    assert.ok(handler !== undefined, `missing command ${name}`)
    const result = await (handler as (invocation: { rawInput: string }) => Promise<unknown>)({ rawInput: '' })
    assert.deepEqual(result, { kind: 'success' })
  }
  const frame = () => vt.getViewport().join('\n')
  const waitFrame = (predicate: (text: string) => boolean, reason: string) => waitForFrame(frame, predicate, () => vt.waitForRender(), reason)
  const input = async (key: string) => { vt.sendInput(key); await vt.waitForRender() }
  const openFooter = async (name = 'footer') => {
    await invoke(name)
    await waitFrame(text => text.includes('Select row to edit'), 'footer page is mounted')
  }
  const leaveWorkspace = async () => { await input('\x1b'); await input('\x1b') }
  return {
    app, vt, settings, writes, pending, notify, invoke, openFooter, input, frame, waitFrame, leaveWorkspace,
    doc: () => doc,
    userRaw: () => userRaw,
    deferWrites: () => { deferWrites = true },
    failWrites: (error: Error | undefined) => { writeFailure = error },
    setUserRaw: (raw: unknown) => { userRaw = raw },
    setMerged: (next: Partial<Doc>) => { doc = { ...doc, ...next } },
  }
}
test('footer, focus, and fullscreen writes share one FIFO at the live commit point', async () => {
  let doc: ReturnType<TuiSettingsLike['get']> = {
    theme: 'auto',
    iconStyle: 'emoji',
    footer: 'custom',
    footerLayout: { source: 'old' },
    footerCustomItems: [],
    fullscreen: 'on',
    busyEnter: 'queue',
    localShellSandbox: 'bypass',
    homeEndKeys: 'viewport',
    wheelScrollLines: '1',
    notificationMode: 'unfocused', terminalProgress: 'on', notificationMethod: 'auto',
  }
  const pending: Array<{ next: ReturnType<TuiSettingsLike['get']>; resolve: () => void }> = []
  const settings: TuiSettingsLike = {
    get: () => ({ ...doc }),
    replace: (next) => new Promise<void>(resolve => pending.push({ next, resolve })),
  }
  const footerWrite = serializeTuiSettingsMutation(settings, () => settings.replace({ ...settings.get(), footerLayout: { source: 'footer' } }))
  const displayWrite = serializeTuiSettingsMutation(settings, () => settings.replace({ ...settings.get(), displayPreset: 'focus' }))
  const fullscreenWrite = serializeTuiSettingsMutation(settings, () => settings.replace({ ...settings.get(), fullscreen: 'off' }))
  await vi.waitFor(() => assert.equal(pending.length, 1))
  assert.equal(pending.length, 1, 'the focus and fullscreen writes must wait behind footer')
  assert.deepEqual(pending[0]!.next.footerLayout, { source: 'footer' })
  doc = { ...pending[0]!.next }
  pending[0]!.resolve()
  await vi.waitFor(() => assert.equal(pending.length, 2))
  assert.equal(pending.length, 2, 'the display write must start only after footer settles')
  assert.deepEqual(pending[1]!.next.footerLayout, { source: 'footer' })
  assert.equal(pending[1]!.next.displayPreset, 'focus')
  doc = { ...pending[1]!.next }
  pending[1]!.resolve()
  await vi.waitFor(() => assert.equal(pending.length, 3))
  assert.equal(pending.length, 3, 'fullscreen must start only after the display write settles')
  assert.deepEqual(pending[2]!.next.footerLayout, { source: 'footer' })
  assert.equal(pending[2]!.next.displayPreset, 'focus')
  assert.equal(pending[2]!.next.fullscreen, 'off')
  doc = { ...pending[2]!.next }
  pending[2]!.resolve()
  await Promise.all([footerWrite, displayWrite, fullscreenWrite])
})

test('a failed whole-document settings write does not block later queued writes', async () => {
  const doc: ReturnType<TuiSettingsLike['get']> = {
    theme: 'auto',
    iconStyle: 'emoji',
    footer: 'default',
    fullscreen: 'on',
    busyEnter: 'queue',
    localShellSandbox: 'bypass',
    homeEndKeys: 'viewport',
    wheelScrollLines: '1',
    notificationMode: 'unfocused', terminalProgress: 'on', notificationMethod: 'auto',
  }
  let calls = 0
  let rejectFirst: (error: Error) => void = () => {}
  let resolveSecond: () => void = () => {}
  const settings: TuiSettingsLike = {
    get: () => ({ ...doc }),
    replace: () => {
      calls += 1
      if (calls === 1) return new Promise<void>((_resolve, reject) => { rejectFirst = reject })
      return new Promise<void>(resolve => { resolveSecond = resolve })
    },
  }
  const first = serializeTuiSettingsMutation(settings, () => settings.replace({ ...settings.get(), footer: 'custom' }))
  const second = serializeTuiSettingsMutation(settings, () => settings.replace({ ...settings.get(), displayPreset: 'focus' }))
  await vi.waitFor(() => assert.equal(calls, 1))
  const firstOutcome = assert.rejects(first, /settings failure/)
  rejectFirst(new Error('settings failure'))
  await firstOutcome
  await vi.waitFor(() => assert.equal(calls, 2, 'the queue must advance after a rejection'))
  resolveSecond()
  await second
})


test('sessionless footer save preserves unknown USER definitions and the alias returns without a write', async () => {
  const known = { schemaVersion: 1 as const, id: 'user:environment', kind: 'text' as const, text: 'PROD', tone: 'warning' as const }
  const future = { schemaVersion: 1, id: 'user:future', kind: 'future-kind', command: 'echo future' }
  const futureField = { schemaVersion: 1, id: 'user:future-command', kind: 'command', command: 'echo future', futureField: { version: 2 } }
  const raw = [known, future, futureField]
  const h = mount({ footerCustomItems: raw })
  await h.openFooter()
  await h.input('\r')
  await h.input(' ')
  await h.input('\x1b')
  await h.input('s')
  await vi.waitFor(() => {
    assert.equal(h.app.getFooterMode(), 'custom')
    assert.equal(h.doc().footer, 'custom')
  })
  await h.waitFrame(text => !text.includes('Select row to edit'), 'the saved page returns to Settings')
  assert.equal(h.writes.length, 1)
  assert.equal(h.doc().footerFallbackMode, 'custom')
  const saved = h.doc().footerLayout as FooterLayoutV1
  assert.ok(!saved.rows[0]!.left.some(ref => ref.id === 'view-scope'))
  assert.deepEqual(h.doc().footerCustomItems, raw)
  assert.deepEqual(h.app.getFooterCustomItems(), [known])
  await h.leaveWorkspace()
  await h.openFooter('statusline')
  await h.input('\x1b')
  await h.waitFrame(text => !text.includes('Select row to edit'), 'clean alias page closes')
  assert.equal(h.writes.length, 1)
})

test('a compact draft is seeded from the current layout and a clean exit never changes the mode', async () => {
  const h = mount({ footer: 'compact' })
  await h.openFooter()
  assert.ok(h.frame().includes('Row 1'))
  assert.ok(!h.frame().includes('Row 2'))
  await h.input('s')
  await h.waitFrame(text => !text.includes('Select row to edit'), 'clean save returns to Settings')
  assert.equal(h.writes.length, 0)
  assert.equal(h.app.getFooterMode(), 'compact')
  await h.leaveWorkspace()
  await h.openFooter()
  await h.input('\r')
  await h.input('a')
  await h.input('\r')
  await h.input('\x1b')
  await h.input('s')
  await vi.waitFor(() => assert.equal(h.app.getFooterMode(), 'custom'))
  const saved = h.doc().footerLayout as FooterLayoutV1
  assert.equal(saved.rows.length, COMPACT_FOOTER_LAYOUT.rows.length)
  assert.equal(h.writes.length, 1)
})

test('the persisted custom layout, not the default layout, seeds the footer page', async () => {
  const persisted = { schemaVersion: 1, rows: [{ left: [{ id: 'model' }], right: [] }] }
  const h = mount({ footer: 'custom', footerLayout: persisted })
  await h.openFooter()
  assert.match(h.frame(), /Row 1\s+1 item/u)
  assert.doesNotMatch(h.frame(), /Row 2/u)
  await h.input('\x1b')
  await h.waitFrame(text => !text.includes('Select row to edit'), 'clean page closes')
  assert.equal(h.writes.length, 0)
})

test('overlapping footer saves and a mode change serialize at the live USER read; keyboard save keeps raw USER definitions', async () => {
  const known = { schemaVersion: 1 as const, id: 'user:environment', kind: 'text' as const, text: 'OLD', tone: 'warning' as const }
  const futureOne = { schemaVersion: 1, id: 'user:future-one', kind: 'future-kind', command: 'one' }
  const futureTwo = { schemaVersion: 1, id: 'user:future-two', kind: 'future-kind', command: 'two' }
  const h = mount({ footerCustomItems: [known, futureOne] })
  h.deferWrites()
  const captured = captureFooterSaves(h.app)
  await h.invoke('footer')
  await h.invoke('footer')
  await h.invoke('settings')
  assert.equal(captured.saves.length, 2)
  const workspace = captured.workspace()
  assert.ok(workspace?.onCommit)
  const one: FooterLayoutV1 = { schemaVersion: 1, rows: [{ left: [{ id: 'model' }], right: [] }] }
  const two: FooterLayoutV1 = { schemaVersion: 1, rows: [{ left: [{ id: 'view-scope' }], right: [] }] }
  const first = captured.saves[0]!(one, [{ ...known, text: 'ONE' }])
  const mode = workspace.onCommit({ field: 'footer-mode', value: 'compact' })
  const second = captured.saves[1]!(two, [{ ...known, text: 'TWO' }])
  await vi.waitFor(() => assert.equal(h.pending.length, 1))
  assert.deepEqual(h.pending[0]!.next.footerCustomItems, [{ ...known, text: 'ONE' }, futureOne])
  h.pending[0]!.resolve()
  h.setUserRaw([...(h.pending[0]!.next.footerCustomItems as unknown[]), futureTwo])
  await vi.waitFor(() => assert.equal(h.pending.length, 2))
  assert.equal(h.pending[1]!.next.footer, 'compact')
  assert.deepEqual(h.pending[1]!.next.footerCustomItems, [{ ...known, text: 'ONE' }, futureOne, futureTwo])
  h.pending[1]!.resolve()
  await vi.waitFor(() => assert.equal(h.pending.length, 3))
  assert.deepEqual(h.pending[2]!.next.footerCustomItems, [{ ...known, text: 'TWO' }, futureOne, futureTwo])
  h.pending[2]!.resolve()
  await Promise.all([first, mode, second])
  assert.deepEqual(h.doc().footerLayout, two)
  assert.deepEqual(h.app.getEffectiveFooterLayout(), two)
  assert.deepEqual(h.app.getFooterCustomItems(), [{ ...known, text: 'TWO' }])

  const projectOnly = { schemaVersion: 1, id: 'user:project-only', kind: 'text', text: 'PROJECT' }
  h.setMerged({ footerCustomItems: [projectOnly] })
  const panel = workspace.createKeybindingsPage?.(() => {}, () => {})
  assert.ok(panel)
  try {
    panel.handleInput('app.todo.toggle')
    panel.handleInput('\r')
    panel.handleInput('r')
    await vi.waitFor(() => assert.equal(h.pending.length, 4))
    assert.deepEqual(h.pending[3]!.next.footerCustomItems, h.userRaw())
    assert.deepEqual(h.pending[3]!.next.keybindings, {})
    h.pending[3]!.resolve()
    await vi.waitFor(() => assert.deepEqual(h.doc().keybindings, {}))
  } finally {
    panel.dispose?.()
  }
})

test('the Footer mode row reports a rejected write without applying, and retry persists its restart fallback', async () => {
  const h = mount()
  h.failWrites(Object.assign(new Error('write failed'), { code: 'settings/conflict' }))
  await h.invoke('settings')
  await h.vt.waitForRender()
  await selectSettingsCategory(h.vt, 'Appearance')
  await h.input('\r')
  await h.input('\x1b[B')
  await h.input('\x1b[B')
  assert.match(h.frame(), /> Status line mode/u)
  await h.input('\r')
  await h.input('\x1b[B')
  await h.input('\r')
  await h.waitFrame(text => text.includes('Not saved') && text.includes('write failed'), 'failed row write settles')
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0]!.footer, 'compact')
  assert.equal(h.writes[0]!.footerFallbackMode, 'compact')
  assert.equal(h.doc().footer, 'default')
  assert.equal(h.doc().footerFallbackMode, undefined)
  assert.equal(h.app.getFooterMode(), 'default')
  h.failWrites(undefined)
  // Re-enter the same row choice if the failed detail is dismissed; its
  // actual current detail remains the owner of the retry.
  await h.input('\x1b')
  await h.input('\r')
  await h.input('\x1b[B')
  await h.input('\r')
  await vi.waitFor(() => {
    assert.equal(h.doc().footer, 'compact')
    assert.equal(h.app.getFooterMode(), 'compact')
  })
  assert.equal(h.writes.length, 2)
  assert.equal(h.doc().footerFallbackMode, 'compact')
})

test('invalid drafts are refused before writing; a rejected storage write notifies exactly once', async () => {
  const h = mount()
  const captured = captureFooterSaves(h.app)
  await h.invoke('footer')
  const save = captured.saves[0]!
  h.notify.mockClear()
  const invalid = { schemaVersion: 1, rows: [{ left: [], right: [] }, { left: [], right: [] }, { left: [], right: [] }] }
  await assert.rejects(Promise.resolve().then(() => save(invalid as FooterLayoutV1, [])), /footer layout invalid/)
  assert.equal(h.writes.length, 0)
  assert.equal(h.notify.mock.calls.length, 1)
  assert.match(h.notify.mock.calls[0]![0], /footer layout invalid/)
  h.notify.mockClear()
  h.failWrites(new Error('disk on fire'))
  const valid: FooterLayoutV1 = { schemaVersion: 1, rows: [{ left: [{ id: 'model' }], right: [] }] }
  await assert.rejects(Promise.resolve().then(() => save(valid, [])), /disk on fire/)
  assert.equal(h.writes.length, 1)
  assert.equal(h.notify.mock.calls.length, 1)
  assert.match(h.notify.mock.calls[0]![0], /footer layout save failed/)
  assert.equal(h.app.getFooterMode(), 'default')
})

test('command draft preview, discard and failed save never admit execution; only successful retry runs the saved command', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const marker = join(life.tempDir('footer-save-'), 'executed')
  const command = `touch "${marker}"; printf trusted-result`
  const h = mount()
  const admission = vi.spyOn(FooterCommandRunner.prototype, 'requestRefresh')
  const createDraft = async () => {
    await h.openFooter()
    for (const key of ['\r', 'a', 'no-match', '\x1b[B', '\r', 'Clock', '\r', command, '\r', '\r', '\r', '\r']) await h.input(key)
    await h.waitFrame(text => text.includes('[command]'), 'new command previews as a placeholder')
    assert.equal(admission.mock.calls.length, 0)
    assert.equal(existsSync(marker), false)
  }
  await createDraft()
  h.vt.resize(80, 24)
  await h.waitFrame(text => text.includes('[command]'), 'resize preserves the non-executing draft')
  for (const key of ['\x1b','\x1b','\x1b[B','\x1b[B','\r']) await h.input(key)
  assert.ok(h.frame().includes('Unsaved'), 'Keep Editing retains the draft')
  for (const key of ['\x1b','\x1b[B','\r']) await h.input(key)
  await h.waitFrame(text => !text.includes('Select row to edit'), 'Discard returns to Settings')
  assert.equal(h.writes.length, 0)
  assert.equal(admission.mock.calls.length, 0)
  assert.equal(existsSync(marker), false)
  await h.leaveWorkspace()
  await createDraft()
  h.failWrites(Object.assign(new Error('write failed'), { code: 'settings/conflict' }))
  await h.input('\x1b')
  await h.input('s')
  await vi.waitFor(() => assert.ok(h.notify.mock.calls.some(([message]) => message.includes('footer layout save failed'))))
  assert.equal(h.writes.length, 1)
  assert.ok(h.frame().includes('Unsaved'), 'failed save retains the draft')
  assert.equal(h.doc().footer, 'default')
  assert.equal(h.app.getFooterMode(), 'default')
  assert.equal(admission.mock.calls.length, 0)
  assert.equal(existsSync(marker), false)

  h.failWrites(undefined)
  await h.input('s')
  await vi.waitFor(() => assert.equal(h.app.getFooterCommandItemValue('user:Clock'), 'trusted-result'), { timeout: 3000 })
  assert.ok(existsSync(marker))
  assert.equal(h.writes.length, 2)
  assert.equal(h.doc().footer, 'custom')
  assert.equal(h.doc().footerFallbackMode, 'custom')
  const saved = h.doc().footerCustomItems as Array<{ id: string; kind: string; command: string }>
  assert.ok(saved.some(item => item.id === 'user:Clock' && item.kind === 'command' && item.command === command))
  assert.ok(h.app.getFooterCustomItems().some(item => item.id === 'user:Clock' && item.kind === 'command'))
  assert.ok(admission.mock.calls.length > 0)
})
