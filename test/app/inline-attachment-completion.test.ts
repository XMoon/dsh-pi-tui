/**
 * Image UX PR5 end-to-end: a REAL `TuiApp` + the REAL production command
 * registration (`registerTuiCommands` → `MentionProvider` → the shared
 * artifact intake → `DraftImageStore`/`DraftFileStore`) driven by real key
 * input.
 *
 * What this file exists to prove, and nothing it cannot:
 *  - typing `/image` mid-body opens the inline action rows, and accepting one
 *    continues into the existing Client-local path completion;
 *  - accepting a FILE stages the real bytes and replaces EXACTLY the inline
 *    fragment with the canonical placeholder in place — never submitting,
 *    queueing or steering;
 *  - a DIRECTORY only continues the completion (no store entry, no token);
 *  - one Undo restores the editable inline fragment;
 *  - a draft edited while the read is in flight is never overwritten;
 *  - the first line's leading command seat and the ordinary `@`/skill rows keep
 *    their behavior.
 *
 * The unit grammar is covered by inline-attachment-grammar.vitest.ts; the intake
 * itself (limits/errors/staleness) by image-command.test.ts.
 * @module @xmoon76/dsh-pi-tui/inline-attachment-completion.test
 */

import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { readImageFileUninjected, setImageReadForTest } from '../../src/client/media/image/intake.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { DirectCatalogPort } from '../../src/runtime/direct/catalog-direct.ts'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'
import { DirectHostFilePort } from '../../src/runtime/direct/host-file-direct.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import {
  createClientCommandRegistry,
  type ClientCommandExecution,
} from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import type { SeatEditor } from '../../src/tui/interaction/editor-seat-holder.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A 33-byte PNG (magic + IHDR) — enough for the real metadata parser. */
function pngBytes(width = 1, height = 1): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  const set32 = (offset: number, value: number): void => {
    bytes[offset] = (value >>> 24) & 0xff
    bytes[offset + 1] = (value >>> 16) & 0xff
    bytes[offset + 2] = (value >>> 8) & 0xff
    bytes[offset + 3] = value & 0xff
  }
  set32(16, width)
  set32(20, height)
  return bytes
}

function fakeCommands(): { commands: { register: (def: { name: string; handler?: unknown; description?: string; input?: { hint?: string } }) => () => void; list: () => { name: string; handler?: unknown; description?: string; input?: { hint?: string } }[] } } {
  const defs: { name: string; handler?: unknown; description?: string; input?: { hint?: string } }[] = []
  return {
    commands: {
      register: (def) => {
        defs.push(def)
        return () => {}
      },
      list: () => [...defs],
    },
  }
}

/** One recorded staging call on a REAL draft store (`add` return value). */
interface StagedRecord {
  readonly id: number
  readonly placeholder: string
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly imageStore: DraftImageStore
  readonly fileStore: DraftFileStore
  /** The absolute path of the fixture image (the `/`-prefixed-candidate case). */
  readonly absoluteImagePath: string
  /**
   * Resolves at the intake's NEXT real `isSessionScopeCurrent` call. The shared
   * intake asks the runner's real authority at the POST-READ fence (and again at
   * the notice gate), so awaiting this right after releasing a held read is the
   * authoritative "the fence ran and the whole synchronous commit segment —
   * stage, write, announce — settled" signal; needed to assert that a late write
   * or a late notice did NOT happen without guessing at a sleep.
   */
  postRead(): Promise<void>
  /**
   * Hold the REAL image read. The returned `release()` lets it proceed; the
   * gate resolves only after the intake actually entered the read, so a test
   * editing in between is genuinely racing an in-flight IO (not the acceptance
   * microtask).
   */
  holdImageRead(): { release: () => void; entered: Promise<void> }
  /** Submissions the REAL app owner observed (Enter, accelerated, steer). */
  submissions(): number
  /**
   * EVERY notice the REAL surface sink `TuiApp.notify` delivered, in call order
   * (recorded by a passthrough on the mounted app, never a replaced sink), so a
   * case can COUNT announcements instead of only checking that one appeared.
   */
  notices(): readonly { readonly message: string; readonly kind: 'info' | 'error' | undefined }[]
  /** The notices whose text is an intake success announcement. */
  attachedNotices(): readonly string[]
  /**
   * The app-side placeholder writes the live seat really performed (the ONE
   * `SeatEditor.replaceTextUndoable` seam `commitInlineAttachment` uses).
   */
  seatEdits(): readonly { readonly text: string; readonly cursor: number }[]
  /** Every `imageStore.add` / `fileStore.add` return, in staging order. */
  stagedImages(): readonly StagedRecord[]
  stagedFiles(): readonly StagedRecord[]
  /** Every `imageStore.remove` / `fileStore.remove` id, in removal order. */
  imageRemovals(): readonly number[]
  fileRemovals(): readonly number[]
  /** Run a LEADING command line through the REAL Client command registry. */
  runLeading(line: string): Promise<ClientCommandExecution | undefined>
  /** Take the seat's undoable-edit seam away — the exact state the app-side
   *  commit answers `false` for (`SeatEditor.replaceTextUndoable` is optional in
   *  production), with NO draft, cursor or edit-epoch change. */
  refuseSeatEdits(): void
  restoreSeatEdits(): void
  /** Move the Session OWNER (the scope generation the stub runner reports), so a
   *  scope captured before the move is stale exactly like a real /new or switch. */
  bumpSessionGeneration(): void
  /** Move the Session OWNER inside the next placeholder write: the write lands
   *  and the intake settles onto a surface that no longer has its owner. */
  moveSessionScopeOnNextWrite(): void
}

/** A workspace with one image, one plain file and one directory. */
function fixture(life: TestLifecycle): { root: string; image: string; plain: string } {
  const root = life.tempDir('dsh-inline-attach-')
  mkdirSync(join(root, 'pics'))
  writeFileSync(join(root, 'shot.png'), pngBytes())
  writeFileSync(join(root, 'notes.txt'), 'plain notes')
  writeFileSync(join(root, 'pics', 'deep.png'), pngBytes(3, 2))
  return { root, image: join(root, 'shot.png'), plain: join(root, 'notes.txt') }
}

function setup(
  life: TestLifecycle,
  options: {
    attachFileStore?: boolean
    onSubmitCapture?: (text: string) => void
    /** Extra workspace files, written BEFORE the app boots so the real path
     *  discovery sees them. */
    files?: readonly string[]
    /** Extra workspace directories (recursive), created before the app boots. */
    dirs?: readonly string[]
  } = {},
): Harness {
  const { root, image } = fixture(life)
  for (const name of options.dirs ?? []) mkdirSync(join(root, name), { recursive: true })
  for (const name of options.files ?? []) writeFileSync(join(root, name), pngBytes())
  // Resolves at the intake's NEXT real Session-currentness check. The shared
  // intake asks the runner's real authority at the post-read fence (BEFORE the
  // commit segment), so awaiting this after a held read is an authoritative
  // "the async intake reached the fence and the whole synchronous commit segment
  // ran" signal — never a guessed sleep.
  let pendingPostRead: ((() => void) | undefined) = undefined
  const markPostRead = (): void => {
    const resolve = pendingPostRead
    pendingPostRead = undefined
    resolve?.()
  }
  const postRead = (): Promise<void> => new Promise<void>(resolve => { pendingPostRead = resolve })
  // The UNINJECTED production read: the gate delegates to it, so the intake
  // keeps its real behavior (metadata parse, limits) instead of chaining onto
  // another test's seam.
  const realRead = readImageFileUninjected
  let gate: { entered: () => void; wait: Promise<void> } | undefined
  let releaseGate: (() => void) | undefined
  const holdImageRead = (): { release: () => void; entered: Promise<void> } => {
    let entered!: () => void
    const enteredPromise = new Promise<void>(resolve => { entered = resolve })
    let wait!: Promise<void>
    wait = new Promise<void>(resolve => { releaseGate = resolve })
    gate = { entered, wait }
    return { release: () => { releaseGate?.() }, entered: enteredPromise }
  }
  life.defer(() => {
    gate = undefined
    releaseGate?.()
    setImageReadForTest(undefined)
  })
  setImageReadForTest(async (rawPath, cwd, limits, cap) => {
    const held = gate
    if (held !== undefined) {
      // The intake has ENTERED the real read: the stale input arrives while
      // the IO is genuinely in flight, not before the acceptance microtask.
      held.entered()
      await held.wait
    }
    return realRead(rawPath, cwd, limits, cap)
  })
  const vt = new VirtualTerminal(100, 24)
  let submissions = 0
  const app = new TuiApp(vt, {
    onSubmit: (text) => { submissions += 1; options.onSubmitCapture?.(text) },
    onExit: () => {},
  })
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  // Record EVERY notice the real surface sink delivers. This patches the mounted
  // app's OWN `notify` (the sink both intake targets call), never a replacement
  // port, so a case can COUNT announcements instead of only checking that one
  // appeared. The original unbound function is called through the instance.
  const notices: { message: string; kind: 'info' | 'error' | undefined }[] = []
  const realNotify = app.notify
  app.notify = (text: string, kind?: 'info' | 'error') => {
    notices.push({ message: text, kind })
    realNotify.call(app, text, kind)
  }
  life.defer(() => {
    // Restore the prototype's own method identity (no shadow left behind).
    delete (app as unknown as { notify?: unknown }).notify
  })
  const imageStore = new DraftImageStore()
  const fileStore = new DraftFileStore()
  // Record the real stores' staging/removal calls (passthrough wrappers on the
  // mounted instances), so "the staged entry was rolled back" is a witnessed
  // mutation, not an inference from a final count.
  const stagedImages: StagedRecord[] = []
  const stagedFiles: StagedRecord[] = []
  const removedImages: number[] = []
  const removedFiles: number[] = []
  const realImageAdd = imageStore.add
  const realImageRemove = imageStore.remove
  const realFileAdd = fileStore.add
  const realFileRemove = fileStore.remove
  imageStore.add = (input) => {
    const staged = realImageAdd.call(imageStore, input)
    stagedImages.push({ id: staged.id, placeholder: staged.placeholder })
    return staged
  }
  imageStore.remove = (id) => {
    const removed = realImageRemove.call(imageStore, id)
    removedImages.push(id)
    return removed
  }
  fileStore.add = (input) => {
    const staged = realFileAdd.call(fileStore, input)
    stagedFiles.push({ id: staged.id, placeholder: staged.placeholder })
    return staged
  }
  fileStore.remove = (id) => {
    const removed = realFileRemove.call(fileStore, id)
    removedFiles.push(id)
    return removed
  }
  // The stub runner's live Session owner. A capture is stale after a bump
  // exactly like a real /new or switch (the REAL scope authority decides).
  let sessionGeneration = 0
  // The seat's ONE undoable edit seam, recorded and (on demand) refused. The
  // recorded call is the authoritative "the placeholder really landed" witness;
  // dropping the seam reproduces the exact production state where
  // `TuiApp.commitInlineAttachment` answers `false`.
  const seat: SeatEditor = app.seatEditorForTest()
  const realReplace = seat.replaceTextUndoable
  assert.ok(realReplace !== undefined, 'the mounted host seat exposes the undoable edit seam')
  const seatEdits: { text: string; cursor: number }[] = []
  let moveScopeOnWrite = false
  const replaceAndRecord: NonNullable<SeatEditor['replaceTextUndoable']> = (text, cursor) => {
    realReplace.call(seat, text, cursor)
    seatEdits.push({ text, cursor })
    if (moveScopeOnWrite) {
      moveScopeOnWrite = false
      sessionGeneration += 1
    }
  }
  seat.replaceTextUndoable = replaceAndRecord
  life.defer(() => { seat.replaceTextUndoable = realReplace })
  const clientCommands = createClientCommandRegistry(parseCommand)
  const ctx = new Context()
  const scopeFacts = sessionScopeFacts(() => undefined, () => sessionGeneration)
  const { commands } = fakeCommands()
  ctx.provide('commands', commands as never)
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
    ...scopeFacts,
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
    tuiSettings: undefined,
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
    clientCommands,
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
    cwd: root,
    // Wraps the REAL scope authority: the intake still decides exactly as
    // production does, and every call is a deterministic settlement signal.
    isSessionScopeCurrent: (scope) => {
      markPostRead()
      return scopeFacts.isSessionScopeCurrent(scope)
    },
    sessionCwd: () => root,
    imageStore,
    fileStore: options.attachFileStore === false ? undefined : fileStore,
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: (text) => app.insertIntoEditor(text),
    prepareDraftMessage: async (text) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: { target?: { id: string; header?: { cwd?: string } }; prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() }
    },
    currentPreset: () => undefined,
    pendingPreset: undefined,
    effectivePresetId: undefined,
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
    extensions: undefined,
    exit: () => {},
  }
  registerTuiCommandsWithDirectSeams(runner)
  return {
    vt,
    app,
    imageStore,
    fileStore,
    absoluteImagePath: image,
    submissions: () => submissions,
    postRead,
    // Consecutive holds share one gate; each test holds at most once.
    holdImageRead,
    notices: () => [...notices],
    attachedNotices: () => notices
      .filter(notice => notice.message.startsWith('attached ') && notice.message.endsWith(' — Enter to send'))
      .map(notice => notice.message),
    seatEdits: () => [...seatEdits],
    stagedImages: () => [...stagedImages],
    stagedFiles: () => [...stagedFiles],
    imageRemovals: () => [...removedImages],
    fileRemovals: () => [...removedFiles],
    runLeading: (line) => clientCommands.execute({ line, signal: new AbortController().signal }),
    refuseSeatEdits: () => { seat.replaceTextUndoable = undefined },
    restoreSeatEdits: () => { seat.replaceTextUndoable = replaceAndRecord },
    bumpSessionGeneration: () => { sessionGeneration += 1 },
    moveSessionScopeOnNextWrite: () => { moveScopeOnWrite = true },
  }
}

/** Poll the viewport until `needle` is painted (asserts on failure). */
async function waitForViewport(vt: VirtualTerminal, needle: string, label: string): Promise<string> {
  const deadline = Date.now() + 3000
  for (;;) {
    const view = vt.getViewport().join('\n')
    if (view.includes(needle)) return view
    if (Date.now() > deadline) assert.fail(`${label}: ${JSON.stringify(needle)} never appeared:\n${view}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Poll until `predicate` holds (asserts on failure with the raw draft). */
async function waitForDraft(app: TuiApp, predicate: (draft: string) => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    if (predicate(app.seatTextForTest())) return
    if (Date.now() > deadline) assert.fail(`${label}: draft stayed ${JSON.stringify(app.seatTextForTest())}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Wait until the dropdown paints `needle` for the CURRENT draft (a request
 *  round trip may still be in flight right after typing). */
async function waitForCandidate(vt: VirtualTerminal, app: TuiApp, needle: string, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    const view = vt.getViewport().join('\n')
    if (app.isShowingAutocompleteForTest() && view.includes(needle)) return
    if (Date.now() > deadline) {
      assert.fail(`${label}: candidate ${JSON.stringify(needle)} never appeared for ${JSON.stringify(app.seatTextForTest())}:\n${view}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The dropdown rows the CURRENT frame paints (the `→ ` row is the default
 *  selection). The menu paints one row per line between the editor box and the
 *  footer, so the rows are read off the painted viewport. */
function dropdownRows(vt: VirtualTerminal): { selected: string | undefined; rows: string[] } {
  const rows: string[] = []
  let selected: string | undefined
  for (const line of vt.getViewport()) {
    const match = /^\s{2}(→ | {2})(\S.*?)\s*$/.exec(line.replace(/\x1b\[[0-9;]*m/g, ''))
    if (match === null) continue
    const text = match[2]!
    rows.push(text)
    if (match[1]!.startsWith('→')) selected = text
  }
  return { selected, rows }
}

/** Wait until the dropdown's DEFAULT SELECTED row is `needle` (the ranking's
 *  top row — what a bare Enter/Tab accepts). */
async function waitForSelectedRow(vt: VirtualTerminal, app: TuiApp, needle: string, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    const { selected, rows } = dropdownRows(vt)
    // The FILTERED list is what matters: while the unfiltered cwd listing is
    // still painted, its own default selection may coincidentally be the same
    // row, and the request for the typed filter is still in flight.
    const unrelated = rows.filter(row => !row.startsWith(needle.replace(/\/$/, '')))
    if (app.isShowingAutocompleteForTest() && selected !== undefined && selected.includes(needle) && unrelated.length === 0) return
    if (Date.now() > deadline) {
      assert.fail(`${label}: expected the selected row to be ${JSON.stringify(needle)} for ${JSON.stringify(app.seatTextForTest())}, saw ${JSON.stringify(dropdownRows(vt))}:\n${vt.getViewport().join('\n')}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Wait until exactly ONE row is offered and it is `needle` — then the
 *  default selection is unambiguous and a single Enter/Tab accepts it. */
async function waitForOnlyRow(vt: VirtualTerminal, app: TuiApp, needle: string, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    const { rows } = dropdownRows(vt)
    if (app.isShowingAutocompleteForTest() && rows.length === 1 && rows[0]!.includes(needle)) return
    if (Date.now() > deadline) {
      assert.fail(`${label}: expected exactly ${JSON.stringify(needle)} for ${JSON.stringify(app.seatTextForTest())}, saw ${JSON.stringify(rows)}:\n${vt.getViewport().join('\n')}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Poll `predicate` until it holds (asserts on failure with the label). */
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) assert.fail(`timed out: ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Send one printable character per input event, like a real terminal. */
function type(vt: VirtualTerminal, text: string): void {
  for (const character of text) vt.sendInput(character)
}

test('mid-body /image: action row → path rows → FILE accept inserts the token in place', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'please look at ')
  await vt.waitForRender()
  type(vt, '/ima')
  // The inline dropdown offers the FIXED attachment actions.
  await waitForViewport(vt, 'Insert local image', 'the attachment action row')
  assert.equal(app.isShowingAutocompleteForTest(), true, 'the inline dropdown is open')

  // Accept the action: the draft becomes `please look at /image ` and the
  // EXISTING Client-local path candidates open at the argument seat.
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft === 'please look at /image ', 'the action inserts the token in place')
  const pathView = await waitForViewport(vt, 'shot.png', 'the path candidates after the action')
  assert.ok(pathView.includes('notes.txt'), 'the cwd listing shows files')
  assert.equal(h.submissions(), 0, 'accepting the ACTION never submits the draft')
  assert.equal(h.imageStore.size(), 0, 'accepting the action reads nothing')

  // Accept the FILE explicitly: the rows are the cwd's children
  // (`pics/`, `notes.txt`, `shot.png`), so move the selection to shot.png.
  await waitForDraft(app, draft => draft === 'please look at /image ', 'the argument seat is stable')
  vt.sendInput('\x1b[B')
  vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.sendInput('\r')

  // The canonical placeholder replaces exactly the inline fragment.
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder lands in place')
  const draft = app.seatTextForTest()
  assert.match(draft, /^please look at \[image #1 \(1×1\)\] $/,
    `the accepted fragment became the token and the prefix survived: ${JSON.stringify(draft)}`)
  assert.equal(h.imageStore.size(), 1, 'the real intake staged exactly one image')
  assert.equal(h.imageStore.values()[0]!.placeholder, '[image #1 (1×1)]')
  assert.equal(h.submissions(), 0, 'no confirm gesture submits, queues or steers the draft')
})

test('mid-body /attach: a generic FILE lands as its own token; the prose survives', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'see ')
  await vt.waitForRender()
  type(vt, '/att')
  await waitForViewport(vt, 'Attach local file or image', 'the attach action row')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft === 'see /attach ', 'the attach action inserts its token')
  await waitForCandidate(vt, app, 'notes.txt', 'the attach path candidates')
  // Narrow to the plain file: the filtered list must be the ONE row, so the
  // default selection is the file (never the directory).
  type(vt, 'notes')
  await waitForDraft(app, draft => draft === 'see /attach notes', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'notes.txt', 'the single filtered candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[file #1'), 'the file token lands in place')
  const draft = app.seatTextForTest()
  assert.match(draft, /^see \[file #1 \(11 B\)\] $/, `only the fragment changed: ${JSON.stringify(draft)}`)
  assert.equal(h.fileStore.values().length, 1, 'the generic file went into the FILE store')
  assert.equal(h.imageStore.size(), 0, 'a generic file never enters the image store')
  assert.equal(h.submissions(), 0, 'no confirm gesture submits')
})

test('a DIRECTORY only continues the path seat (no store entry, no token)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'look /image ')
  await vt.waitForRender()
  // An empty argument lists the cwd on an explicit Tab (the natural trigger
  // does not fire on a trailing separator).
  type(vt, 'pics')
  await waitForDraft(app, draft => draft === 'look /image pics', 'the filter lands in the draft')
  await waitForSelectedRow(vt, app, 'pics/', 'the directory row is the default selection')
  assert.equal(app.isShowingAutocompleteForTest(), true, 'the dropdown must still be open when Tab lands')
  vt.sendInput('\t')
  await vt.waitForRender()

  // The directory is applied and its CHILDREN open — the draft still holds the
  // command fragment, and nothing was staged.
  await waitForDraft(app, draft => draft.endsWith('/image pics/'), 'the directory continues the seat')
  await waitForViewport(vt, 'deep.png', 'the children after the directory accept')
  assert.equal(h.imageStore.size(), 0, 'a directory stages nothing')
  assert.equal(h.fileStore.values().length, 0, 'a directory never enters the file store')
  assert.equal(h.submissions(), 0, 'a directory accept never submits')
})

test("the FIRST line's leading /image keeps the legacy command seat", async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, '/ima')
  // The leading token is the command-NAME seat: the slash-command completion
  // answers it (the attachment actions are an INLINE seat only).
  const view = await waitForViewport(vt, 'image-only compatibility command', 'the command completion row')
  assert.ok(!view.includes('Insert local image'), 'the inline attachment actions must not claim line 0 leading')
  assert.equal(app.seatTextForTest(), '/ima', 'nothing applied by typing')
})

test('ordinary prose and paths open no attachment plane', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'see /usr/bin and weird/image /x')
  // A NEGATIVE autocomplete assertion needs a bounded settle window: the
  // provider request is async (the fork's natural trigger awaits a round
  // trip), so "still closed right after one render" would also pass if the
  // wrong dropdown opened a tick later. 300ms covers the fork's default
  // debounce plus the local path request this fixture performs; the window is
  // the reason, not a sleep for timing.
  const deadline = Date.now() + 300
  for (;;) {
    assert.equal(app.isShowingAutocompleteForTest(), false,
      `neither a path segment nor a URL may open completion (${Date.now() - (deadline - 300)}ms into the window)`)
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(app.seatTextForTest(), 'see /usr/bin and weird/image /x', 'typing never applies anything')
  assert.equal(h.imageStore.size(), 0)
  assert.equal(h.submissions(), 0)
})

test('one Undo restores the editable inline fragment (a REAL undoable edit)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'why ')
  await vt.waitForRender()
  type(vt, '/image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'why /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder')
  assert.equal(app.seatTextForTest(), 'why [image #1 (1×1)] ', 'the fragment became the token')
  assert.equal(h.imageStore.size(), 1)

  // ONE Undo returns the TEXT user wrote — the `/image <path>` fragment — and
  // the store keeps its lease while the editor's history can still restore it
  // (the existing DraftStore ownership decides retention; no second mechanism).
  vt.sendInput('\x1b[45;5u')
  await vt.waitForRender()
  // Fallback for terminals that deliver plain Ctrl+Z (`\x1a`) instead of CSI-u.
  if (app.seatTextForTest() === 'why [image #1 (1×1)] ') vt.sendInput('\x1a')
  await waitForDraft(app, draft => draft !== 'why [image #1 (1×1)] ', 'Undo changes the draft')
  assert.equal(app.seatTextForTest(), 'why /image shot.png ',
    'one Undo restores the editable inline fragment exactly (with the accept separator)')
  assert.equal(h.submissions(), 0, 'Undo never submits')
})

test('a draft edited AFTER the read started is never overwritten', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'a /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'a /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  // HOLD THE REAL READ: the gate resolves only once the intake is inside the
  // read itself, so the following edit races genuinely in-flight IO. (The
  // `cwd` getter is NOT such a witness: the apply-time snapshot validation
  // reads it before any IO starts.)
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  type(vt, 'X')
  await vt.waitForRender()
  const afterEdit = app.seatTextForTest()
  assert.ok(afterEdit.includes('X'), `the user's edit survives: ${JSON.stringify(afterEdit)}`)
  // Release the held read and wait for the authoritative POST-READ fence: the
  // stale result is only refused AFTER the IO settled, so an empty store at
  // this point proves the fence, not merely "nothing started yet".
  hold.release()
  await h.postRead()
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), `${afterEdit}`, 'the placeholder never overwrote the newer draft')
  assert.ok(!app.seatTextForTest().includes('[image #'), 'no placeholder was written')
  assert.equal(h.imageStore.size(), 0, 'the stale intake kept no bytes')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('moving the cursor after the read started also refuses the late write', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'b /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'b /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  // The TEXT is untouched — only the caret moves. A content-only fence would
  // accept this and then move the user's cursor to the placeholder's end.
  vt.sendInput('\x1b[D')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'b /image shot.png ', 'the accepted value stayed in place')
  hold.release()
  await h.postRead()
  await vt.waitForRender()
  assert.ok(!app.seatTextForTest().includes('[image #'), 'a caret move must refuse the late placeholder write')
  assert.equal(h.imageStore.size(), 0, 'the cursor change kept no bytes')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('Escape closes the inline dropdown without reading any file', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'hi /image ')
  await vt.waitForRender()
  type(vt, 'sh')
  await waitForDraft(app, draft => draft === 'hi /image sh', 'the filter lands in the draft')
  await waitForViewport(vt, 'shot.png', 'the candidate before Escape')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(app.isShowingAutocompleteForTest(), false, 'Escape closes the dropdown')
  assert.equal(app.seatTextForTest(), 'hi /image sh', 'the text is untouched')
  assert.equal(h.imageStore.size(), 0, 'no file read, no token')
})

test('ENTER on the opened dropdown is accept-only (never submits the draft)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'body /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'body /image shot', 'the filter lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  // A FILE acceptance is exactly the gesture whose `prefix` would otherwise be
  // `/`-prefixed (an absolute-path candidate); it must still be accept-only.
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1'), 'the placeholder lands')
  assert.equal(h.submissions(), 0, 'the file confirm gesture never submits, queues or steers')
})

test('an ABSOLUTE-path candidate is accept-only on ENTER too', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  const absolute = h.absoluteImagePath
  // This case qualifies Enter admission, so leave enough room for the full
  // discovered candidate even under a long isolated temporary base.
  vt.resize(Math.max(100, absolute.length + 20), 30)
  await vt.waitForRender()
  type(vt, 'abs /image ')
  await vt.waitForRender()
  type(vt, absolute)
  await waitForDraft(app, draft => draft === `abs /image ${absolute}`, 'the absolute path lands in the draft')
  await waitForOnlyRow(vt, app, absolute.split('/').pop()!, 'the absolute candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1'), 'the placeholder lands for an absolute path')
  assert.equal(h.submissions(), 0, 'an absolute-path confirm is accept-only (the / prefix trap)')
})

test('CJK body text around the fragment survives byte for byte', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, '帮我分析这个报错，重点看看 ')
  type(vt, '/image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === '帮我分析这个报错，重点看看 /image shot', 'the CJK body with the filter')
  await waitForOnlyRow(vt, app, 'shot.png', 'the image candidate after CJK prose')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder after CJK prose')
  assert.equal(app.seatTextForTest(), '帮我分析这个报错，重点看看 [image #1 (1×1)] ',
    'the CJK prefix and the suffix survive; only the fragment changed')
  assert.equal(h.submissions(), 0)
})

test('a multi-line draft keeps every other line untouched (third line, leading command)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // Ctrl+J is the editor's newline (Enter SUBMITS — that is the policy this
  // feature must never change).
  type(vt, 'first line')
  vt.sendInput('\n')
  type(vt, 'second stays')
  vt.sendInput('\n')
  // The THIRD line's leading `/attach` is an INLINE seat (only the first
  // line's leading token is the legacy command).
  type(vt, '/attach ')
  await vt.waitForRender()
  type(vt, 'notes')
  await waitForDraft(app, draft => draft.endsWith('/attach notes'), 'the third-line filter')
  await waitForOnlyRow(vt, app, 'notes.txt', 'the file candidate on line 3')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[file #1'), 'the file token on line 3')
  assert.equal(app.seatTextForTest(), `first line\nsecond stays\n[file #1 (11 B)] `,
    'the earlier lines are byte-identical; only the third-line fragment changed')
  assert.equal(h.imageStore.size(), 0)
  assert.equal(h.fileStore.values().length, 1)
  assert.equal(h.submissions(), 0)
})

test('a pasted CRLF lands as ONE newline and the accept on the line before it still completes and stages exactly once', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, '看一下 /attach note')
  await vt.waitForRender()
  // The authentic Windows-clipboard gesture: ONE bracketed paste whose text carries
  // a CRLF pair. The vendored editor normalizes CR to LF on EVERY insert path, so
  // in this renderer a CR can never reach the shared grammar — the line break still
  // ends the token, and what the fix guarantees is that this renderer's accept is
  // exactly what it always was.
  vt.sendInput('\x1b[200~\r\n\x1b[201~')
  await waitForDraft(app, draft => draft === '看一下 /attach note\n', 'the pasted pair normalized into one LF')
  assert.equal(app.seatTextForTest().includes('\r'), false, 'no CR survives the fork’s normalization')
  // One real Backspace-adjacent gesture puts the caret back INSIDE the token: the
  // single `\n` grapheme is what ends it.
  vt.sendInput('\u001b[D')
  await waitForDraft(app, () => app.seatEditorForTest().getCursor() === '看一下 /attach note'.length,
    'the caret parked right after the path token')
  type(vt, 's')
  await waitForOnlyRow(vt, app, 'notes.txt', 'the file candidate before a line break')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[file #1'), 'the file token lands on its own line')
  assert.equal(app.seatTextForTest(), '看一下 [file #1 (11 B)] \n',
    'the name completed on its own line: the newline the paste carried stays the document’s last byte')
  assert.equal(h.stagedFiles().length, 1, 'exactly one staging call for the one acceptance')
  assert.equal(h.fileStore.values().length, 1, 'the real draft store holds exactly the staged file')
  assert.deepEqual(h.attachedNotices(), ['attached [file #1 (11 B)] — Enter to send'],
    'exactly one success announcement for the one commit')
  assert.equal(h.submissions(), 0, 'the accept never submitted the multi-line draft')
})

test('a large pasted block keeps its marker text and the fragment edits in place', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // A bracketed paste long enough for the fork's paste REGISTRY (>10 lines).
  const block = Array.from({ length: 12 }, (_, index) => `pasted line ${index + 1}`).join('\r\n')
  vt.sendInput(`\x1b[200~${block}\x1b[201~`)
  await vt.waitForRender()
  assert.ok(app.seatTextForTest().includes('[paste #'), 'the large paste stays a registry marker in the raw draft')
  type(vt, ' append /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft.endsWith('/image shot'), 'the filter after a pasted block')
  await waitForOnlyRow(vt, app, 'shot.png', 'the candidate after a pasted block')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder after a pasted block')
  const draft = app.seatTextForTest()
  assert.ok(draft.includes('[paste #'), 'the paste marker text is preserved (the raw draft was sliced, never rebuilt)')
  assert.ok(draft.endsWith('append [image #1 (1×1)] '), `the fragment was replaced in place: ${JSON.stringify(draft)}`)
  assert.equal(h.submissions(), 0)
})

test('an edit + Undo back to the SAME text still refuses the late write (ABA)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'c /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'c /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  const accepted = app.seatTextForTest()
  assert.equal(accepted, 'c /image shot.png ', 'the accepted value is installed')
  // ONE typed character is its own undo step (the fork coalesces only
  // consecutive word characters), so this Undo returns EXACTLY to the accepted
  // text AND cursor: content equality alone cannot tell this from "nothing
  // happened".
  type(vt, 'Q')
  await waitForDraft(app, draft => draft.includes('Q'), 'the intervening edit landed')
  vt.sendInput('\x1b[45;5u')
  await waitForDraft(app, draft => draft === accepted, 'the Undo restored the accepted text')
  // Release the held read, then wait for the AUTHORITATIVE post-read fence: the
  // intake really finished its read while the document looked unchanged, so a
  // late write would have happened by now if the fence compared text and
  // cursor only.
  hold.release()
  await h.postRead()
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), accepted,
    'a late intake must not act on a document that only LOOKS unchanged')
  assert.equal(h.imageStore.size(), 0, 'no bytes are staged for a refused intake')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('the inline token reaches the SUBMIT expansion as a real image block', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'explain ')
  await vt.waitForRender()
  type(vt, '/ima')
  await waitForViewport(vt, 'Insert local image', 'the inline action row')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft === 'explain /image ', 'the action inserts the token')
  await waitForCandidate(vt, app, 'shot.png', 'the path candidates')
  type(vt, 'shot')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1'), 'the placeholder')
  // The SUBMIT side is the real authority that turns the draft into blocks:
  // the SAME live store the inline intake staged into, through the production
  // `expandImagePlaceholders` the submission controller calls.
  const { expandImagePlaceholders } = await import('../../src/client/media/image/placeholder.ts')
  const segments = expandImagePlaceholders(app.seatTextForTest(), h.imageStore)
  assert.equal(segments.length, 3, 'prose, the image, and the accept separator')
  assert.deepEqual(segments[0], { type: 'text', text: 'explain ' },
    'the accepted fragment became an image, not text')
  assert.deepEqual(segments[2], { type: 'text', text: ' ' },
    'the accept separator follows the token as ordinary text')
  assert.equal(segments[1]!.type, 'image', 'the placeholder resolves against the live draft store')
  if (segments[1]!.type !== 'image') return
  assert.equal(segments[1]!.image.mediaType, 'image/png')
  assert.equal(segments[1]!.image.width, 1)
  assert.equal(segments[1]!.image.height, 1)
  assert.equal(h.submissions(), 0, 'the whole chain still never submitted anything')
})

test('a FILE confirm through TAB is accept-only (no submit, no queue, no steer)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'tabbed /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'tabbed /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  // TAB is a FILE confirm gesture, exactly like Enter — never a submit path.
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder lands via Tab')
  assert.equal(h.imageStore.size(), 1, 'the real intake staged exactly one image')
  assert.equal(h.submissions(), 0, 'Tab accepts only: never submits, queues or steers')
})

test('submitting after an inline accept carries the placeholder, never the local path', async (t) => {
  const life = testLifecycle(t)
  // A REAL submit capture: the app's submission owner receives the serialized
  // draft. The inline fragment must have become the placeholder BEFORE that,
  // and the path the user selected must never reach the submitted text.
  let submitted: string | undefined
  const h = setup(life, { onSubmitCapture: (text) => { submitted = text } })
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'why does this fail ')
  await vt.waitForRender()
  type(vt, '/image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'why does this fail /image shot', 'the filter lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder lands in place')
  assert.equal(h.submissions(), 0, 'accepting never submitted anything by itself')
  // NOW the user submits deliberately. This is the real submission entry, and
  // the acceptance has already replaced the fragment, so the submitted text
  // can only carry the canonical placeholder.
  vt.sendInput('\r')
  await waitFor(() => h.submissions() === 1, 'the deliberate submit reached the owner')
  assert.ok(submitted !== undefined, 'the submission owner received a draft')
  assert.equal(submitted, 'why does this fail [image #1 (1×1)]',
    'the submitted text carries the placeholder, never the local path')
  assert.ok(!submitted!.includes('shot.png'), 'the selected local path never reaches the submission')
  assert.ok(!submitted!.includes('/image '), 'the inline command fragment never reaches the submission')
})

test('a MULTI-SPACE separator still reads the real file (not a space-prefixed name)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'spaced ')
  await vt.waitForRender()
  // Three spaces after the command name: the candidate's editor value carries
  // them back onto the replacement text, and the READ must drop them.
  type(vt, '/image   ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'spaced /image   shot', 'the filter lands with the spacing preserved')
  await waitForOnlyRow(vt, app, 'shot.png', 'the image candidate after a multi-space separator')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder lands')
  assert.equal(h.imageStore.size(), 1, 'the real file was read despite the extra separator spacing')
  // The canonical placeholder replaces the WHOLE inline fragment including the
  // separator run — extra spacing the user only needed for the path does not
  // survive as stray blanks in the prose.
  assert.equal(app.seatTextForTest(), 'spaced [image #1 (1×1)] ',
    'the placeholder replaces the whole fragment, one separator kept')
  assert.equal(h.submissions(), 0, 'never submits')
})


test('the plan core journey: mid-prose /ima keeps the following prose separated', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // The frozen plan's central journey: the command is typed in the MIDDLE of a
  // sentence that already has text after it.
  // Type up to the token first (the real journey: the caret is at the end of
  // what has been typed so far), then continue the sentence afterwards.
  type(vt, '请分析 /ima')
  await vt.waitForRender()
  await waitForViewport(vt, 'Insert local image', 'the inline action row mid-prose')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft === '请分析 /image ', 'the action inserts the token in place')
  // The user keeps typing the SENTENCE's continuation... then comes back and
  // completes the path. Either order must keep the prose separated.
  // The continuation is TYPED with its own leading separator, which is what
  // keeps it prose rather than part of the path token.
  type(vt, ' 为什么连接失败')
  await vt.waitForRender()
  for (let index = 0; index < ' 为什么连接失败'.length; index += 1) vt.sendInput('\x1b[D')
  await vt.waitForRender()
  vt.sendInput('\t')
  await waitForCandidate(vt, app, 'shot.png', 'the path candidates')
  type(vt, 'shot')
  await waitForOnlyRow(vt, app, 'shot.png', 'the filtered image candidate mid-prose')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder lands mid-prose')
  // The plan's expected end state exactly: the fragment became the token and
  // the following prose kept its own separator.
  assert.equal(app.seatTextForTest(), '请分析 [image #1 (1×1)] 为什么连接失败',
    'the placeholder replaces the fragment and the following CJK prose keeps its separator')
  assert.equal(h.imageStore.size(), 1, 'the real file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('completing INSIDE a quoted filename consumes the rest of that token', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  const { applyInlineAttachmentPath } = await import('../../src/tui/interaction/autocomplete/inline-attachment.ts')
  const { pathArgumentSeat } = await import('../../src/tui/file-completion/context.ts')
  const { FILE_ARGUMENT_COMMANDS } = await import('../../src/domain/file-completion/path-argument-commands.ts')
  await vt.waitForRender()
  // The cursor sits INSIDE the filename (`"sho|t"`), so the remainder `t"` is
  // still part of the token; the prose after the closing quote is preserved.
  const line = '请看 /image "shot" 为什么失败'
  const cursorCol = line.indexOf('"shot') + 4
  const seat = pathArgumentSeat(line.slice(0, cursorCol), FILE_ARGUMENT_COMMANDS, 0)
  assert.ok(seat !== undefined, 'the quoted argument is a path seat')
  const applied = applyInlineAttachmentPath(line, seat, cursorCol, 0, '"shot.png"')
  assert.equal(applied.line, '请看 /image "shot.png" 为什么失败',
    'the rest of the filename and its quote are consumed, the prose survives')
})

test('a CJK filename completed from the MIDDLE of the basename is not duplicated', async (t) => {
  const life = testLifecycle(t)
  // A real CJK-named image in the workspace: the path grammar must treat it as
  // one token, not truncate it at the first non-ASCII character.
  const h = setup(life, { files: ['文件.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  // Type the CJK query directly (a Tab would accept the default `pics/` row).
  type(vt, '请看 /image 文')
  await waitForDraft(app, draft => draft === '请看 /image 文', 'the partial CJK query')
  await waitForOnlyRow(vt, app, '文件.png', 'the filtered CJK candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder for the CJK file')
  assert.equal(app.seatTextForTest(), '请看 [image #1 (1×1)] ',
    'the whole CJK token is replaced — never duplicated after a space')
  assert.equal(h.imageStore.size(), 1, 'the real CJK file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('a QUOTED filename with spaces completes from the middle end to end', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { files: ['my file name.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  // The user opens a quote and types only the first characters of a spaced name.
  type(vt, '请看 /image "my fi')
  await waitForDraft(app, draft => draft === '请看 /image "my fi', 'the quoted partial query')
  await waitForOnlyRow(vt, app, 'my file name.png', 'the quoted spaced candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder replaces the fragment')
  // The whole quoted token (spaces included) is ONE fragment: the prose after
  // it survives and no part of the filename is left behind.
  assert.equal(app.seatTextForTest(), '请看 [image #1 (1×1)] ',
    'the entire quoted token is replaced exactly once')
  assert.equal(h.imageStore.size(), 1, 'the real spaced file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('a quoted CJK filename with an EMPTY tail (cursor at the end) also completes', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { files: ['错误截图.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, '请看 /image "错')
  await waitForDraft(app, draft => draft === '请看 /image "错', 'the quoted CJK partial query')
  await waitForOnlyRow(vt, app, '错误截图.png', 'the quoted CJK candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the placeholder lands')
  assert.equal(app.seatTextForTest(), '请看 [image #1 (1×1)] ',
    'the quoted CJK token is replaced whole')
  assert.equal(h.imageStore.size(), 1, 'the real CJK file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})


test('an UNQUOTED filename completed from its MIDDLE is replaced whole (production path)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { files: ['文件.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  // Reachable exactly as the inline grammar allows: type the full argument,
  // then move the caret back INTO the basename (`文|件.png`).
  type(vt, '请看 /image 文件.png')
  await waitForDraft(app, draft => draft === '请看 /image 文件.png', 'the full argument is typed')
  for (let index = 0; index < '件.png'.length; index += 1) vt.sendInput('\x1b[D')
  await waitForDraft(app, draft => draft === '请看 /image 文件.png', 'the caret moved inside the token')
  // An explicit Tab on a mid-token path seat is a production-reachable request
  // (the vendored editor routes a forced file autocomplete for `/image <arg>`).
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the candidate was accepted')
  // The whole CJK token is replaced exactly once: no duplicated remainder.
  assert.equal(app.seatTextForTest(), '请看 [image #1 (1×1)] ',
    'the unquoted CJK token is replaced whole from a MID-TOKEN caret')
  assert.equal(h.imageStore.size(), 1, 'the real CJK file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('a QUOTED spaced filename completed from its MIDDLE is replaced whole', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { files: ['my file name.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, '请看 /image "my file name.png"')
  await waitForDraft(app, draft => draft === '请看 /image "my file name.png"', 'the full quoted argument is typed')
  // Move the caret into the basename, right after `my `.
  for (let index = 0; index < 'file name.png"'.length; index += 1) vt.sendInput('\x1b[D')
  await vt.waitForRender()
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the quoted candidate was accepted')
  assert.equal(app.seatTextForTest(), '请看 [image #1 (1×1)] ',
    'the whole quoted token (spaces included) is replaced exactly once')
  assert.equal(h.imageStore.size(), 1, 'the real spaced file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})


test('switching from one file to another leaves no stale path remainder', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { files: ['shot.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  // A stale `.txt` token is present; completing `shot.png` must replace the
  // whole token, not append to or keep part of the old one.
  type(vt, 'see /image shot.txt')
  await waitForDraft(app, draft => draft === 'see /image shot.txt', 'the stale token is typed')
  for (let index = 0; index < 'txt'.length; index += 1) vt.sendInput('\x1b[D')
  await vt.waitForRender()
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the switched candidate lands')
  assert.equal(app.seatTextForTest(), 'see [image #1 (1×1)] ',
    'the old path remainder never survives as stray prose')
  assert.equal(h.imageStore.size(), 1, 'the real file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('a directory with SPACES stays continuable after accepting it', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { dirs: ['my dir/nested'], files: ['my dir/child.png', 'my dir/nested/deep.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'look /image my')
  await waitForDraft(app, draft => draft === 'look /image my', 'the partial directory query')
  await waitForCandidate(vt, app, 'my dir/', 'the spaced directory candidate')
  // Accept the DIRECTORY: it must stay an OPEN quoted token so children are
  // reachable — a closed quote would end the argument.
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft === 'look /image "my dir/', 'the directory keeps its quote open')
  await waitForCandidate(vt, app, 'nested/', 'the children of the accepted directory')
  // Continue one level deeper, then accept a FILE (which closes the quote).
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft === 'look /image "my dir/nested/', 'the second level continues')
  await waitForOnlyRow(vt, app, 'deep.png', 'the nested file candidate')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the nested file lands')
  assert.equal(app.seatTextForTest(), 'look [image #1 (1×1)] ',
    'the multi-level quoted directory chain ends in one placeholder plus the accept separator')
  assert.equal(h.imageStore.size(), 1, 'the real nested file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('an EXPLICITLY quoted directory stays continuable too', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life, { dirs: ['sub dir'], files: ['sub dir/deep.png'] })
  const { vt, app } = h
  await vt.waitForRender()
  // The user opens the quote themselves even though the path has a space.
  type(vt, 'see /image "sub')
  await waitForDraft(app, draft => draft === 'see /image "sub', 'the explicit quoted query')
  await waitForCandidate(vt, app, 'sub dir/', 'the explicitly quoted directory candidate')
  vt.sendInput('\t')
  await waitForDraft(app, draft => draft === 'see /image "sub dir/', 'the explicit quote stays open')
  await waitForOnlyRow(vt, app, 'deep.png', 'the children of the explicitly quoted directory')
  vt.sendInput('\r')
  await waitForDraft(app, draft => draft.includes('[image #1 (1×1)]'), 'the child file lands')
  assert.equal(app.seatTextForTest(), 'see [image #1 (1×1)] ',
    'the explicit-quote directory chain completes and closes only at the file')
  assert.equal(h.imageStore.size(), 1, 'the real child file was read')
  assert.equal(h.submissions(), 0, 'never submits')
})

// ── The shared-plane intake NOTICE contract (Owner amendment: inline success
// notice + no notice for a refused commit) ───────────────────────────────────
// `runAttachmentIntake` owns the ONE success announcement; the inline route's
// gate is the operation's Session OWNER (never the acceptance snapshot, which
// the in-place placeholder write itself invalidates). Every case below counts
// the REAL `TuiApp.notify` deliveries, so a swallowed success, a duplicated
// success, or a success claimed for a write that never landed all fail here.

/** The NEXT inline fragment, typed as real key input on a fresh line of the
 *  SAME draft: the earlier line keeps the control's committed placeholder, and
 *  the real path-accept grammar supplies the fragment's own trailing separator.
 *  No span is invented — the acceptance's fragment comes from the production
 *  grammar exactly as in the neighbouring cases. */
function typeSecondFragment(vt: VirtualTerminal, filter: string): void {
  // Ctrl+J is the editor's newline (Enter would submit — the policy these
  // cases must never change).
  vt.sendInput('\n')
  type(vt, `again /image ${filter}`)
}

test('an inline /image success lands ONE undoable placeholder edit and announces it EXACTLY ONCE', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'one /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'one /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  vt.sendInput('\r')
  // The commit segment is synchronous: the seat write and its announcement are
  // the same turn, so the recorded seat edit is the settle witness (no sleep).
  await waitFor(() => h.seatEdits().length === 1, 'the intake wrote the placeholder through the seat seam')
  await vt.waitForRender()

  const placeholder = '[image #1 (1×1)]'
  assert.deepEqual(h.seatEdits(), [{ text: `one ${placeholder} `, cursor: `one ${placeholder}`.length }],
    'the intake is exactly ONE undoable seat edit that replaced the fragment in place')
  assert.equal(app.seatTextForTest(), `one ${placeholder} `, 'the placeholder is the draft')
  assert.deepEqual(h.stagedImages(), [{ id: 1, placeholder }], 'the draft-image store holds the staged entry')
  assert.equal(h.imageStore.size(), 1)
  assert.deepEqual(h.attachedNotices(), [`attached ${placeholder} — Enter to send`],
    'EXACTLY ONE success notice for the one completed inline commit')
  // The whole announcement ledger, not just the filtered success line: the one
  // inline commit produces ONE notice of ANY kind on the real surface sink.
  assert.deepEqual(h.notices(), [{ message: `attached ${placeholder} — Enter to send`, kind: 'info' }],
    'one notice call in total: no duplicate, no second announcement of any kind')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('an inline /attach of a generic file lands the file token through the one edit, announces EXACTLY ONCE, and is never an image', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'doc /attach ')
  await vt.waitForRender()
  type(vt, 'notes')
  await waitForDraft(app, draft => draft === 'doc /attach notes', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'notes.txt', 'the single filtered file candidate')
  vt.sendInput('\r')
  await waitFor(() => h.seatEdits().length === 1, 'the intake wrote the file token through the seat seam')
  await vt.waitForRender()

  const placeholder = '[file #1 (11 B)]'
  assert.equal(app.seatTextForTest(), `doc ${placeholder} `, 'the generic-file token replaced the fragment in place')
  assert.deepEqual(h.stagedFiles(), [{ id: 1, placeholder }], 'the FILE store holds the staged metadata entry')
  const staged = h.fileStore.values()[0]!
  assert.equal(staged.name, 'notes.txt', 'the staged name came from the real probe')
  assert.equal(staged.byteLength, 11, 'the staged byte length came from the real file stat')
  assert.equal(staged.source.type, 'path', 'the generic file keeps its Client-local path source')
  assert.deepEqual(h.attachedNotices(), [`attached ${placeholder} — Enter to send`],
    'EXACTLY ONE success notice for the one completed generic-file commit')
  assert.deepEqual(h.notices(), [{ message: `attached ${placeholder} — Enter to send`, kind: 'info' }],
    'one notice call in total on the real surface sink')

  // The same business result through the OTHER authority: the file token is
  // never presented as an image — the submit-side image expansion finds none.
  const { expandImagePlaceholders } = await import('../../src/client/media/image/placeholder.ts')
  const segments = expandImagePlaceholders(app.seatTextForTest(), h.imageStore)
  assert.equal(h.imageStore.size(), 0, 'a generic file never enters the image store')
  assert.equal(h.stagedImages().length, 0, 'no image staging call ran on the /attach file route')
  assert.deepEqual(segments.filter(segment => segment.type === 'image'), [],
    'the generic-file token expands to NO image block')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('a placeholder commit the app REFUSES rolls the staged entry back and announces nothing', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // POSITIVE CONTROL on the SAME sink, through the route whose notice gate was
  // never in question (the leading command's composer identity): a completed
  // intake DOES announce exactly once here. The control deliberately does NOT
  // use the inline route, so a run that fails below fails on the REFUSED COMMIT,
  // not on some other announcement.
  const control = await h.runLeading(`/image ${h.absoluteImagePath}`)
  assert.deepEqual(control?.result, { kind: 'success' }, 'the real Client registry ran the control /image')
  await waitFor(() => h.attachedNotices().length === 1, 'the control success notice reached the surface sink')
  const controlNotice = h.attachedNotices()[0]!
  const storeAtControl = h.imageStore.size()
  const stagedAtControl = h.stagedImages().length
  assert.equal(storeAtControl, 1, 'the control staged exactly one image')

  // THE REFUSED COMMIT: hold the real read and take the seat's undoable seam
  // away while it is in flight — the exact production state where
  // `TuiApp.commitInlineAttachment` answers `false` (the seam is optional on
  // `SeatEditor`), with the seat and the Session owner both still current.
  // The control insert left the draft `…[image #1 (1×1)] ` with the cursor at
  // its end, so this `/image` token is an INLINE body seat, not the leading one.
  type(vt, '/image shot')
  await waitForDraft(app, draft => draft === '[image #1 (1×1)] /image shot', 'the refused inline fragment lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the refused image candidate')
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  h.refuseSeatEdits()
  hold.release()
  await h.postRead()
  await waitFor(() => h.stagedImages().length === stagedAtControl + 1,
    'the refused intake reached the store: it staged, then was refused')
  h.restoreSeatEdits()
  await vt.waitForRender()

  const refused = h.stagedImages()[stagedAtControl]!
  assert.equal(refused.placeholder, '[image #2 (1×1)]', 'the refused intake staged the next canonical entry')
  assert.deepEqual(h.imageRemovals(), [refused.id], 'exactly that staged entry was rolled back, nothing else')
  assert.equal(h.imageStore.size(), storeAtControl, 'the store count is back to its PRIOR value')
  assert.deepEqual(h.seatEdits(), [], 'the refused commit wrote nothing to the seat')
  assert.equal(app.seatTextForTest().includes(refused.placeholder), false,
    'no placeholder reached the draft for a refused commit')
  assert.deepEqual(h.attachedNotices(), [controlNotice],
    'a refused commit announces NOTHING: the control notice is still the only one')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('an inline intake that settles onto a MOVED session owner writes nothing, stages nothing and claims no success (the same gesture with the owner intact does)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // POSITIVE CONTROL: with the Session owner still current the identical gesture
  // lands the placeholder and announces it exactly once.
  type(vt, 'ok /image shot')
  await waitForDraft(app, draft => draft === 'ok /image shot', 'the control filter lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the control image candidate')
  vt.sendInput('\r')
  await waitFor(() => h.attachedNotices().length === 1, 'the control success notice reached the surface sink')
  await waitFor(() => h.seatEdits().length === 1, 'the control placeholder write landed')
  const controlNotice = h.attachedNotices()[0]!
  const stagedAtControl = h.stagedImages().length

  // THE MOVED OWNER: the Session generation bumps while the real read is in
  // flight, so the intake settles onto a surface owned by someone else.
  typeSecondFragment(vt, 'shot')
  await waitForDraft(app, draft => draft.endsWith('again /image shot '), 'the stale fragment lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the stale image candidate')
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  // The acceptance has installed its own document by now: the read is in flight
  // against exactly this draft.
  const staleAccepted = app.seatTextForTest()
  h.bumpSessionGeneration()
  hold.release()
  await h.postRead()
  await vt.waitForRender()

  assert.equal(h.stagedImages().length, stagedAtControl, 'the stale intake staged NOTHING')
  assert.deepEqual(h.imageRemovals(), [], 'and removed NOTHING: the failure left the stores untouched')
  assert.equal(h.imageStore.size(), 1, 'the draft-image count is exactly the control entry')
  assert.equal(h.seatEdits().length, 1, 'the stale intake wrote nothing to the seat')
  assert.equal(app.seatTextForTest(), staleAccepted, 'the user kept the accepted path text, untouched')
  assert.equal(app.seatTextForTest().includes('[image #2'), false, 'no placeholder replaced the stale fragment')
  assert.deepEqual(h.attachedNotices(), [controlNotice],
    `NO success notice was claimed for the stale settlement (got ${JSON.stringify(h.attachedNotices())})`)
  // The refusal is not silent amnesia: the intake's own fence EXPLAINS it, so
  // the absence above is a fact about the notice gate, not about a run that
  // never reached the surface.
  assert.deepEqual(h.notices().filter(notice => notice.kind === 'error'),
    [{ message: 'the session changed while reading the image — try again', kind: 'error' }],
    'the post-read owner fence still reports its refusal')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('a seat that moved during the read announces nothing at all (the same gesture on the intact seat announces once)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // POSITIVE CONTROL: the intact seat gets its placeholder and one notice.
  type(vt, 'keep /image shot')
  await waitForDraft(app, draft => draft === 'keep /image shot', 'the control filter lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the control image candidate')
  vt.sendInput('\r')
  await waitFor(() => h.attachedNotices().length === 1, 'the control success notice reached the surface sink')
  const controlNotice = h.attachedNotices()[0]!
  const stagedAtControl = h.stagedImages().length

  // THE MOVED SEAT: the user keeps typing while the real read is in flight.
  typeSecondFragment(vt, 'shot')
  await waitForDraft(app, draft => draft.endsWith('again /image shot '), 'the moved fragment lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the moved-seat image candidate')
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  type(vt, 'X')
  await vt.waitForRender()
  const movedDraft = app.seatTextForTest()
  hold.release()
  await h.postRead()
  await vt.waitForRender()

  assert.ok(movedDraft.includes('X'), `the user's own edit survived: ${JSON.stringify(movedDraft)}`)
  assert.equal(app.seatTextForTest(), movedDraft, 'the moved seat was never overwritten')
  assert.equal(h.stagedImages().length, stagedAtControl, 'the moved seat staged NOTHING')
  assert.equal(h.seatEdits().length, 1, 'the moved seat was never written by the intake')
  assert.deepEqual(h.attachedNotices(), [controlNotice], 'NO success notice was claimed for the moved seat')
  // The moved seat is SILENT, not merely un-success-notified: the fence emits no
  // announcement of any kind, because `explain` is gated by the seat too.
  assert.deepEqual(h.notices(), [{ message: controlNotice, kind: 'info' }],
    'not one additional notice of any kind was delivered to the moved seat')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('the inline success notice stays GATED on the Session owner: a write that lands as the owner moves announces nothing (the ungated run before it announces once)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  // POSITIVE CONTROL: an ordinary inline commit announces exactly once, so the
  // suppression below is a fact about the gate — not about a notice sink that
  // never fires. Deleting the gate entirely would deliver a SECOND notice here
  // and fail this case.
  type(vt, 'first /image shot')
  await waitForDraft(app, draft => draft === 'first /image shot', 'the control filter lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the control image candidate')
  vt.sendInput('\r')
  await waitFor(() => h.attachedNotices().length === 1, 'the control success notice reached the surface sink')
  const controlNotice = h.attachedNotices()[0]!

  // THE GATE: move the Session owner INSIDE the synchronous commit segment, at
  // the seat's own write seam and right AFTER the placeholder write landed. This
  // is the only window the notice gate actually covers (the commit and the
  // announcement share one synchronous segment, so nothing else can interleave),
  // and it is the case a "just delete the gate" change cannot pass. The completed
  // write keeps its bytes and its token — the seat-side fences had already been
  // proved BEFORE the write, which is where they belong — and only the
  // ANNOUNCEMENT is refused, because a stale success must never be reported on
  // the replacement owner's surface.
  h.moveSessionScopeOnNextWrite()
  typeSecondFragment(vt, 'shot')
  await waitForDraft(app, draft => draft.endsWith('again /image shot '), 'the second fragment lands')
  await waitForOnlyRow(vt, app, 'shot.png', 'the second image candidate')
  vt.sendInput('\r')
  await waitFor(() => h.seatEdits().length === 2, 'the second placeholder write landed')
  await vt.waitForRender()

  assert.equal(app.seatTextForTest(), 'first [image #1 (1×1)]\nagain [image #2 (1×1)] ',
    'the write itself completed: only the announcement is gated')
  assert.equal(h.imageStore.size(), 2, 'both staged entries survive')
  assert.deepEqual(h.attachedNotices(), [controlNotice],
    `the moved owner announced NOTHING (got ${JSON.stringify(h.attachedNotices())})`)
  assert.deepEqual(h.notices(), [{ message: controlNotice, kind: 'info' }],
    'the ledger holds ONLY the current-owner commit: the stale success was gated')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('the LEADING /image and /attach routes still announce exactly one success notice each', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { app } = h
  const image = await h.runLeading(`/image ${h.absoluteImagePath}`)
  assert.deepEqual(image?.result, { kind: 'success' }, 'the real Client registry ran /image')
  await waitFor(() => h.attachedNotices().length === 1, 'the leading /image success notice reached the surface sink')
  const file = await h.runLeading('/attach notes.txt')
  assert.deepEqual(file?.result, { kind: 'success' }, 'the real Client registry ran /attach')
  await waitFor(() => h.attachedNotices().length === 2, 'the leading /attach success notice reached the surface sink')
  await h.vt.waitForRender()

  assert.deepEqual(h.attachedNotices(), [
    'attached [image #1 (1×1)] — Enter to send',
    'attached [file #1 (11 B)] — Enter to send',
  ], 'exactly ONE success notice per leading command, in the order the commits landed')
  assert.equal(h.imageStore.size(), 1, 'one staged image, no duplicate')
  assert.equal(h.fileStore.values().length, 1, 'one staged file, no duplicate')
  assert.ok(app.seatTextForTest().includes('[image #1 (1×1)]'), 'the image token reached the draft')
  assert.ok(app.seatTextForTest().includes('[file #1 (11 B)]'), 'the file token reached the draft')
  assert.equal(h.submissions(), 0, 'a leading attach never submits')
})

test('the LEADING /attach route still reports a real FileInputError and leaves zero orphan store entries (the control attach does stage and announce)', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { app } = h
  // POSITIVE CONTROL: the same command with a real file stages, writes the token
  // and announces once — so the error assertions below are about the failure,
  // not about a route that never notifies or never touches the store.
  const control = await h.runLeading('/attach notes.txt')
  assert.deepEqual(control?.result, { kind: 'success' })
  await waitFor(() => h.attachedNotices().length === 1, 'the control success notice reached the surface sink')
  await waitFor(() => h.fileStore.values().length === 1, 'the control file was staged')
  const controlNotice = h.attachedNotices()[0]!

  const failing = await h.runLeading('/attach nope.txt')
  assert.deepEqual(failing?.result, { kind: 'success' }, 'the command dispatch itself acknowledged; the failure is the intake notice')
  const errorNotices = () => h.notices().filter(notice => notice.kind === 'error')
  await waitFor(() => errorNotices().length === 1, 'the real FileInputError reached the surface sink')
  await h.vt.waitForRender()

  assert.deepEqual(errorNotices(), [{ message: 'File not found: nope.txt', kind: 'error' }],
    'the production FileInputError message is reported verbatim as an error')
  assert.equal(h.stagedFiles().length, 1, 'the failed path staged NOTHING (no orphan entry)')
  assert.deepEqual(h.fileRemovals(), [], 'and the failed intake removed no draft entry either')
  assert.equal(h.fileStore.values().length, 1, 'the file store holds only the control entry')
  assert.equal(h.imageStore.size(), 0, 'the image store stayed empty')
  assert.deepEqual(h.attachedNotices(), [controlNotice], 'no success notice was claimed for the failed attach')
  assert.equal(app.seatTextForTest(), '[file #1 (11 B)] ', 'only the control token is in the draft')
  assert.equal(h.submissions(), 0, 'never submits')
})

test('PR2/F4: a submission hold started after the read refuses the late placeholder', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'c /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'c /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  // HOLD THE REAL READ, then open the composer hold while the IO is in
  // flight. The draft bytes, seat and caret are ALL unchanged — only the
  // ownership moved — so the identity fence alone would still accept it.
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  app.holdSubmission('attempt-inline')
  hold.release()
  await h.postRead()
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'c /image shot.png ',
    'the held draft keeps the accepted fragment — no placeholder write')
  assert.equal(h.imageStore.size(), 0, 'the refused intake kept no bytes')
  app.settleSubmission('attempt-inline', 'not-accepted')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'c /image shot.png ', 'the release changes nothing by itself')
})

test('PR2/RFL010: a surface stopped mid-read refuses the late placeholder at restart', async (t) => {
  const life = testLifecycle(t)
  const h = setup(life)
  const { vt, app } = h
  await vt.waitForRender()
  type(vt, 'd /image ')
  await vt.waitForRender()
  type(vt, 'shot')
  await waitForDraft(app, draft => draft === 'd /image shot', 'the filter lands in the draft')
  await waitForOnlyRow(vt, app, 'shot.png', 'the single filtered image candidate')
  const hold = h.holdImageRead()
  vt.sendInput('\r')
  await hold.entered
  app.stop()
  hold.release()
  await h.postRead()
  app.start()
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'd /image shot.png ',
    'the late placeholder never lands in a stopped/restarted surface')
  assert.equal(h.imageStore.size(), 0, 'no bytes were staged for the refused write')
})
