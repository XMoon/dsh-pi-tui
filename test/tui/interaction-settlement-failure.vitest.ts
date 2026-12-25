/**
 * M3-6 PR3 interaction-settlement failure regressions (external review P2):
 * a TuiApp-owned presentation cleanup failure must never strand an interaction
 * promise the surface still holds, and the Settings workspace lease's one-shot
 * close notification must not be skipped by a throwing embedded Plugin page
 * dispose.
 *
 * Faults are injected into the REAL owners (private methods shadowed on the
 * instance / the real component). The FIRST three tests drive a non-dispose
 * settlement path (stop() / the Settings lease closer) so the process live-TUI
 * slot stays releasable; the LAST test is the TERMINAL fail-closed approval case
 * (a failed final `dispose()` keeps the slot claimed) and must therefore stay
 * last — Vitest isolates each test file, so nothing after it is
 * poisoned.
 * @module @xmoon76/dsh-pi-tui/interaction-settlement-failure.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import type { EmbeddedPluginPage } from '../../src/tui/plugin-manager/workspace.ts'
import { liveTuiCountForTest } from '../../src/tui/process-slot.ts'
import type { SaveLocationDeps } from '../../src/tui/interaction/save-location.ts'
import { SaveLocationPrompt } from '../../src/tui/interaction/save-location.ts'
import { ApprovalRuntime, type ApprovalRuntimeHost } from '../../src/tui/interaction/approval-runtime.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(): TuiApp {
  const app = new TuiApp(new VirtualTerminal(80, 24), { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return app
}

const SAVE_DEPS: SaveLocationDeps = {
  resolveDirectory: () => '/tmp',
  isDirectory: () => true,
  targetExists: () => false,
  complete: async () => null,
}

/** Bounded settlement probe: a stranded promise yields `timeout` instead of hanging. */
async function settleOutcome<T>(
  promise: Promise<T>,
  timeoutMs = 1_000,
): Promise<{ kind: 'resolved'; value: T } | { kind: 'rejected'; error: unknown } | { kind: 'timeout' }> {
  return Promise.race([
    promise.then(
      value => ({ kind: 'resolved' as const, value }),
      error => ({ kind: 'rejected' as const, error }),
    ),
    new Promise<{ kind: 'timeout' }>(resolve => {
      const timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
      timer.unref?.()
    }),
  ])
}

test('a throwing plugin page dispose still fires the one-shot Settings lease notification', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const failure = new Error('plugin page dispose failed')
  let closed = 0
  let disposeCalls = 0
  // The Settings lease hosts the ONE embedded Plugin page; its teardown owner
  // is the SettingsWorkspacePanel, which drops the child BEFORE disposing it.
  const page: EmbeddedPluginPage = {
    focused: false,
    render: () => ['plugin page'],
    invalidate: () => {},
    setViewport: () => {},
    currentView: () => 'list',
    canYieldFocusToNavigation: () => true,
    pendingMutation: () => false,
    gestureRevision: () => 0,
    semanticGeneration: () => 0,
    liveIdentity: () => 'fake-live',
    grantAwaitingPaint: () => false,
    cancelPointer: () => {},
    handleInput: () => {},
    handleMouse: () => undefined,
    onCellPress: () => {},
    onCellClick: () => {},
    contentLayout: () => ({ dual: false, leftWidth: 1, rightWidth: 1 }),
    dispose: () => {
      disposeCalls += 1
      throw failure
    },
  }
  const settings = app.openSettingsWorkspace(
    { readSnapshot: () => ({ configReadiness: 'ready', rows: [], capturedAt: Date.now() }) },
    {
      aboutVersionFacts: { tui: 'test-bundle', dsh: undefined },
      onClose: () => { closed += 1 },
      initialCategory: 'plugins',
      onOpenPlugins: () => page,
    },
  )
  // The page is built by the first real Settings frame (the lazy mount).
  await vt.waitForRender()
  assert.equal(disposeCalls, 0, 'the page is mounted, not disposed')

  assert.throws(() => settings.close(), (error: unknown) => error === failure,
    'the child dispose failure stays observable')
  assert.equal(closed, 1, 'the one-shot Settings lease notification still fired exactly once')
  assert.equal(disposeCalls, 1, 'the throwing teardown is not retried by the lease closer')

  // No ghost owner: the Settings root already dropped the page reference before
  // its throwing dispose, so a repeated close never reaches it again.
  settings.close()
  assert.equal(closed, 1, 'a repeated close does not re-notify')
  assert.equal(disposeCalls, 1, 'a repeated close does not re-dispose the child')
})

test('a throwing question presentation cleanup still rejects the question promise', async () => {
  const app = startApp()
  const failure = new Error('question cleanup failed')
  const pending = app.askQuestions([{ id: 'q1', question: 'proceed?', options: [{ label: 'yes' }] }])
  // A REAL final-restoration step in settleQuestions.
  vi.spyOn(app as unknown as { mountSeatChild(): void }, 'mountSeatChild').mockImplementation(() => {
    throw failure
  })

  assert.throws(() => app.stop(), (error: unknown) => error === failure)
  const outcome = await settleOutcome(pending)
  assert.equal(outcome.kind, 'rejected', 'the question promise settled')
  assert.match(String((outcome as { error: unknown }).error), /question flow cancelled/)
  vi.restoreAllMocks()
})

test('a throwing SaveLocationPrompt.dispose() still settles the save-location promise', async () => {
  const app = startApp()
  const failure = new Error('save location prompt dispose failed')
  // The REAL prompt disposer in the save-location settlement batch.
  vi.spyOn(SaveLocationPrompt.prototype, 'dispose').mockImplementation(() => {
    throw failure
  })

  const pending = app.askSaveLocation(
    { title: 'Save session archive', filename: 'dsh-session-abc.zip', initialDirectory: './' },
    SAVE_DEPS,
  )
  assert.throws(() => app.stop(), (error: unknown) => error === failure)
  assert.deepEqual(await settleOutcome(pending), { kind: 'resolved', value: { kind: 'cancelled' } },
    'the save-location promise settles cancelled')

  vi.restoreAllMocks()
})

test('a throwing save-location cancellation during approval promotion rejects the promoted approval and promotes the next queued one', async () => {
  const failure = new Error('save-location cancel failed')
  let cancelArmed = false
  const mounted: string[] = []
  const resumed: string[] = []
  const host: ApprovalRuntimeHost = {
    isDisposed: () => false,
    routeSettlementFailure: () => {},
    cancelActiveSaveLocation: () => {
      if (!cancelArmed) return
      cancelArmed = false
      throw failure
    },
    clearFullscreenPointerGestures: () => {},
    cancelLeader: () => {},
    projectActivity: () => {},
    requestRender: () => {},
    notify: () => {},
    terminalSize: () => ({ columns: 80, rows: 24 }),
    mountApprovalFrame: pending => { mounted.push(pending.request.toolName) },
    releaseApprovalFrame: () => {},
    resumeApprovalSuspension: pending => { resumed.push(pending.request.toolName) },
    rollbackApprovalFrame: () => {},
    approvalSeatRows: () => 6,
    approvalMouseEnabled: () => false,
    copyApprovalArguments: () => {},
    beforeApprovalMount: () => {},
    afterApprovalQueueDrained: () => {},
    rollbackApprovalPark: () => {},
  }
  const runtime = new ApprovalRuntime(host)
  const first = runtime.showPrompt({ toolName: 'first' })
  const second = runtime.showPrompt({ toolName: 'second' })
  const third = runtime.showPrompt({ toolName: 'third' })
  const firstOutcome = settleOutcome(first)
  const secondOutcome = settleOutcome(second)
  const thirdOutcome = settleOutcome(third)
  assert.deepEqual(mounted, ['first'])

  cancelArmed = true
  assert.throws(() => runtime.handleKey('y'), (error: unknown) => error === failure)
  assert.deepEqual(await firstOutcome, { kind: 'resolved', value: 'allowed-once' })
  assert.deepEqual(await secondOutcome, { kind: 'rejected', error: failure },
    'the approval promoted into the failing presentation must reject, not leak')
  assert.deepEqual(mounted, ['first', 'third'],
    'after the rollback the next queued approval is presented normally')
  assert.equal(runtime.isActive(), true)
  assert.ok(resumed.includes('second'), 'the failed approval resumes the suspension it owned')

  runtime.handleKey('n')
  assert.deepEqual(await thirdOutcome, { kind: 'resolved', value: 'rejected' })
  assert.equal(runtime.isActive(), false)
})

test('a throwing save-location dispose during approval preemption releases the approval stage and restores the suspended overlay', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  let focusCount = 0
  let blurCount = 0
  app.showAdvancedInteractiveOverlay({
    render: () => ({ kind: 'text', spans: [{ text: 'suspended-overlay' }] }),
    handleInput: () => false,
    onFocus: () => { focusCount += 1 },
    onBlur: () => { blurCount += 1 },
    dispose: () => {},
  })
  await vt.waitForRender()
  assert.equal(focusCount, 1, 'the overlay owns the keyboard first')

  const save = app.askSaveLocation(
    { title: 'Save session archive', filename: 'dsh-session-abc.zip', initialDirectory: './' },
    SAVE_DEPS,
  )
  await vt.waitForRender()
  assert.equal(blurCount, 1, 'the save prompt suspends the overlay')
  const failure = new Error('save location prompt dispose failed during approval preemption')
  vi.spyOn(SaveLocationPrompt.prototype, 'dispose').mockImplementation(() => {
    throw failure
  })
  try {
    const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'preempt the save location' })
    const approvalOutcome = settleOutcome(approval)
    const saveOutcome = settleOutcome(save)
    assert.deepEqual(await saveOutcome, { kind: 'resolved', value: { kind: 'cancelled' } })
    assert.deepEqual(await approvalOutcome, { kind: 'rejected', error: failure })

    await vt.waitForRender()
    assert.equal(app.approvalFrameForTest(), undefined, 'no half-presented approval frame remains')
    assert.equal(app.focusSeatForTest(), 'overlay', 'the live focused seat matches the restored overlay')
    assert.equal(focusCount, 2, 'the suspended overlay is restored and re-focused exactly once')
    assert.ok(vt.getViewport().some(line => line.includes('suspended-overlay')),
      `the restored overlay must be painted:\n${vt.getViewport().join('\n')}`)

    // The released stage accepts the next approval: no ghost owner swallows it.
    const next = app.showApprovalPrompt({ toolName: 'fs', reason: 'next after rollback' })
    await vt.waitForRender()
    assert.ok(vt.getViewport().some(line => line.includes('next after rollback')),
      `the next approval must mount:\n${vt.getViewport().join('\n')}`)
    vt.sendInput('n')
    assert.equal(await next, 'rejected')
  } finally {
    vi.restoreAllMocks()
  }
})

/* TERMINAL fail-closed case — keep LAST in this file. */
test('a throwing approval presentation cleanup still settles the approval promise (fail-closed slot)', async () => {
  const app = startApp()
  const failure = new Error('approval cleanup failed')
  let armed = false
  // A REAL presentation cleanup step in the active-approval branch. It must not
  // fire during the MOUNT (showNextApproval also calls it), so it is armed only
  // after the approval is active; then exactly one settlement call throws.
  vi.spyOn(app as unknown as { clearFullscreenPointerGestures(): void }, 'clearFullscreenPointerGestures').mockImplementation(() => {
    if (!armed) return
    armed = false
    throw failure
  })

  const decision = app.showApprovalPrompt({ toolName: 'bash', reason: 'probe' })
  armed = true
  // Final disposal settles the active approval; the cleanup throw surfaces
  // from app.dispose(), but the promise must still settle cancelled.
  assert.throws(() => app.dispose(), (error: unknown) => error === failure)
  assert.deepEqual(await settleOutcome(decision), { kind: 'resolved', value: 'cancelled' },
    'the approval promise settles cancelled exactly once')
  assert.equal(liveTuiCountForTest(), 1,
    'fail-closed: the failed final TuiApp dispose keeps the process slot claimed')

  vi.restoreAllMocks()
})
