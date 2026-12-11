/**
 * Remaining composition evidence for final surface teardown. A surface
 * GENERATION is created once and outlives every transient screen mode —
 * `start()`, `stop()`, fullscreen toggles and the external-editor
 * stop/start round-trip MUST NOT create a new generation; only a final
 * `dispose()` bumps it. After disposal, old-generation callbacks are
 * benign no-ops, never crashes.
 * @module @xmoon76/dsh-pi-tui/surface-lifecycle.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { createSurfaceRuntime, type SurfaceExtensionService } from '../../src/app/surface/runtime.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

test('final disposal clears active search and fences stale surface calls', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { notifyDurationMs: 60_000 })
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  app.startTranscriptSearch()
  await vt.waitForRender()
  assert.equal(app.isFullscreen(), true)
  assert.equal(app.isSearching(), true, 'search is open before disposal')
  app.dispose()
  assert.equal(app.isSearching(), false, 'search is cleared by disposal')
  assert.equal(app.isFullscreen(), false)
  const start = vi.spyOn(vt, 'start')
  const writes = vt.writes.length
  // None of these may throw or reach a dead terminal.
  app.requestRender()
  app.requestRender(true)
  app.notify('after death')
  app.setStatus({ model: 'x', cwd: '/w', branch: '', turns: 1, steps: 1 })
  app.setTasks([{ id: 't', label: 'l', status: 'running', kind: 'bash' }])
  app.setQueueItems([{ id: 'q', text: 't', mode: 'followup' }])
  app.setTodoSummary([{ content: 'todo', status: 'in_progress' }])
  app.setPlanMode(true)
  app.setSessionTitle('title')
  app.setTranscript([])
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'ls', result: '', status: 'running',
  })
  app.setDraft('late draft')
  app.setSearchResult(1, 2)
  app.toggleFullscreen()
  app.setFullscreen(true)
  app.setFullscreen(false)
  app.startTranscriptSearch()
  assert.equal(app.isFullscreen(), false, 'fullscreen must stay off after dispose')
  assert.equal(app.isSearching(), false, 'search must stay closed after dispose')
  assert.equal(start.mock.calls.length, 0, 'stale calls never reacquire terminal input')
  await vt.waitForRender()
  assert.equal(vt.writes.length, writes, 'stale calls never reach the terminal')
  assert.equal((app as unknown as { notifyTimer?: NodeJS.Timeout }).notifyTimer, undefined,
    'the late notice did not arm an auto-clear timer')
})


/**
 * M3-6 PR3 SurfaceRuntime aggregate continuation (SUPPORTING owner-level proof).
 * The real owner is exercised unmounted: a throwing extension cleanup must not
 * prevent the LATER extension-surface bridge detach, which pins the aggregate
 * batch ordering itself. The plan's Step 4 requirement — a throwing
 * TuiApp/app-owned cleanup must not strand the later plugin/theme/extension
 * releases ON A MOUNTED surface — is proven decisively by the mounted Remote
 * runner case `runner-remote-shutdown` L6-D; the sibling TuiApp final-dispose
 * case above pins the TuiApp-owned batch continuation without a claim.
 */
/** The null terminal notification presentation (the terminal sequences are
 *  asserted by the notification suites; these fixtures exercise the surface
 *  aggregate without a real terminal). */
const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

test('a throwing extension cleanup cannot strand the extension bridge detach', () => {
  const surface =  createSurfaceRuntime({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  const failure = new Error('theme hook release failed')
  let themeReleased = 0
  let detachCalls = 0
  const service = {
    _ledger: () => new ExtensionLedger(),
    setThemeUnloadedHook: () => () => {
      themeReleased += 1
      throw failure
    },
    detachSurface: () => { detachCalls += 1 },
  } as unknown as SurfaceExtensionService

  surface.attachExtensionHost(service)
  assert.throws(() => surface.dispose(), (error: unknown) => error === failure)
  assert.equal(themeReleased, 1, 'the theme-unload hook release ran once')
  assert.equal(detachCalls, 1, 'the extension bridge detach still ran after the throwing release')

  surface.dispose()
  assert.equal(detachCalls, 1, 'a second dispose is inert')
})
