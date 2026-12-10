/**
 * Remaining composition evidence for final surface teardown. A surface
 * GENERATION is created once and outlives every transient screen mode —
 * `start()`, `stop()`, fullscreen toggles and the external-editor
 * stop/start round-trip MUST NOT create a new generation; only a final
 * `dispose()` bumps it. After disposal, old-generation callbacks are
 * benign no-ops, never crashes.
 * @module @xmoon76/dsh-pi-tui/surface-lifecycle.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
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

function startApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

/** A deferred that resolves after the current microtask queue drains. */
async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}




test('stale surface calls are benign no-ops after disposal', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.dispose()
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
  // A stale draft write lands in the (still-alive) editor object but never
  // reaches a dead terminal; the requestRender inside is a benign no-op.
  await settle()
})

test('a notify after disposal arms no auto-clear timer', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { notifyDurationMs: 60_000 })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.dispose()
  app.notify('after death')
  const timer = (app as unknown as { notifyTimer: NodeJS.Timeout | undefined }).notifyTimer
  assert.equal(timer, undefined, 'a disposed surface must not arm the notify auto-clear timer')
})


test('an in-flight theme autodetect settling after dispose applies nothing', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const pending = app.autoDetectTheme()
  app.dispose()
  await pending
  assert.equal(app.isDisposed(), true)
  await settle()
})



test('dispose clears the transcript-search state (no stale handles)', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.startTranscriptSearch()
  await vt.waitForRender()
  assert.equal(app.isSearching(), true, 'search must be open before dispose')
  app.dispose()
  assert.equal(app.isSearching(), false, 'search state must be cleared by dispose')
  // A stale search write after dispose must be a benign no-op.
  app.setSearchResult(1, 2)
  await settle()
})


test('fullscreen toggles and transcript search are benign no-ops after dispose', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setFullscreen(true)
  await vt.waitForRender()
  app.dispose()
  // None of these may re-enter raw mode, re-create an alt screen, or mount
  // an overlay on a dead terminal (round-2 finding 2).
  app.toggleFullscreen()
  app.setFullscreen(true)
  app.setFullscreen(false)
  app.startTranscriptSearch()
  assert.equal(app.isFullscreen(), false, 'fullscreen must stay off after dispose')
  assert.equal(app.isSearching(), false, 'search must stay closed after dispose')
  await settle()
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


test('a terminal observation released by stop() is re-sampled by the restarted surface', async () => {
  const saved = {
    NO_COLOR: process.env.NO_COLOR,
    FORCE_COLOR: process.env.FORCE_COLOR,
    CI: process.env.CI,
    COLORFGBG: process.env.COLORFGBG,
  }
  process.env.NO_COLOR = ''
  process.env.FORCE_COLOR = ''
  process.env.CI = ''
  delete process.env.COLORFGBG
  try {
    const vt = new VirtualTerminal(80, 24)
    const app = new TuiApp(vt, {
      onSubmit: () => {},
      onExit: () => {},
      runOwned: (_label, task, options) => {
        void Promise.resolve()
          .then(() => task())
          .then(
            result => options.onResult?.(result),
            error => options.onError?.(error),
          )
      },
    })
    app.start()
    startedApps.add(app)
    const writes: string[] = []
    const originalWrite = vt.write.bind(vt)
    vt.write = (data: string): void => {
      writes.push(data)
      originalWrite(data)
    }
    const queries = (): number => writes.join('').split('\x1b]11;?\x07').length - 1

    app.noteThemeSelection('auto')
    const pending = app.autoDetectTheme()
    assert.equal(queries(), 1, 'the observation is issued on the live screen')

    // A plain stop/start round trip: the same surface generation, the SAME screen object,
    // and the probe is released by the stop.
    app.stop()
    app.start()
    await pending
    await vt.waitForRender()
    assert.ok(queries() > 1, `the restarted surface issues a FRESH observation:\n${JSON.stringify(writes)}`)

    vt.sendInput('\x1b]11;rgb:ffff/ffff/ffff\x1b\\')
    await vt.waitForRender()
    assert.equal(app.currentTheme(), 'light', 'and applies its answer')
  } finally {
    if (saved.NO_COLOR === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = saved.NO_COLOR
    if (saved.FORCE_COLOR === undefined) delete process.env.FORCE_COLOR
    else process.env.FORCE_COLOR = saved.FORCE_COLOR
    if (saved.CI === undefined) delete process.env.CI
    else process.env.CI = saved.CI
    if (saved.COLORFGBG === undefined) delete process.env.COLORFGBG
    else process.env.COLORFGBG = saved.COLORFGBG
  }
})
