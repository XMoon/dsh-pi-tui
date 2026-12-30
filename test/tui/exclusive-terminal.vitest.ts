import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { TuiApp, type OwnedRunner, type TuiAppEvents } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import { DISABLE_FOCUS_REPORTING, ENABLE_FOCUS_REPORTING } from '../../src/tui/notification/terminal-focus.ts'

const startedApps = new Set<TuiApp>()
afterEach(() => {
  for (const app of [...startedApps]) {
    startedApps.delete(app)
    if (app.isDisposed()) continue
    try { app.dispose() } catch {}
  }
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mount(options: {
  readonly openExternalEditor?: (draft: string) => Promise<string>
  readonly restoreTerminalTitle?: () => void
  readonly onTerminalOwnership?: (owned: boolean) => void
  readonly onFullscreenChange?: (enabled: boolean) => void
} = {}) {
  const vt = new VirtualTerminal(100, 30)
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const owned: OwnedRunner = (label, task, settle) => {
    runOwned(label, task, { ...settle, diag })
  }
  const base = {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: owned,
  }
  const events: TuiAppEvents = {
    ...base,
    ...(options.openExternalEditor === undefined ? {} : { openExternalEditor: options.openExternalEditor }),
    ...(options.onFullscreenChange === undefined ? {} : { onFullscreenChange: options.onFullscreenChange }),
  }
  const app = new TuiApp(vt, events, {
    displayState: { preset: 'full' },
    ...(options.restoreTerminalTitle === undefined ? {} : { restoreTerminalTitle: options.restoreTerminalTitle }),
    ...(options.onTerminalOwnership === undefined ? {} : { onTerminalOwnership: options.onTerminalOwnership }),
  })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

test('runExclusiveTerminal and $EDITOR are mutually exclusive and preserve the draft round-trip', async () => {
  const gate = deferred<string>()
  let opens = 0
  let titleRestores = 0
  let focusDisabledBeforeEditor = false
  const { vt, app } = mount({
    openExternalEditor: () => {
      focusDisabledBeforeEditor = vt.writes.join('').includes(DISABLE_FOCUS_REPORTING)
      opens += 1
      return gate.promise
    },
    restoreTerminalTitle: () => { titleRestores += 1 },
  })
  app.setDraft('hello')
  const focusWritesBefore = vt.writes.filter(write => write.includes('\x1b[?1004h')).length
  let pending: Promise<unknown> | undefined
  let primaryFailed = false
  try {
    const editing = app.launchExternalEditor()
    pending = editing
    await vi.waitFor(() => {
      assert.equal(opens, 1)
    })
    assert.equal(focusDisabledBeforeEditor, true,
      'ordinary-screen focus reporting is disabled before the external editor runs')

    const rejected = await app.runExclusiveTerminal(async () => 'attached')
    assert.deepEqual(rejected, { ok: false }, 'attach is refused while $EDITOR owns the terminal')
    await app.launchExternalEditor()
    assert.equal(opens, 1, 'a second $EDITOR launch is refused while one is in flight')

    gate.resolve('hello edited')
    await editing
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'hello edited')
    assert.equal(titleRestores, 1, 'the surface title is restored after the editor handoff')
    assert.ok(vt.writes.filter(write => write.includes('\x1b[?1004h')).length > focusWritesBefore,
      'focus reporting is re-asserted after the exclusive terminal returns')
  } catch (error) {
    primaryFailed = true
    throw error
  } finally {
    gate.resolve('hello edited')
    if (pending !== undefined) {
      try {
        await pending
      } catch (error) {
        if (!primaryFailed) throw error
      }
    }
  }

  const hold = deferred<void>()
  let entered = false
  let attachPending: Promise<unknown> | undefined
  let attachFailed = false
  try {
    const attaching = app.runExclusiveTerminal(async () => {
      entered = true
      await hold.promise
      return 'attached'
    })
    attachPending = attaching
    await vi.waitFor(() => {
      assert.equal(entered, true)
    })
    await app.launchExternalEditor()
    assert.equal(opens, 1, '$EDITOR is refused while a terminal attach owns the terminal')
    hold.resolve()
    assert.deepEqual(await attaching, { ok: true, value: 'attached' })
    await vt.waitForRender()
    assert.equal(titleRestores, 2, 'the surface title is restored after an attach handoff')
  } catch (error) {
    attachFailed = true
    throw error
  } finally {
    hold.resolve()
    if (attachPending !== undefined) {
      try {
        await attachPending
      } catch (error) {
        if (!attachFailed) throw error
      }
    }
  }
  app.setDraft('')
  vt.sendInput('ok')
  assert.equal(app.getDraft(), 'ok', 'the surface is live again after the exclusive terminal returns')
})

test.each([false, true])('setFullscreen is refused during a held exclusive handoff (initial fullscreen=%s)', async (initialFullscreen) => {
  const fullscreenChanges: boolean[] = []
  const { vt, app } = mount({
    onFullscreenChange: (enabled) => { fullscreenChanges.push(enabled) },
  })
  if (initialFullscreen) {
    app.setFullscreen(true)
    await vt.waitForRender()
  }
  const changesBefore = fullscreenChanges.length
  const writesAtStart = vt.writes.length
  const hold = deferred<void>()
  let entered = false
  let pending: Promise<unknown> | undefined
  let primaryFailed = false
  const restores: Array<() => void> = []
  try {
    const operation = app.runExclusiveTerminal(async () => {
      entered = true
      await hold.promise
      return 'handoff'
    })
    pending = operation
    await vi.waitFor(() => { assert.equal(entered, true) })
    const handoffWrites = vt.writes.slice(writesAtStart).join('')
    assert.equal(
      (handoffWrites.match(/\x1b\[\?1004l/g) ?? []).length,
      1,
      'the handoff emits exactly one focus disable (ordinary direct or fullscreen mouse release)',
    )
    const writesBefore = vt.writes.length
    const cursorBefore = vt.cursorWrites.length
    const stop = vi.spyOn(vt, 'stop')
    restores.push(() => stop.mockRestore())
    const start = vi.spyOn(vt, 'start')
    restores.push(() => start.mockRestore())
    app.setFullscreen(!initialFullscreen)
    assert.equal(app.isFullscreen(), initialFullscreen, 'the handoff refuses the competing screen switch')
    assert.deepEqual(fullscreenChanges.slice(changesBefore), [], 'the refused switch emits no persistence callback')
    assert.equal(vt.writes.length, writesBefore, 'the refused switch emits no terminal writes')
    assert.equal(vt.cursorWrites.length, cursorBefore, 'the refused switch does not move the cursor')
    assert.equal(stop.mock.calls.length, 0, 'the refused switch does not stop a screen')
    assert.equal(start.mock.calls.length, 0, 'the refused switch does not start a screen')
    hold.resolve()
    assert.deepEqual(await operation, { ok: true, value: 'handoff' })
  } catch (error) {
    primaryFailed = true
    throw error
  } finally {
    try {
      hold.resolve()
      if (pending !== undefined) {
        try {
          await pending
        } catch (error) {
          if (!primaryFailed) throw error
        }
      }
    } finally {
      for (const restore of restores) restore()
    }
  }
  await vt.waitForRender()
  app.setFullscreen(!initialFullscreen)
  assert.equal(app.isFullscreen(), !initialFullscreen, 'an active screen switch works after the handoff settles')
  assert.deepEqual(fullscreenChanges.slice(changesBefore), [!initialFullscreen],
    'the post-settlement switch emits one persistence callback')
})

test('stopping while an exclusive handoff is held skips physical stops and never resumes or writes late', async () => {
  const hold = deferred<string>()
  let opens = 0
  const { vt, app } = mount({
    openExternalEditor: () => {
      opens += 1
      return hold.promise
    },
  })
  app.setDraft('before')
  let pending: Promise<unknown> | undefined
  let primaryFailed = false
  const restores: Array<() => void> = []
  try {
    const editing = app.launchExternalEditor()
    pending = editing
    assert.equal(opens, 1, 'the external editor callback is active')
    const writesBefore = vt.writes.length
    const cursorBefore = vt.cursorWrites.length
    const stop = vi.spyOn(vt, 'stop')
    restores.push(() => stop.mockRestore())
    const start = vi.spyOn(vt, 'start')
    restores.push(() => start.mockRestore())
    app.stop()
    assert.equal(stop.mock.calls.length, 0, 'stop skips the physical screen stop during the completed handoff')
    assert.equal(start.mock.calls.length, 0, 'stop never starts the screen')
    assert.equal(vt.writes.length, writesBefore, 'stop emits no terminal writes during the held handoff')
    assert.equal(vt.cursorWrites.length, cursorBefore, 'stop does not reset the cursor during the held handoff')
    hold.resolve('late edit')
    await editing
    assert.equal(start.mock.calls.length, 0, 'late completion never restarts a stopped surface')
    assert.equal(stop.mock.calls.length, 0, 'late completion never stops the screen again')
    assert.equal(vt.writes.length, writesBefore, 'late completion emits no terminal writes')
    assert.equal(vt.cursorWrites.length, cursorBefore, 'late completion moves no cursor')
    assert.equal(app.getDraft(), 'before', 'late editor write-back is refused after stop')
  } catch (error) {
    primaryFailed = true
    throw error
  } finally {
    try {
      hold.resolve('late edit')
      if (pending !== undefined) {
        try {
          await pending
        } catch (error) {
          if (!primaryFailed) throw error
        }
      }
    } finally {
      for (const restore of restores) restore()
    }
  }
})

test('an ownership(false) throw preserves the original error, compensates the live observer, and admits the next operation', async () => {
  let notifyCalls = 0
  let falseFailed = false
  let compensating = false
  const { vt, app } = mount({
    onTerminalOwnership: (owned) => {
      notifyCalls += 1
      if (!owned && !falseFailed) {
        falseFailed = true
        compensating = true
        throw new Error('ownership false failed')
      }
      if (owned && compensating) {
        compensating = false
        throw new Error('compensation failed')
      }
    },
  })
  const stop = vi.spyOn(vt, 'stop')
  const start = vi.spyOn(vt, 'start')
  let runs = 0
  try {
    await assert.rejects(
      app.runExclusiveTerminal(async () => { runs += 1; return 'first' }),
      /ownership false failed/,
    )
    assert.equal(runs, 0, 'no physical suspend or external run starts after the notification throw')
    assert.equal(stop.mock.calls.length, 0, 'no physical screen stop is attempted')
    assert.equal(start.mock.calls.length, 0, 'no resume/start rollback is attempted')
    assert.equal(notifyCalls, 3, 'initial true, failing false, and best-effort true compensation ran')
  } finally {
    stop.mockRestore()
    start.mockRestore()
  }
  const outcome = await app.runExclusiveTerminal(async () => { runs += 1; return 'second' })
  assert.deepEqual(outcome, { ok: true, value: 'second' })
  assert.equal(runs, 1)
  await vt.waitForRender()
})

test.each(['stop', 'dispose'] as const)('ownership(false) synchronously calling %s aborts before the external run without resuming', async (mode) => {
  let appRef: TuiApp | undefined
  let triggered = false
  const { vt, app } = mount({
    onTerminalOwnership: (owned) => {
      if (owned || triggered) return
      triggered = true
      if (mode === 'stop') appRef!.stop()
      else appRef!.dispose()
    },
  })
  appRef = app
  const start = vi.spyOn(vt, 'start')
  let runs = 0
  try {
    const outcome = await app.runExclusiveTerminal(async () => { runs += 1; return 'unexpected' })
    assert.deepEqual(outcome, { ok: false })
    assert.equal(runs, 0, 'the external callback never runs')
    assert.equal(triggered, true)
    assert.equal(start.mock.calls.length, 0, 'no late resume/start occurs')
    if (mode === 'dispose') assert.equal(app.isDisposed(), true)
  } finally {
    start.mockRestore()
  }
})

test('a physical suspend failure rolls back once, propagates the primary error, and admits the next operation', async () => {
  const { vt, app } = mount()
  const stop = vi.spyOn(vt, 'stop').mockImplementationOnce(() => {
    throw new Error('physical suspend failed')
  })
  const start = vi.spyOn(vt, 'start')
  let runs = 0
  try {
    await assert.rejects(
      app.runExclusiveTerminal(async () => { runs += 1; return 'first' }),
      /physical suspend failed/,
    )
    stop.mockRestore()
    assert.equal(runs, 0, 'the external callback never starts after a failed suspend')
    assert.equal(start.mock.calls.length, 1, 'best-effort live recovery restarts the screen once')
    const outcome = await app.runExclusiveTerminal(async () => { runs += 1; return 'second' })
    assert.deepEqual(outcome, { ok: true, value: 'second' })
    assert.equal(runs, 1)
    assert.equal(start.mock.calls.length, 2, 'the next operation suspends and resumes normally')
  } finally {
    stop.mockRestore()
    start.mockRestore()
  }
})

test('resume restores scheme/focus before ownership callback and a throwing ownership(true) prevents title without stranding the surface', async () => {
  let activeVt: VirtualTerminal | undefined
  let trueCount = 0
  let callbackWritesAtResume = ''
  const callbackObservations: string[] = []
  let titleRestores = 0
  const { vt, app } = mount({
    onTerminalOwnership: (owned) => {
      if (!owned) return
      trueCount += 1
      if (trueCount === 1 || activeVt === undefined) return
      callbackWritesAtResume = activeVt.writes.join('')
      callbackObservations.push('ownership-true')
      if (trueCount === 2) throw new Error('ownership true failed')
    },
    restoreTerminalTitle: () => {
      callbackObservations.push('title')
      titleRestores += 1
    },
  })
  activeVt = vt
  app.trackTerminalTheme(true)
  let runs = 0
  await assert.rejects(
    app.runExclusiveTerminal(async () => { runs += 1; return 'first' }),
    /ownership true failed/,
  )
  assert.equal(runs, 1, 'the external run completed before the recovery observer threw')
  assert.equal(trueCount, 2)
  assert.ok(callbackWritesAtResume.includes(ENABLE_FOCUS_REPORTING),
    'focus reporting is re-enabled before the synchronous ownership callback')
  const schemeOn = callbackWritesAtResume.lastIndexOf('\x1b[?2031h')
  const schemeOff = callbackWritesAtResume.lastIndexOf('\x1b[?2031l')
  assert.ok(schemeOn > schemeOff, 'Mode 2031 is re-enabled before the synchronous ownership callback')
  assert.equal(titleRestores, 0, 'a throwing ownership callback never restores the title')
  assert.deepEqual(callbackObservations, ['ownership-true'])

  const outcome = await app.runExclusiveTerminal(async () => { runs += 1; return 'second' })
  assert.deepEqual(outcome, { ok: true, value: 'second' })
  assert.equal(runs, 2)
  assert.equal(titleRestores, 1, 'the next live recovery restores the title once')
  assert.deepEqual(callbackObservations, ['ownership-true', 'ownership-true', 'title'])
  await vt.waitForRender()
})

test.each(['stop', 'dispose'] as const)('ownership(true) synchronously calling %s skips the title and leaves no later restoration', async (mode) => {
  let appRef: TuiApp | undefined
  let trueCount = 0
  let triggered = false
  let titleRestores = 0
  const { vt, app } = mount({
    onTerminalOwnership: (owned) => {
      if (!owned) return
      trueCount += 1
      if (trueCount !== 2 || triggered) return
      triggered = true
      if (mode === 'stop') appRef!.stop()
      else appRef!.dispose()
    },
    restoreTerminalTitle: () => { titleRestores += 1 },
  })
  appRef = app
  const outcome = await app.runExclusiveTerminal(async () => 'done')
  assert.deepEqual(outcome, { ok: true, value: 'done' })
  assert.equal(triggered, true)
  assert.equal(titleRestores, 0, 'a surface stopped during ownership(true) never restores its title')
  await vt.waitForRender()
  assert.equal(titleRestores, 0, 'no later title restoration occurs')
})
