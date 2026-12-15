/** Native mounted PiTui recall adapter journeys over the injected process recall memory. */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { getKeybindings } from '@xmoon76/pi-tui'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { createInputMemoryRecall, type InputRecallScope } from '../../src/client/history/memory-recall.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function scopeOf(sessionId: string): InputRecallScope {
  return { carrier: { connection: {}, binding: {} }, sessionId }
}

function startApp(): {
  vt: VirtualTerminal
  app: TuiApp
  recall: ReturnType<typeof createInputMemoryRecall>
  seed: (entries: readonly string[], sessionId?: string) => void
  switchScope: (sessionId: string) => void
  submitted: string[]
} {
  const vt = new VirtualTerminal(80, 24)
  const recall = createInputMemoryRecall()
  let currentSessionId = 'session-a'
  recall.bindScope(scopeOf(currentSessionId))
  let seedSeq = 0
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => { submitted.push(text) },
    onExit: () => {},
  }, { inputRecall: recall })
  app.start()
  startedApps.add(app)
  return {
    vt,
    app,
    recall,
    submitted,
    seed(entries, sessionId = currentSessionId) {
      recall.applySeed(
        entries.map((text, index) => ({ messageId: `seed-${++seedSeq}-${index}`, text })),
        sessionId,
      )
      app.reseedInputRecall()
    },
    switchScope(sessionId) {
      currentSessionId = sessionId
      recall.bindScope(scopeOf(sessionId))
      app.resetInputRecallScope()
    },
  }
}

test('a recall root scope change clears the PiTui mirror and seeds only the new scope', async () => {
  const { vt, app, seed, switchScope } = startApp()
  seed(['old cmd', 'older cmd'])
  assert.deepEqual([...app.getInputHistory()], ['old cmd', 'older cmd'])
  await vt.waitForRender()
  switchScope('session-b')
  await vt.waitForRender()
  assert.deepEqual(app.getInputHistory(), [], 'the outgoing scope projection is gone immediately')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'the outgoing scope row is never recalled')
  seed(['new cmd'])
  await vt.waitForRender()
  assert.deepEqual(app.getInputHistory(), ['new cmd'], 'the new scope projects only its own rows')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'new cmd', 'the new scope row is recallable')
  app.stop()
})

test('a seeded recall projection drives PiTui ↑/↓ browsing and restores the draft without submitting', async () => {
  const { vt, app, seed, submitted } = startApp()
  seed(['newest row', 'older row'])
  await vt.waitForRender()
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'newest row', 'the first ↑ recalls the newest row')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'older row', 'the second ↑ walks older')
  vt.sendInput('\x1b[B')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'leaving the browse restores the empty draft')
  assert.deepEqual(submitted, [], 'browsing and restoring never submit')
  app.stop()
})

test('an owner publication retires the open PiTui browse and never restores it into the new scope', async () => {
  const { vt, app, seed, switchScope } = startApp()
  seed(['A old prompt'])
  await vt.waitForRender()
  app.setDraft('my draft')
  await vt.waitForRender()
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'A old prompt', 'the browse replaced the draft with A\'s row')
  switchScope('session-b')
  seed(['B new prompt'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'A old prompt', 'the publication never restores the outgoing browse draft')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'B new prompt', 'only the new scope row is recallable')
  app.stop()
})

test('an async recall reseed restores the PiTui draft abandoned to ↑ browse', async () => {
  const { vt, app, seed } = startApp()
  seed(['old row'])
  app.setDraft('my draft')
  await vt.waitForRender()
  vt.sendInput('\x1b[H') // Home: the first ↑ from column 0 enters the browse
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'old row', 'the browse really replaced the draft with the recalled row')
  seed(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'my draft', 'the async reseed restores the abandoned draft')
  assert.deepEqual(app.getInputHistory(), ['new row'], 'and commits the new projection')
  app.stop()
})

test('a PiTui edit that happens to equal another history row is never overwritten by a reseed', async () => {
  const { vt, app, seed } = startApp()
  seed(['abc', 'abcd'])
  app.setDraft('mine')
  await vt.waitForRender()
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abc', 'the browse replaced the draft with the newest row')
  vt.sendInput('\x1b[F') // End: edit the recalled row itself
  await vt.waitForRender()
  vt.sendInput('d')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abcd', 'the user now owns a real draft that happens to equal an older history row')
  seed(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abcd', 'the recall reseed keeps the REAL edited draft, never restores the stale bookmark')
  app.stop()
})

test('a PiTui prompt draft survives a browse across a shell row and an async reseed', async () => {
  const { vt, app, seed } = startApp()
  const editor = (app as unknown as { editor: { getInputMode(): string } }).editor
  seed(['!echo shell', 'plain row'])
  app.setDraft('my prompt')
  await vt.waitForRender()
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '!echo shell', 'the shell row is recalled')
  assert.equal(editor.getInputMode(), 'shell-context', 'the recalled row switched the real input mode')
  seed(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'my prompt', 'the original prompt draft is restored')
  assert.equal(editor.getInputMode(), 'prompt', 'the original prompt mode is restored, not the shell row mode')
  app.stop()
})

test('a PiTui edit after a recall in the same turn never leaves a restore bookmark', async () => {
  const { vt, app, seed } = startApp()
  seed(['abc'])
  app.setDraft('mine')
  await vt.waitForRender()
  const editor = (app as unknown as {
    editor: {
      setCursor(cursor: { line: number; col: number }): void
      handleInput(data: string): unknown
    }
  }).editor
  editor.setCursor({ line: 0, col: 0 })
  // The REAL StdinBuffer splits ONE raw stdin chunk into two synchronous
  // editor input events: ↑ recalls `abc`, then `d` edits, same JS turn.
  const { StdinBuffer } = await import('@xmoon76/pi-tui')
  const buffer = new StdinBuffer({ timeout: 5, escapeTimeout: 5 })
  buffer.on('data', sequence => editor.handleInput(sequence))
  buffer.process('\x1b[Ad')
  buffer.removeAllListeners()
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'dabc', 'the same-turn edit is the real draft')
  seed(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'dabc', 'the recall reseed never restores a stale browse bookmark over it')
  app.stop()
})

test('a pointer exit from PiTui history browse retires the bookmark', async () => {
  const { vt, app, seed } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  seed(['row one'])
  app.setDraft('my draft')
  await vt.waitForRender()
  const editor = (app as unknown as { editor: { getCursor(): { line: number; col: number } } }).editor
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'row one', 'the browse row is active')
  const beforeClick = editor.getCursor()
  const viewport = vt.getViewport()
  const row = viewport.findIndex(line => line.includes('row one'))
  assert.ok(row >= 0, `the recalled row must be painted before the pointer probe:\n${viewport.join('\n')}`)
  const column = viewport[row]!.indexOf('row one') + 3
  const sendMouse = (kind: 'press' | 'release'): void => {
    vt.sendInput(`\x1b[<0;${column + 1};${row + 1}${kind === 'press' ? 'M' : 'm'}`)
  }
  sendMouse('press')
  await vt.waitForRender()
  sendMouse('release')
  await vt.waitForRender()
  const afterClick = editor.getCursor()
  assert.notDeepEqual(afterClick, beforeClick, 'the pointer really moved the caret and left browse')
  seed(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'row one', 'the clicked recalled row is not replaced by the pre-browse draft')
  assert.deepEqual(editor.getCursor(), afterClick, 'the clicked caret survives the recall reseed')
  app.stop()
})

test('a large-paste registry entry survives a PiTui browse recall reseed', async () => {
  const { vt, app, seed } = startApp()
  seed(['old row'])
  const body = Array.from({ length: 40 }, (_, index) => `pasted line ${index}`).join('\n')
  vt.sendInput(`before ${'\x1b[200~'}${body}${'\x1b[201~'} after`)
  await vt.waitForRender()
  const editor = (app as unknown as { editor: { getCursor(): { line: number; col: number } } }).editor
  const document = app.seatTextForTest()
  const expanded = app.getDraft()
  assert.match(document, /\[paste #1 \+40 lines\]/, 'the raw document carries the registry marker')
  assert.ok(expanded.includes('pasted line 39'), 'the production wire draft expands the payload')
  assert.ok(!expanded.includes('[paste #'), 'the wire draft never carries registry-bound marker text')
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  const cursorAtBrowse = editor.getCursor()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  const holder = (app as unknown as { editorSeatHolder: { notifyChanged(): void } }).editorSeatHolder
  const originalNotify = holder.notifyChanged.bind(holder)
  let notifications = 0
  holder.notifyChanged = () => { notifications += 1; originalNotify() }
  seed(['new row'])
  await vt.waitForRender()
  assert.ok(notifications > 0, 'the restored draft is published through the host onChange/seat notification channel')
  assert.equal(app.seatTextForTest(), document, 'the marker document survives the recall reseed byte for byte')
  assert.equal(app.getDraft(), expanded, 'the paste registry still resolves to the full payload')
  assert.deepEqual(editor.getCursor(), cursorAtBrowse, 'the browse-entry caret survives the reseed')
  app.stop()
})

test('a no-op history-next gesture never creates a PiTui browse bookmark', async () => {
  const keybindings = getKeybindings()
  const previousBindings = keybindings.getUserBindings()
  keybindings.setUserBindings({ ...previousBindings, 'tui.editor.historyNext': 'ctrl+n' })
  const { vt, app, seed } = startApp()
  try {
    seed(['old row'])
    app.setDraft('my draft')
    await vt.waitForRender()
    const editor = (app as unknown as { editor: { getCursor(): { line: number; col: number } } }).editor
    vt.sendInput('\x1b[H') // caret at the start
    await vt.waitForRender()
    vt.sendInput('\x0e') // configured history-next at the bottom: a real no-op
    await vt.waitForRender()
    vt.sendInput('\x1b[C') // move the caret without editing the text
    await vt.waitForRender()
    const beforeReseed = { text: app.getDraft(), cursor: editor.getCursor() }
    assert.notDeepEqual(beforeReseed.cursor, { line: 0, col: 0 }, 'the caret really moved after the no-op browse gesture')
    seed(['new row'])
    await vt.waitForRender()
    assert.equal(app.getDraft(), beforeReseed.text, 'the no-op gesture never replaces the current draft')
    assert.deepEqual(editor.getCursor(), beforeReseed.cursor, 'the no-op gesture never restores a stale caret')
  } finally {
    app.stop()
    keybindings.setUserBindings(previousBindings)
  }
})
