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
import { TranscriptFolder } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { DirectCatalogPort } from '../../src/runtime/direct/catalog-direct.ts'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'
import { DirectHostFilePort } from '../../src/runtime/direct/host-file-direct.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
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
    get defaultIntentOutcome() { return undefined },
    ...sessionScopeFacts(() => undefined, () => 0),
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
    applyFooterSettings: () => {},
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      search: async () => ({ items: [], hasMore: false }),
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    catalog: new DirectCatalogPort(ctx as never, () => undefined),
    config: new DirectConfigPort(ctx as never, undefined, () => undefined),
    commandRegistry: ctx.get('commands') as import('../../src/commands.ts').CommandRegistryLike | undefined,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: new DirectHostFilePort(() => undefined),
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
    prepareDraftMessage: async (text) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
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
    progressUpdatesState: { mode: 'milestones' }, responseStyleState: { style: 'default' }, gitAttributionState: { mode: 'off' },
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
  registerTuiCommandsWithDirectSeams(runner)
  const def = defs.find(entry => entry.name === 'settings')
  assert.ok(def?.handler !== undefined, 'settings handler missing')
  const invoke = (): unknown => (def!.handler as (inv: { commandId: string; agent: never; rawInput: string; signal: AbortSignal }) => unknown)({
    commandId: CommandId('cmd-test-1'),
    agent: undefined as never,
    rawInput: '',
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
