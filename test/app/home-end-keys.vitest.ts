/**
 * Issue #9 tests: the Home/End navigation preset (input vs viewport) and
 * its fullscreen behavior. The preset only remaps the alt screen's
 * top/bottom viewport bindings — the editor's own Home/End/Ctrl+Home/
 * Ctrl+End bindings are untouched (plan §4.3).
 * @module @xmoon76/dsh-pi-tui/home-end-keys.vitest
 */

import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { Context } from '@deepseek-ai/cordis'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { getKeybindings, KeybindingsManager, setKeybindings, stripTerminalSequences, TUI_KEYBINDINGS } from '@xmoon76/pi-tui'
import { applyHomeEndKeyMode, homeEndKeysModeOf } from '../../src/tui/keybindings/home-end-mode.ts'
import { registerTuiCommands, type TuiCommandRunner, type TuiSettingsLike } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { darkColors } from '../../src/domain/display/theme.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { confirmSettingsChoice, openSettingsRows, paintedSelectedRowCell, selectSettingsRow } from '../support/settings-workspace-navigation.ts'
import { SettingsRegistry } from '../../src/extension/internal/settings-registry.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** The keybindings manager is a process-global singleton: every test
 * starts from a pristine manager so presets never leak across tests. */
function resetKeybindings(): void {
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS))
}

/** Whether the viewport contains the EXACT rendered line — `includes('line 1')`
 * would also match `line 10`..`line 19`, and the first transcript line
 * carries the bullet prefix (`🐋  line 1`), so the match is a trimmed
 * endsWith. The v0.85.1 full-track scrollbar paints `│`/`┃`/`█` on the
 * last column of every scroll-pane row, so the trailing scrollbar char is
 * stripped before the match. The fullscreen jump-to-latest indicator
 * composites over the viewport's last row, so it too is stripped — the
 * assertion must read the underlying transcript row. */
function viewportHasLine(vt: VirtualTerminal, text: string): boolean {
  return vt.getViewport().some(line => line
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/↓ Latest.*$/, '')
    .replace(/[│┃█]$/, '')
    .trim()
    .endsWith(text))
}

// ── the preset itself ────────────────────────────────────────────────────

test('applyHomeEndKeyMode keeps every other user binding', () => {
  resetKeybindings()
  getKeybindings().setUserBindings({ 'tui.altScreen.search': 'ctrl+f' })
  applyHomeEndKeyMode('input')
  const user = getKeybindings().getUserBindings()
  assert.equal(user['tui.altScreen.search'], 'ctrl+f', 'unrelated user bindings must survive')
  assert.equal(user['tui.altScreen.top'], 'ctrl+home')
  assert.equal(user['tui.altScreen.bottom'], 'ctrl+end')
})

test('homeEndKeysModeOf falls back to input for invalid values', () => {
  assert.equal(homeEndKeysModeOf('input'), 'input')
  assert.equal(homeEndKeysModeOf('viewport'), 'viewport')
  assert.equal(homeEndKeysModeOf(undefined), 'input')
  assert.equal(homeEndKeysModeOf(''), 'input')
  assert.equal(homeEndKeysModeOf('pi'), 'input')
})

// ── fullscreen behavior ─────────────────────────────────────────────────

test('fullscreen Ctrl+End remains a Host semantic action in both presets', async () => {
  for (const mode of ['viewport', 'input'] as const) {
    resetKeybindings()
    applyHomeEndKeyMode(mode)
    const vt = new VirtualTerminal(80, 24)
    let jumps = 0
    const app = new TuiApp(vt, {
      onSubmit: () => {},
      onExit: () => {},
      onTranscriptJumpLatest: () => {
        jumps += 1
        return true
      },
    })
    app.start()
    startedApps.add(app)
    app.setTranscript([], undefined, { mode: 'history', endTurn: 1, firstTurn: 1, lastTurn: 1 })
    app.setFullscreen(true)
    await vt.waitForRender()
    vt.sendInput('\x1b[1;5F') // Ctrl+End
    await vt.waitForRender()
    assert.equal(jumps, 1, `Ctrl+End must dispatch to the Host in ${mode} mode`)
    app.dispose()
  }
  resetKeybindings()
})

function startFullscreenApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  folder.apply([
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m1'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: lines.join('\n') }] } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  return { vt, app }
}

test('fullscreen Ctrl+Up/Ctrl+Down drive the host turn navigation (prompt-nav seam)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const olderCalls: number[] = []
  const newerCalls: number[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptTurnOlder: () => {
      olderCalls.push(Date.now())
      return true
    },
    onTranscriptTurnNewer: () => {
      newerCalls.push(Date.now())
      return true
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'assistant',
    turn: 0,
    text: Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n'),
  }])
  app.setFullscreen(true)
  await vt.waitForRender()

  // Ctrl+Up / Ctrl+Down (the fork's previousPrompt/nextPrompt defaults)
  // must reach the HOST seams in fullscreen — not vanish into the fork's
  // OSC 133 scan (a permanent no-op on DSH transcripts).
  vt.sendInput('\x1b[1;5A') // ctrl+up
  await vt.waitForRender()
  vt.sendInput('\x1b[1;5B') // ctrl+down
  await vt.waitForRender()
  assert.equal(olderCalls.length, 1, 'Ctrl+Up must reach onTranscriptTurnOlder exactly once')
  assert.equal(newerCalls.length, 1, 'Ctrl+Down must reach onTranscriptTurnNewer exactly once')
  app.stop()
})

test('viewport mode: Home scrolls to the top, End to the bottom', async () => {
  resetKeybindings()
  applyHomeEndKeyMode('viewport')
  const { vt, app } = startFullscreenApp()
  await vt.waitForRender()
  // Default follow-end: the tail is visible, the head is not.
  assert.ok(viewportHasLine(vt, 'line 30'), 'the tail must be visible by default')
  assert.ok(!viewportHasLine(vt, 'line 1'), 'the head must be scrolled away by default')
  vt.sendInput('\x1bOH') // Home
  await vt.waitForRender()
  assert.ok(viewportHasLine(vt, 'line 1'), `Home must scroll the viewport to the top:\n${vt.getViewport().join('\n')}`)
  assert.ok(!viewportHasLine(vt, 'line 30'), 'the top view must not show the tail')
  vt.sendInput('\x1bOF') // End
  await vt.waitForRender()
  assert.ok(viewportHasLine(vt, 'line 30'), `End must scroll the viewport to the bottom:\n${vt.getViewport().join('\n')}`)
  assert.ok(!viewportHasLine(vt, 'line 1'), 'the bottom view must not show the head')
  app.stop()
})

test('input mode: Home/End stay in the editor; Ctrl+Home/End scroll the viewport', async () => {
  resetKeybindings()
  applyHomeEndKeyMode('input')
  const { vt, app } = startFullscreenApp()
  await vt.waitForRender()
  assert.ok(viewportHasLine(vt, 'line 30'), 'the tail must be visible by default')
  vt.sendInput('\x1bOH') // Home — must NOT scroll the viewport
  await vt.waitForRender()
  assert.ok(!viewportHasLine(vt, 'line 1'), `Home must not scroll the viewport in input mode:\n${vt.getViewport().join('\n')}`)
  assert.ok(viewportHasLine(vt, 'line 30'), 'the tail stays visible')
  vt.sendInput('\x1b[7^') // Ctrl+Home — scrolls to the top
  await vt.waitForRender()
  assert.ok(viewportHasLine(vt, 'line 1'), `Ctrl+Home must scroll the viewport to the top:\n${vt.getViewport().join('\n')}`)
  vt.sendInput('\x1b[8^') // Ctrl+End — scrolls to the bottom
  await vt.waitForRender()
  assert.ok(viewportHasLine(vt, 'line 30'), `Ctrl+End must scroll the viewport to the bottom:\n${vt.getViewport().join('\n')}`)
  app.stop()
})

test('a non-scrollable transcript lets Home/End reach the editor in both modes', async () => {
  for (const mode of ['input', 'viewport'] as const) {
    resetKeybindings()
    applyHomeEndKeyMode(mode)
    const vt = new VirtualTerminal(80, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    const folder = new TranscriptFolder()
    folder.apply([
      { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m1'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'short' }] } } } as SessionEvent,
    ])
    app.setTranscript(folder.messages())
    app.setFullscreen(true)
    await vt.waitForRender()
    vt.sendInput('hello world')
    await vt.waitForRender()
    const before = vt.getCursorPosition()
    vt.sendInput('\x1bOH') // Home — the viewport cannot scroll, so the editor gets it
    await vt.waitForRender()
    const after = vt.getCursorPosition()
    assert.ok(after.x < before.x,
      `[${mode}] Home must move the editor cursor to the line start when the transcript cannot scroll (${JSON.stringify(before)} → ${JSON.stringify(after)})`)
    app.dispose()
  }
})

test('regular mode: Home/End keep their editor behavior under both presets', async () => {
  for (const mode of ['input', 'viewport'] as const) {
    resetKeybindings()
    applyHomeEndKeyMode(mode)
    const vt = new VirtualTerminal(80, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    await vt.waitForRender()
    vt.sendInput('hello world')
    await vt.waitForRender()
    const before = vt.getCursorPosition()
    vt.sendInput('\x1bOH') // Home
    await vt.waitForRender()
    const after = vt.getCursorPosition()
    assert.ok(after.x < before.x,
      `[${mode}] Home must move the editor cursor to the line start in regular mode (${JSON.stringify(before)} → ${JSON.stringify(after)})`)
    vt.sendInput('\x1bOF') // End
    await vt.waitForRender()
    const atEnd = vt.getCursorPosition()
    assert.ok(atEnd.x > after.x,
      `[${mode}] End must move the editor cursor to the line end in regular mode (${JSON.stringify(after)} → ${JSON.stringify(atEnd)})`)
    // Ctrl+Home / Ctrl+End keep their editor bindings in regular mode
    // under BOTH presets (the preset only remaps the alt screen).
    vt.sendInput('\x1b[7^') // Ctrl+Home
    await vt.waitForRender()
    const ctrlHome = vt.getCursorPosition()
    assert.ok(ctrlHome.x < atEnd.x,
      `[${mode}] Ctrl+Home must move the editor cursor to the line start in regular mode (${JSON.stringify(atEnd)} → ${JSON.stringify(ctrlHome)})`)
    vt.sendInput('\x1b[8^') // Ctrl+End
    await vt.waitForRender()
    const ctrlEnd = vt.getCursorPosition()
    assert.ok(ctrlEnd.x > ctrlHome.x,
      `[${mode}] Ctrl+End must move the editor cursor to the line end in regular mode (${JSON.stringify(ctrlHome)} → ${JSON.stringify(ctrlEnd)})`)
    vt.sendInput('!')
    assert.equal(app.getDraft(), 'hello world!')
    app.dispose()
  }
})

test('regular mode Ctrl+End declines the semantic latest action', async () => {
  resetKeybindings()
  let jumps = 0
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptJumpLatest: () => {
      jumps += 1
      return true
    },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x1b[1;5F')
  await vt.waitForRender()
  assert.equal(jumps, 0, 'regular Ctrl+End must not invoke the transcript latest action')
  app.stop()
})

// ── the /settings row ────────────────────────────────────────────────────

/** A fake tuiSettings document recording every replace write. */
function fakeTuiSettings(homeEndKeys: string): { value: TuiSettingsLike; writes: Array<Record<string, unknown>> } {
  const doc: Record<string, unknown> = {
    theme: 'auto', footer: 'full', fullscreen: 'on', busyEnter: 'queue', localShellSandbox: 'bypass', homeEndKeys,
  }
  const writes: Array<Record<string, unknown>> = []
  return {
    writes,
    value: {
      get: () => ({ ...doc }) as unknown as TuiSettingsLike['get'] extends () => infer R ? R : never,
      replace: (next) => {
        writes.push({ ...next })
        Object.assign(doc, next)
        return undefined as unknown
      },
    },
  }
}

/** Register the TUI commands with a stubbed runner and return /settings. */
function setupSettings(options: { homeEndKeys?: string } = {}) {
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
  ctx.provide('settings', { describe: () => [{ ns: 'pi-tui-preferences', user: {} }] } as never)
  const settings = fakeTuiSettings(options.homeEndKeys ?? 'input')
  // The production bootstrap applies the persisted preset to the live keymap
  // before the workspace opens; do the same here (an invalid raw value falls
  // back to the `input` pair).
  applyHomeEndKeyMode(homeEndKeysModeOf(options.homeEndKeys))
  const runner: TuiCommandRunner = {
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
    currentSessionId: undefined,
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    tuiSettings: settings.value,
    applyFooterSettings: () => {},
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    catalog: { models: { available: () => false }, presets: { available: () => false }, skills: { list: async () => ({ skills: [], complete: true }) } } as never,
    config: settingsDirectPageConfig({ configReadiness: () => 'ready' as const, permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined }, footerCustomItems: { get: () => ({ items: [], invalidCount: 0, userCommandItemActivationIds: new Set(), userCommandItemFallbackActivationIds: new Set() }), rawForPersistence: () => ({ kind: 'available' as const, value: undefined }) }, web: { available: () => false, read: async () => undefined }, subagentLimits: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) }, subagentModelSelection: { read: () => ({ kind: 'unavailable' as const, reason: 'unavailable' }) } }) as never,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: { listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), canonicalizeMentions: async (_scope: unknown, text: string) => text },
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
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
    set pendingPreset(_id: string | undefined) {},
    get effectivePresetId() { return undefined },
    setModelSelectionPending: () => {},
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
    // The minimal REAL extension registries: these cases exercise the static
    // Home/End keys row, not extension contributions.
    extensions: { themes: new ThemeRegistry(), settings: new SettingsRegistry() } as never,
    exit: () => {},
  }
  registerTuiCommands(runner)
  const def = runner.clientCommands.get('settings')
  assert.ok(def?.handler !== undefined, 'settings handler missing')
  const invoke = (): unknown => def!.handler({
    commandId: CommandId('cmd-test-1'),
    agent: undefined as never,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  const view = async (): Promise<string> => {
    await vt.waitForRender()
    return stripTerminalSequences(vt.getViewport().join('\n'))
  }
  return { vt, app, invoke, view, settings }
}

test('the Input & Terminal Home/End row separates the live preset from an invalid persisted value', async () => {
  resetKeybindings()
  const t = setupSettings({ homeEndKeys: 'garbage' })
  try {
    await openSettingsRows(t.vt, () => t.invoke(), 'Input & Terminal')
    await selectSettingsRow(t.vt, 'Home/End keys')
    const rows = await t.view()
    const row = paintedSelectedRowCell(t.vt) ?? ''
    assert.ok(row.includes('input'), `an invalid persisted value falls back to input:\n${rows}`)
    assert.ok(!row.includes('garbage'), `the row never paints the invalid raw value:\n${rows}`)
    // The ROOT Tab enters the Detail (no choice): both facts stay separate.
    t.vt.sendInput('\t')
    const detail = await t.view()
    assert.match(detail, /Value\s+input/u, `the primary fact is the live preset:\n${detail}`)
    assert.match(detail, /Persisted\s+garbage/u, `the persisted raw value is its own fact:\n${detail}`)
  } finally {
    if (!t.app.isDisposed()) t.app.dispose()
  }
})

test('an explicit Home/End Confirm applies the preset to the live keymap and persists', async () => {
  resetKeybindings()
  const t = setupSettings({ homeEndKeys: 'input' })
  try {
    await openSettingsRows(t.vt, () => t.invoke(), 'Input & Terminal')
    await selectSettingsRow(t.vt, 'Home/End keys')
    await confirmSettingsChoice(t.vt, 'viewport', () => t.settings.writes.length > 0)
    const resolved = getKeybindings().getResolvedBindings()
    assert.equal(resolved['tui.altScreen.top'], 'home', 'the preset applies to the LIVE keymap immediately')
    assert.equal(resolved['tui.altScreen.bottom'], 'end')
    assert.equal(t.settings.writes.length, 1, 'one explicit Confirm dispatches exactly one write')
    assert.equal(t.settings.writes[0]?.homeEndKeys, 'viewport', `wrote: ${JSON.stringify(t.settings.writes[0])}`)
  } finally {
    if (!t.app.isDisposed()) t.app.dispose()
  }
})

test('registered older-boundary callback preserves history follow state', async () => {
  const vt = new VirtualTerminal(80, 24)
  const transcript = (lines: number) => [{
    kind: 'assistant' as const,
    turn: 0,
    text: Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join('\n'),
  }]
  let app!: TuiApp
  let loadCount = 0
  const loadOlder = () => {
    loadCount += 1
    app.setTranscript(transcript(120), undefined, { mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0 })
    app.scrollToBottom({ disableFollow: true })
    return true
  }
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onTranscriptMoveOlder: loadOlder })
  app.start()
  startedApps.add(app)
  app.setTranscript(transcript(80))
  app.setFullscreen(true)
  await vt.waitForRender()

  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  vt.sendInput('\x1b[57421u') // PageUp at the top invokes the registered older-boundary callback.
  await vt.waitForRender()
  assert.equal(loadCount, 1)
  const history = app.fullscreenScrollForTest()
  assert.ok(history !== undefined)
  assert.equal(history.isFollowingEnd, false, 'history positioning must suppress follow-end')
  const before = history.scrollTop

  app.setTranscript(transcript(160), undefined, { mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0 })
  await vt.waitForRender()
  const after = app.fullscreenScrollForTest()
  assert.ok(after !== undefined)
  assert.equal(after.scrollTop, before, 'new history content must preserve the current viewport')
  assert.ok(after.scrollTop < after.maxScrollTop, 'new history content must not jump back to its end')
  app.stop()
})

test('history window paging preserves the overlap row across uneven heights', async () => {
  const vt = new VirtualTerminal(80, 24)
  const longMarkdown = ['turn-82', ...Array.from({ length: 80 }, (_, index) => `markdown row ${index + 1}`)].join('\n')
  const allMessages = Array.from({ length: 101 }, (_, turn) => ({
    kind: 'assistant' as const,
    turn,
    text: turn === 82 ? longMarkdown : `turn-${turn}`,
  }))
  const windowAt = (first: number, last: number) => allMessages.slice(first, last + 1)
  let app!: TuiApp
  const moveOlder = (): boolean => {
    const anchor = app.captureTranscriptViewportAnchor()
    app.setTranscript(windowAt(71, 90))
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'top')
  }
  const moveNewer = (): boolean => {
    const anchor = app.captureTranscriptViewportAnchor()
    app.setTranscript(windowAt(81, 100))
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'bottom')
  }
  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptMoveOlder: moveOlder,
    onTranscriptMoveNewer: moveNewer,
  })
  app.start()
  startedApps.add(app)
  try {
    app.setTranscript(windowAt(81, 100))
    app.setFullscreen(true)
    await vt.waitForRender()
    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    assert.ok(viewportHasLine(vt, 'turn-81'), 'the initial top edge must show turn 81')

    assert.equal(moveOlder(), true, 'older paging must restore a captured anchor')
    await vt.waitForRender()
    const older = app.fullscreenScrollForTest()
    assert.ok(older !== undefined)
    assert.ok(older.scrollTop < older.maxScrollTop, 'older paging must not jump to the new window bottom')
    assert.ok(viewportHasLine(vt, 'turn-81'), 'older paging must keep the old top overlap row visible')
    assert.ok(!viewportHasLine(vt, 'turn-90'), 'the long turn 82 must not let bottom anchoring hide the old top')

    app.scrollToBottom({ disableFollow: true })
    await vt.waitForRender()
    assert.ok(viewportHasLine(vt, 'turn-90'), 'the older window bottom must show its bottom overlap row')
    assert.equal(moveNewer(), true, 'newer paging must restore a captured anchor')
    await vt.waitForRender()
    const newer = app.fullscreenScrollForTest()
    assert.ok(newer !== undefined)
    assert.ok(newer.scrollTop > 0, 'newer paging must not jump to the new window top')
    assert.ok(newer.scrollTop < newer.maxScrollTop, 'newer paging must preserve the overlap instead of following the end')
    assert.ok(viewportHasLine(vt, 'turn-90'), 'newer paging must keep the old bottom overlap row visible')
    assert.ok(!viewportHasLine(vt, 'turn-100'), 'newer paging must not skip past the preserved bottom overlap')
  } finally {
    app.dispose()
  }
})

test('folder window summaries do not discard the older-page top anchor', async () => {
  const vt = new VirtualTerminal(100, 50)
  const folder = new TranscriptFolder()
  const events: SessionEvent[] = []
  for (let turn = 0; turn <= 100; turn += 1) {
    events.push({
      type: 'assistant/message',
      surfaceOp: 'append',
      seq: SessionSeq(turn),
      time: 1_700_000_000_000 + turn,
      data: {
        turn,
        step: 0,
      stream: [],
        message: {
          id: MessageId(`summary-anchor-${turn}`),
          role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: [`turn-${turn}`, `detail-${turn}-one`, `detail-${turn}-two`, `detail-${turn}-three`].join('\n') }],
        },
      },
    } as SessionEvent)
  }
  folder.apply(events)
  const controller = new TranscriptWindowController({
    windowTurns: 20,
    stepTurns: 10,
    turns: folder.groupedTurns(),
  })
  let app!: TuiApp
  const renderProjection = (): void => {
    const endTurn = controller.endTurn()
    const projection = folder.window({
      maxTurns: controller.windowTurns,
      ...(endTurn === undefined ? {} : { endTurn }),
    })
    app.setTranscript(projection.messages, undefined, {
      ...controller.state(),
      firstTurn: projection.firstTurn,
      lastTurn: projection.lastTurn,
      hasNewer: projection.hasNewer,
    })
  }
  const moveOlder = (): boolean => {
    const anchor = app.captureTranscriptViewportAnchor()
    if (!controller.moveOlder()) return false
    renderProjection()
    return anchor !== undefined && app.restoreTranscriptViewportAnchor(anchor, 'top')
  }
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onTranscriptMoveOlder: moveOlder })
  app.start()
  startedApps.add(app)
  try {
    renderProjection()
    app.setFullscreen(true)
    await vt.waitForRender()
    assert.equal(folder.window({ maxTurns: 20 }).messages[0]?.kind, 'summary')
    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    const viewportRow = (text: string): number => vt.getViewport().findIndex(line => line.replace(/[│┃█]$/, '').trim().endsWith(text))
    const beforeAnchor = app.captureTranscriptViewportAnchor()
    assert.equal(beforeAnchor?.top?.turn, 81, 'the top anchor must skip the leading presentation-only summary')
    const beforeRow = viewportRow('turn-81')
    assert.ok(beforeRow >= 0, 'the latest window must show turn 81 below its summary')

    assert.equal(moveOlder(), true, 'older paging must restore the summary-skipping anchor')
    await vt.waitForRender()
    assert.equal(folder.window({ maxTurns: 20, endTurn: 90 }).messages[0]?.kind, 'summary')
    const afterRow = viewportRow('turn-81')
    assert.equal(afterRow, beforeRow, 'the overlap row must stay at the same viewport row after the summary-bearing window swap')
  } finally {
    app.dispose()
  }
})

// ── Fullscreen jump-to-latest indicator ─────────────────────────────────

/** The plain text of the current viewport (ANSI + scrollbar stripped). */
function indicatorViewport(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/[│┃█]$/, '').trimEnd())
}

/** SGR primary-button press+release at a 0-based viewport cell. */
function clickIndicator(vt: VirtualTerminal, x: number, y: number): void {
  vt.sendInput(`\x1b[<0;${x + 1};${y + 1}M`)
  vt.sendInput(`\x1b[<0;${x + 1};${y + 1}m`)
}

test('jump-to-latest indicator: a click returns to the live tail (vendor fallback scroll)', async () => {
  resetKeybindings()
  const { vt, app } = startFullscreenApp()
  await vt.waitForRender()
  assert.ok(!indicatorViewport(vt).some(line => line.includes('↓ Latest')), 'live tail hides the indicator')
  app.scrollToTop({ disableFollow: true })
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, false)

  const rows = indicatorViewport(vt)
  const y = rows.findIndex(line => line.includes('↓ Latest'))
  assert.ok(y >= 0)
  clickIndicator(vt, rows[y]!.indexOf('↓'), y)
  await vt.waitForRender()
  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, true, 'the click must resume follow-end')
  app.dispose()
})

test('jump-to-latest indicator: a history click runs the host semantic jump back to latest', async () => {
  resetKeybindings()
  const vt = new VirtualTerminal(80, 24)
  let jumpCalls = 0
  let app!: TuiApp
  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTranscriptJumpLatest: () => {
      jumpCalls += 1
      app.setTranscript([{ kind: 'assistant', turn: 0, text: 'latest tail' }], undefined, { mode: 'latest' })
      app.scrollToBottom()
      return true
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'old history window' }], undefined, {
    mode: 'history', endTurn: 0, firstTurn: 0, lastTurn: 0,
  })
  app.setFullscreen(true)
  await vt.waitForRender()

  assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, true, 'short history follows its own end')
  const rows = indicatorViewport(vt)
  const y = rows.findIndex(line => line.includes('↓ Latest'))
  assert.ok(y >= 0, `history indicator missing:\n${rows.join('\n')}`)
  clickIndicator(vt, rows[y]!.indexOf('↓'), y)
  await vt.waitForRender()
  assert.equal(jumpCalls, 1, 'the semantic host action must run')
  assert.ok(!indicatorViewport(vt).some(line => line.includes('↓ Latest')), 'the indicator disappears at latest')
  app.dispose()
})

test('jump-to-latest indicator paints a padded pill, keeps its click target, and falls back to the border token without roleUserBg', async () => {
  resetKeybindings()
  const { vt, app } = startFullscreenApp()
  try {
    await vt.waitForRender()
    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    const findPill = (rgb: number): { row: number; startCol: number; endCol: number; text: string } => {
      const runs = vt.getRgbBackgroundRuns(rgb).filter(run => run.text.includes('↓ Latest'))
      assert.equal(runs.length, 1, `expected one ↓ Latest pill with background #${rgb.toString(16)}`)
      return runs[0]!
    }
    const run = findPill(0x2C2C2F)
    assert.ok(run.text.startsWith(' '), `pill must pad the left edge: ${JSON.stringify(run.text)}`)
    assert.ok(run.text.endsWith(' '), `pill must pad the right edge: ${JSON.stringify(run.text)}`)
    assert.ok(run.text.includes('Ctrl+End'), `pill must keep the shortcut label: ${JSON.stringify(run.text)}`)

    const keyOffset = run.text.indexOf('End')
    const clickX = run.startCol + (keyOffset >= 0 ? keyOffset + 1 : run.text.trimEnd().length - 1)
    clickIndicator(vt, clickX, run.row)
    await vt.waitForRender()
    assert.equal(app.fullscreenScrollForTest()?.isFollowingEnd, true,
      'clicking the shortcut side of the pill must resume follow-end')

    app.scrollToTop({ disableFollow: true })
    await vt.waitForRender()
    const customPalette = { ...darkColors }
    delete customPalette.roleUserBg
    app.applyPalette(customPalette)
    await vt.waitForRender()
    const fallback = findPill(0x5A5A5A)
    assert.ok(fallback.text.startsWith(' ') && fallback.text.endsWith(' '),
      `fallback pill must keep both padding cells: ${JSON.stringify(fallback.text)}`)
  } finally {
    app.applyTheme('dark')
    app.dispose()
  }
})
