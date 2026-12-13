/** Native mounted PiTui recall adapter journeys. The shared scope kernel owns merge and cap algorithms. */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getKeybindings } from '@xmoon76/pi-tui'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { FileHistorySearchSource } from '../../src/client/history/search.ts'
import { historyFilePath } from '../../src/client/history/store.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function startApp(): {
  vt: VirtualTerminal
  app: TuiApp
  submitted: string[]
  /** Settle the submission at `index` (the order it was submitted in), with
   *  the occurrence token THAT submission carried. */
  settleAt: (index: number, owner: string | undefined, outcome: 'written' | 'skipped') => void
} {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  const tokens: (number | undefined)[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text, _request, scopeToken) => {
      submitted.push(text)
      tokens.push(scopeToken)
    },
    onExit: () => {},
  })
  app.start()
  startedApps.add(app)
  return {
    vt,
    app,
    submitted,
    settleAt: (index, owner, outcome) => {
      const token = tokens[index]
      app.settleScopeInput({
        ...(token === undefined ? {} : { token }),
        owner,
        outcome,
        text: submitted[index]!,
        ...(outcome === 'written' ? { writeId: `w-${index}` } : {}),
      })
    },
  }
}

test('resetInputHistory replaces the recall history wholesale (session switch)', async () => {
  const { vt, app } = startApp()
  app.seedInputHistory(['old cmd', 'older cmd'])
  app.resetInputHistory(['new cmd'])
  await vt.waitForRender()
  assert.deepEqual(app.getInputHistory(), ['new cmd'], 'the persistence mirror must be replaced')
  // ↑ in the EMPTY editor recalls the NEW workspace's entry, never the old one.
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'new cmd', 'the OLD workspace entry must not be recalled')
  // An empty reset clears the mirror, and a later seed recalls ONLY the new
  // entries (nothing of the old workspace survives).
  app.resetInputHistory([])
  assert.deepEqual(app.getInputHistory(), [], 'cleared mirror must be empty')
  app.resetInputHistory(['fresh cmd'])
  await vt.waitForRender()
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'fresh cmd', 'only the newest workspace entries must be recallable')
  app.stop()
})

/** Type into the editor and press Enter through the REAL submit entry. */
async function submitThroughEditor(app: TuiApp, vt: VirtualTerminal, text: string): Promise<void> {
  app.setDraft('')
  vt.sendInput(text)
  vt.sendInput('\r')
  await vt.waitForRender()
}

test('the cold cross-cwd session seed drives real PiTui ↑/↓ recall', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pi-tui-app-cross-cwd-')
  // The same Session in two cwd files; the OTHER cwd row is newer.
  const other = historyFilePath(home, '/other-workspace')
  await mkdir(join(home, 'user-history'), { recursive: true })
  await writeFile(other, JSON.stringify({ v: 2, content: 'cross cwd newest', cwd: '/other-workspace', ts: 2_000, sessionId: 'ses_a', writeId: 'w1' }) + '\n', 'utf8')
  const current = historyFilePath(home, '/current-workspace')
  await writeFile(current, JSON.stringify({ v: 2, content: 'current cwd older', cwd: '/current-workspace', ts: 1_000, sessionId: 'ses_a' }) + '\n', 'utf8')
  const seed = await new FileHistorySearchSource({ dshHome: home }).readSessionRecall('ses_a')
  assert.deepEqual(seed.entries, ['cross cwd newest', 'current cwd older'])
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(seed.entries, 'ses_a', seed.writeIds)
  await vt.waitForRender()
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'cross cwd newest', 'the first ↑ recalls the cross-cwd newest row')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'current cwd older', 'the second ↑ walks to the older row')
  vt.sendInput('\x1b[B')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'leaving the browse restores the empty draft')
  assert.deepEqual(submitted, [], 'browsing and restoring never submit')
  app.stop()
})

test('an async recall reseed restores the PiTui draft abandoned to ↑ browse', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['old row'])
  app.setDraft('my draft')
  await vt.waitForRender()
  vt.sendInput('\x1b[H') // Home: the first ↑ from column 0 enters the browse
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'old row', 'the browse really replaced the draft with the recalled row')
  // The cold cross-cwd seed lands while the browse is open: the user's own
  // draft/caret must come back, not silently disappear with the bookmark.
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'my draft', 'the async reseed restores the abandoned draft')
  assert.deepEqual(app.getInputHistory(), ['new row'], 'and commits the new projection')
  app.stop()
})

test('a PiTui edit that happens to equal another history row is never overwritten by a reseed', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['abc', 'abcd'])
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
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'abcd', 'the cold seed keeps the REAL edited draft, never restores the stale bookmark')
  app.stop()
})

test('a PiTui prompt draft survives a browse across a shell row and an async reseed', async () => {
  const { vt, app } = startApp()
  const editor = (app as unknown as { editor: { getInputMode(): string } }).editor
  app.resetInputHistory(['!echo shell', 'plain row'])
  app.setDraft('my prompt')
  await vt.waitForRender()
  vt.sendInput('\x1b[H')
  await vt.waitForRender()
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '!echo shell', 'the shell row is recalled')
  assert.equal(editor.getInputMode(), 'shell-context', 'the recalled row switched the real input mode')
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'my prompt', 'the original prompt draft is restored')
  assert.equal(editor.getInputMode(), 'prompt', 'the original prompt mode is restored, not the shell row mode')
  app.stop()
})

test('a PiTui edit after a recall in the same turn never leaves a restore bookmark', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['abc'])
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
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'dabc', 'the cold seed never restores a stale browse bookmark over it')
  app.stop()
})

test('a pointer exit from PiTui history browse retires the bookmark', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  await vt.waitForRender()
  app.resetInputHistory(['row one'])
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
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'row one', 'the clicked recalled row is not replaced by the pre-browse draft')
  assert.deepEqual(editor.getCursor(), afterClick, 'the clicked caret survives the reseed')
  app.stop()
})

test('a large-paste registry entry survives a PiTui browse reseed', async () => {
  const { vt, app } = startApp()
  app.resetInputHistory(['old row'])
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
  app.resetInputHistory(['new row'])
  await vt.waitForRender()
  assert.ok(notifications > 0, 'the restored draft is published through the host onChange/seat notification channel')
  assert.equal(app.seatTextForTest(), document, 'the marker document survives the browse reseed byte for byte')
  assert.equal(app.getDraft(), expanded, 'the paste registry still resolves to the full payload')
  assert.deepEqual(editor.getCursor(), cursorAtBrowse, 'the browse-entry caret survives the reseed')
  app.stop()
})

test('a no-op history-next gesture never creates a PiTui browse bookmark', async () => {
  const keybindings = getKeybindings()
  const previousBindings = keybindings.getUserBindings()
  keybindings.setUserBindings({ ...previousBindings, 'tui.editor.historyNext': 'ctrl+n' })
  const { vt, app } = startApp()
  try {
    app.resetInputHistory(['old row'])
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
    app.resetInputHistory(['new row'])
    await vt.waitForRender()
    assert.equal(app.getDraft(), beforeReseed.text, 'the no-op gesture never replaces the current draft')
    assert.deepEqual(editor.getCursor(), beforeReseed.cursor, 'the no-op gesture never restores a stale caret')
  } finally {
    app.stop()
    keybindings.setUserBindings(previousBindings)
  }
})

test('the recall scope reconciles written, skipped and pending occurrences in the append order', async () => {
  const { vt, app, submitted, settleAt } = startApp()
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  // A hydration commit for a real Session closes the sessionless pool.
  app.resetInputHistory(['a old row'], 'session-a')
  // A replacement owner publishes: the scope takes the new owner.
  app.beginInputHistoryScope('session-b')
  await submit('a')
  await submit('b')
  await submit('c')
  assert.deepEqual(submitted, ['a', 'b', 'c'])
  // The outgoing Session's rows are gone as soon as the new owner was published:
  // its hydration has not committed yet, and ↑ must never recall Session A here.
  assert.deepEqual(app.getInputHistory(), ['c', 'b', 'a'])
  // The write owner reports `a` SKIPPED (the CWD-level policy) and `b` WRITTEN,
  // in append order; `c` is still unsettled. The reseed keeps the append order
  // for the rows (`b`) and places the skipped `a` where its settlement sits,
  // with the unsettled `c` at its own rank in the scope's submission order.
  settleAt(0, 'session-b', 'skipped')
  settleAt(1, 'session-b', 'written')
  app.resetInputHistory(['b'], 'session-b', ['w-1'])
  assert.deepEqual(app.getInputHistory(), ['c', 'b', 'a'],
    'skipped/written/unsettled occurrences interleave in submission order, never reordered')
  assert.equal(app.getInputHistory().filter(entry => entry === 'b').length, 1, 'exactly one b occurrence')
  // The window is closed: ordinary submissions and ↑ use the plain path again.
  await submit('settled entry')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'settled entry', '↑ recalls the settled submission')
  // A NEWER owner publishes before this scope's hydration ever committed: the
  // replaced scope's occurrences never cross into it.
  app.beginInputHistoryScope('session-c')
  await submit('c transient')
  app.beginInputHistoryScope('session-d')
  app.resetInputHistory(['new owner row'], 'session-d')
  assert.deepEqual(app.getInputHistory(), ['new owner row'],
    'the replaced scope inherits nothing into the new owner')
  app.stop()
})

test('a skipped occurrence is placed by its settlement, not ahead of every row', async () => {
  // F2-R4 case 1: the only scope occurrence was SKIPPED and a later Ctrl+S steer
  // wrote a row. Its settlement precedes the steer's append, so the steer's row
  // is NEWER and must come first (the old text walk inlined the skipped text at
  // the front and produced ['a','z']).
  const { vt, app, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'a')
  settleAt(0, 'session-b', 'skipped')
  // The steer has no occurrence token: its row is the other writer's.
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'z', writeId: 'w-z' })
  app.resetInputHistory(['z'], 'session-b', ['w-z'])
  assert.deepEqual(app.getInputHistory(), ['z', 'a'],
    'the skipped occurrence sits after the row appended later, at its settlement rank')
  app.stop()
})

test('repeated identical submissions settle by occurrence token, and keep their ranks', async () => {
  // F2-R4 case 2: a(skipped) → b(written) → a(written) → Ctrl+S z(written).
  // The token attributes each settlement to ITS occurrence, so the first `a`
  // stays skipped while the third one owns the appended row.
  const { vt, app, submitted, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('a')
  await submit('b')
  await submit('a')
  assert.deepEqual(submitted, ['a', 'b', 'a'])
  settleAt(0, 'session-b', 'skipped')      // the FIRST a is the one the policy skipped
  settleAt(1, 'session-b', 'written')      // b
  settleAt(2, 'session-b', 'written')      // the LATER a owns the appended row
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'z', writeId: 'w-z' })
  app.resetInputHistory(['z', 'a', 'b'], 'session-b', ['w-z', 'w-2', 'w-1'])
  assert.deepEqual(app.getInputHistory(), ['z', 'a', 'b', 'a'],
    'every occurrence survives with its own rank: both a occurrences, b and the steer row')
  app.stop()
})

test('a scope submission identical to the outgoing Session\'s newest row still survives the reseed', async () => {
  // The mirror keeps the outgoing Session's rows until the new owner's reseed,
  // so its head must not decide the OPEN scope's consecutive duplicate: B's
  // first input may legitimately repeat A's last one.
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(['same'], 'session-a')
  app.beginInputHistoryScope('session-b')
  await submitThroughEditor(app, vt, 'same')
  assert.deepEqual(submitted, ['same'])
  assert.deepEqual(app.getInputHistory(), ['same'], 'the text is already the mirror head')
  app.resetInputHistory([], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['same'],
    'the fresh Session\'s empty snapshot must not drop the accepted input')
  app.stop()
})

test('a same-Session earlier-window repeat block never consumes the open scope\'s own occurrences', async () => {
  // /resume back into a Session whose disk rows already end with the same block
  // the user submits again: the snapshot rows are EARLIER occurrences, and
  // nothing is settled in this window.
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(['old'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('a')
  await submit('b')
  await submit('c')
  assert.deepEqual(submitted, ['a', 'b', 'c'])
  app.resetInputHistory(['b', 'a'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['c', 'b', 'a', 'b', 'a'],
    'every occurrence survives: the three accepted submissions in front of the earlier-window rows')
  app.stop()
})

test('the sessionless pool covers a mounted surface whose owner hydration is still awaited', async () => {
  // No publication call at all: the pool scope is open from construction. A
  // mounted surface can accept input while the owner's hydration is still
  // awaited (the Remote startup resume's `remote.read`), and the reseed that
  // finally commits must adopt those entries instead of dropping them.
  const { vt, app, submitted } = startApp()
  await submitThroughEditor(app, vt, 'pool entry')
  assert.deepEqual(submitted, ['pool entry'])
  app.resetInputHistory(['resumed row'], 'resumed-session')
  assert.deepEqual(app.getInputHistory(), ['pool entry', 'resumed row'],
    'the resumed owner\'s reseed adopts the pool entry')
  app.stop()
})

test('a sessionless occurrence another owner wrote never re-enters the new Session', async () => {
  // F6: a deferred `/settings` writes a SESSIONLESS row. The occurrence IS settled,
  // but its row is not part of any Session's projection, so the reseed that
  // adopts the pool must not re-inline it.
  const { vt, app, submitted, settleAt } = startApp()
  await submitThroughEditor(app, vt, '/settings')          // the sessionless pool occurrence
  await submitThroughEditor(app, vt, 'first B prompt') // the occurrence that creates B
  assert.deepEqual(submitted, ['/settings', 'first B prompt'])
  settleAt(0, undefined, 'written')                    // the row is sessionless
  app.beginInputHistoryScope('B')                      // the pool is adopted by B
  app.resetInputHistory([], 'B')
  assert.deepEqual(app.getInputHistory(), ['first B prompt'],
    'a row written under another identity adds nothing to the new Session')
  app.stop()
})

test('an Enter accepted after another writer\'s row keeps its own occurrence and rank', async () => {
  // F7: a steer writes a row WITHOUT updating the scope, so a later identical
  // Enter is NOT a consecutive duplicate of the scope head — it is a real new
  // occurrence that must survive the reseed (the old head check dropped it).
  const { vt, app, submitted, settleAt } = startApp()
  app.resetInputHistory(['anchor'], 'session-a')
  app.beginInputHistoryScope('session-b')
  const submit = (text: string): Promise<void> => submitThroughEditor(app, vt, text)
  await submit('a')
  settleAt(0, 'session-b', 'skipped')
  app.settleScopeInput({ owner: 'session-b', outcome: 'written', text: 'b', writeId: 'w-b' })
  await submit('a')                                   // accepted, still unsettled
  assert.deepEqual(submitted, ['a', 'a'])
  app.resetInputHistory(['b'], 'session-b', ['w-b'])
  assert.deepEqual(app.getInputHistory(), ['a', 'b', 'a'],
    'the late occurrence keeps its own token and rank around the other writer\'s row')
  app.stop()
})

test('a published owner drops the outgoing Session recall before its hydration commits', async () => {
  // The transition window, measured from the SYNCHRONOUS publication: Session B is
  // current, its hydration is still pending, and ↑ must already be B's alone.
  const { vt, app } = startApp()
  app.resetInputHistory(['A old prompt'], 'session-a')
  app.beginInputHistoryScope('session-b')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.notEqual(app.getDraft(), 'A old prompt',
    'the outgoing Session must not be recallable once the new owner is published')
  // An input accepted for B is recalled even though hydration has not committed.
  await submitThroughEditor(app, vt, 'B new prompt')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'B new prompt', 'the accepted B input is recallable')
  app.resetInputHistory(['B persisted'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['B new prompt', 'B persisted'],
    'the commit keeps the new Session records AND the occurrence accepted before it landed')
  app.stop()
})

test('the first Session publication isolates the boot recall of the CWD history', async () => {
  // No Session yet: the boot recall holds the CWD history of earlier Sessions. The
  // FIRST publication must isolate it as well, while the occurrence it just
  // accepted stays recallable until hydration folds it.
  const { vt, app, submitted } = startApp()
  app.resetInputHistory(['old A prompt', 'older B prompt'])
  await submitThroughEditor(app, vt, 'first prompt')
  assert.deepEqual(submitted, ['first prompt'])
  app.beginInputHistoryScope('session-b')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'first prompt',
    'only the occurrence accepted for the new Session is recallable, not the CWD pool')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.notEqual(app.getDraft(), 'old A prompt', 'the boot recall is isolated at publication')
  app.resetInputHistory(['new row'], 'session-b')
  assert.deepEqual(app.getInputHistory(), ['first prompt', 'new row'],
    'hydration folds the snapshot under the accepted occurrence')
  app.stop()
})

test('the first publication never re-seeds an occurrence another identity already wrote', async () => {
  // A sessionless `/settings` (its row is written with `sessionId: undefined`) followed
  // by the prompt that creates Session B: the publication must NOT re-seed the
  // sessionless occurrence into B's temporary recall, while the accepted but still
  // unpersisted prompt stays.
  const { vt, app, submitted, settleAt } = startApp()
  await submitThroughEditor(app, vt, '/settings')
  await submitThroughEditor(app, vt, 'first prompt')
  assert.deepEqual(submitted, ['/settings', 'first prompt'])
  settleAt(0, undefined, 'written')       // /settings wrote a SESSIONLESS row
  app.beginInputHistoryScope('B')         // the boot recall is dropped, B published
  app.setDraft('')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'first prompt', 'the unpersisted B prompt is recallable')
  app.setDraft('')
  vt.sendInput('\x1b[A')
  vt.sendInput('\x1b[A')
  await vt.waitForRender()
  assert.notEqual(app.getDraft(), '/settings',
    'a sessionless occurrence already written under another identity is not re-seeded')
  app.resetInputHistory([], 'B')
  assert.deepEqual(app.getInputHistory(), ['first prompt'],
    'hydration keeps the B projection: the sessionless row adds nothing')
  app.stop()
})

test('a skipped sessionless occurrence is not re-seeded into the new Session either', async () => {
  // The sessionless identity decides cross-Session visibility, not whether a row
  // happened to be written: `/settings` skipped by the CWD-level dedupe is as foreign
  // as a written sessionless row, and must not appear in the new Session's recall
  // even before hydration replaces the mirror.
  const { vt, app, settleAt } = startApp()
  await submitThroughEditor(app, vt, '/settings')
  await submitThroughEditor(app, vt, 'first prompt')
  settleAt(0, undefined, 'skipped')    // a real skipped sessionless occurrence
  app.beginInputHistoryScope('B')
  assert.deepEqual(app.getInputHistory(), ['first prompt'],
    'only the occurrence this owner can still own is re-seeded')
  app.resetInputHistory([], 'B')
  assert.deepEqual(app.getInputHistory(), ['first prompt'],
    'hydration agrees with the publication: the sessionless occurrence adds nothing')
  app.stop()
})
