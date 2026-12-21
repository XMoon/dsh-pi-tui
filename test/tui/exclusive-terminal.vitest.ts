import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { TuiApp, type OwnedRunner, type TuiAppEvents } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'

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
  const events: TuiAppEvents = options.openExternalEditor === undefined
    ? base
    : { ...base, openExternalEditor: options.openExternalEditor }
  const app = new TuiApp(vt, events, {
    displayState: { preset: 'full' },
    ...(options.restoreTerminalTitle === undefined ? {} : { restoreTerminalTitle: options.restoreTerminalTitle }),
  })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

test('runExclusiveTerminal and $EDITOR are mutually exclusive and preserve the draft round-trip', async () => {
  const gate = deferred<string>()
  let opens = 0
  let titleRestores = 0
  const { vt, app } = mount({
    openExternalEditor: () => {
      opens += 1
      return gate.promise
    },
    restoreTerminalTitle: () => { titleRestores += 1 },
  })
  app.setDraft('hello')
  const focusWritesBefore = vt.writes.filter(write => write.includes('\x1b[?1004h')).length
  const editing = app.launchExternalEditor()
  await vi.waitFor(() => {
    assert.equal(opens, 1)
  })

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

  const hold = deferred<void>()
  let entered = false
  const attaching = app.runExclusiveTerminal(async () => {
    entered = true
    await hold.promise
    return 'attached'
  })
  await vi.waitFor(() => {
    assert.equal(entered, true)
  })
  await app.launchExternalEditor()
  assert.equal(opens, 1, '$EDITOR is refused while a terminal attach owns the terminal')
  hold.resolve()
  assert.deepEqual(await attaching, { ok: true, value: 'attached' })
  await vt.waitForRender()
  assert.equal(titleRestores, 2, 'the surface title is restored after an attach handoff')
  app.setDraft('')
  vt.sendInput('ok')
  assert.equal(app.getDraft(), 'ok', 'the surface is live again after the exclusive terminal returns')
})
