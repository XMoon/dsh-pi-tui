/**
 * End-to-end Ctrl+R integration tests: the host mounts the History panel as
 * the OPTIONAL editor-seat tenant, the Transcript stays visible above it, Enter
 * fills the CURRENT editor WITHOUT submitting, Esc leaves the
 * draft/cursor/mode untouched, a live blocking owner REFUSES the request and a
 * capturing overlay keeps its own keys. A structural `HistorySearchReadPort`
 * and the official `RemoteHistoryOpenScope` drive the real Remote History seat.
 * @module @xmoon76/dsh-pi-tui/ctrl-r.test
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import type { RemoteHistoryDirectoryState, RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import { createRemoteHistorySeat, type RemoteHistorySeatOptions } from '../../src/runtime/history-search-seat.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type {
  HistoryReadTextRequest,
  HistoryReadTextResponse,
  HistorySearchItem,
  HistorySearchRequest,
  HistorySearchResponse,
  HistorySessionRecallRequest,
  HistorySessionRecallResponse,
} from '../../src/runtime/history-search-dto.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
})

const QUIET_DIAG: Diag = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  dispose: () => {},
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

interface StubRow {
  readonly content: string
  readonly ts: number
  readonly cwd: string
  readonly sessionId?: string
}

function row(content: string, ts: number, cwd = '/work/a', sessionId?: string): StubRow {
  return { content, ts, cwd, ...(sessionId === undefined ? {} : { sessionId }) }
}

function stubItem(candidate: StubRow): HistorySearchItem {
  const sessionId = candidate.sessionId ?? 'ses_unscoped'
  const preview = candidate.content.split('\n')[0] ?? candidate.content
  return {
    sessionId,
    messageId: `msg-${sessionId}-${candidate.cwd}-${String(candidate.ts)}-${sha256(candidate.content).slice(0, 12)}`,
    firstEventSeq: 1,
    acceptedAt: candidate.ts,
    effectiveCwd: candidate.cwd,
    preview,
    contentLength: candidate.content.length,
    contentSha256: sha256(candidate.content),
    hasNonText: false,
  }
}

/** In-memory structural Host read port: filters the live stub rows for the
 * requested Remote scope/query and serves their exact body text in chunks. */
class StubReadPort implements HistorySearchReadPort {
  readonly searchCalls: HistorySearchRequest[] = []
  readonly readCalls: HistoryReadTextRequest[] = []

  constructor(readonly rows: readonly StubRow[]) {}

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.searchCalls.push(request)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const items = this.rows
      .filter(candidate => request.scope === 'session'
        ? candidate.sessionId === request.sessionId
        : request.scope === 'directory'
          ? candidate.cwd === request.cwd
          : true)
      .filter(candidate => request.query === ''
        || candidate.content.toLowerCase().includes(request.query.toLowerCase()))
      .sort((left, right) => right.ts - left.ts)
      .slice(0, request.limit)
      .map(stubItem)
    return { kind: 'ready', generation: 'stub-generation', items, nextCursor: null }
  }

  async readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse> {
    this.readCalls.push(request)
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const text = this.rows.find((candidate) => {
      const item = stubItem(candidate)
      return item.sessionId === request.sessionId && item.messageId === request.messageId
    })?.content
    if (text === undefined) return { kind: 'unavailable', reason: 'not-found' }
    const chunk = text.slice(request.offset, request.offset + request.limit)
    const nextOffset = request.offset + chunk.length < text.length ? request.offset + chunk.length : null
    return { kind: 'ready', chunk, nextOffset, contentLength: text.length }
  }

  async readSessionRecall(_request: HistorySessionRecallRequest, signal: AbortSignal): Promise<HistorySessionRecallResponse> {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    return { kind: 'ready', sessionId: '', items: [] }
  }
}

function remoteScope(options: {
  readonly initialScope: 'session' | 'all'
  readonly directory?: RemoteHistoryDirectoryState
  readonly isCurrent?: () => boolean
  readonly dispose?: () => void
}): RemoteHistoryOpenScope {
  const directory = options.directory ?? { available: false, reason: 'directory-unavailable' }
  const listeners = new Set<() => void>()
  return {
    initialScope: options.initialScope,
    directory: () => directory,
    isCurrent: options.isCurrent ?? (() => true),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => { options.dispose?.() },
  }
}

interface HistoryScopeCapture {
  readonly sessionId: string | undefined
  readonly isCurrent: () => boolean
  readonly remote: RemoteHistoryOpenScope
}

interface MakeAppOptions {
  readonly cwd?: string
  readonly historyRows?: readonly StubRow[]
  readonly copySelection?: (text: string) => Promise<boolean>
  readonly read?: HistorySearchReadPort
  readonly directory?: RemoteHistoryDirectoryState
  readonly sessionId?: string
  readonly captureHistoryScope?: () => HistoryScopeCapture
  readonly columns?: number
  readonly terminalRows?: number
  readonly onExit?: () => void
}

async function makeApp(
  life: TestLifecycle,
  options: MakeAppOptions = {},
) {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const cwd = options.cwd ?? '/work/a'
  const vt = new VirtualTerminal(options.columns ?? 80, options.terminalRows ?? 24)
  const submitted: string[] = []
  const copied: string[] = []
  const copySelection = options.copySelection ?? (async (text: string) => {
    copied.push(text)
    return true
  })
  const tasks: Promise<unknown>[] = []
  const read = options.read ?? new StubReadPort(options.historyRows ?? [
    row('fix nginx reload', 3, cwd),
    row('old prompt from yesterday', 1, cwd),
  ])
  const sessionId = options.sessionId
  const captureHistoryScope = options.captureHistoryScope ?? (() => {
    const directory = options.directory ?? { available: false, reason: 'directory-unavailable' }
    return {
      sessionId,
      isCurrent: () => true,
      remote: remoteScope({
        initialScope: sessionId === undefined ? 'all' : 'session',
        directory,
      }),
    }
  })
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: options.onExit ?? (() => {}),
    runOwned: (_label, task, runOptions) => {
      tasks.push(Promise.resolve()
        .then(() => task())
        .then(result => runOptions.onResult?.(result), error => runOptions.onError?.(error)))
    },
  }, {
    captureHistoryScope,
    historySearchRead: read,
    historySearchDiag: QUIET_DIAG,
    historySeatFactory: (seatOptions: RemoteHistorySeatOptions) => createRemoteHistorySeat({ ...seatOptions, debounceMs: 1 }),
    copySelection,
  })
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  await vt.waitForRender()
  return { vt, app, submitted, copied, tasks, read }
}

/** Whether the History seat frame is currently painted. The header is the
 * seat's stable identity (`Input History`). */
function panelVisible(viewport: string[]): boolean {
  return viewport.some(line => line.includes('Input History'))
}

const strip = (lines: string[]): string => lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')

/** Poll until a predicate holds (bounded): deterministic settling for
 * async panel searches — no fixed wall-clock sleeps. */
async function waitFor(
  probe: () => boolean,
  maxMs = 2000,
): Promise<void> {
  const start = Date.now()
  while (!probe()) {
    if (Date.now() - start > maxMs) {
      throw new Error('waitFor: predicate never became true')
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Wait until the selected Remote row's verified exact body and its operable
 * actions are painted (the body arrives asynchronously after the page). */
async function waitForHistoryReady(vt: { getViewport(): string[] }, label?: string): Promise<void> {
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return (label === undefined || frame.includes(label))
      && frame.includes('Enter use') && frame.includes('Alt+C copy')
  })
}

test('Ctrl+R mounts the History seat; Enter fills the CURRENT editor and does NOT submit', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app, submitted } = await makeApp(life)
  app.setDraft('existing draft')
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'transcript stays visible above the seat' }])
  await vt.waitForRender()
  vt.sendInput('\x12') // Ctrl+R
  await vt.waitForRender()
  await waitForHistoryReady(vt, 'fix nginx reload')
  const opened = strip(vt.getViewport())
  assert.ok(panelVisible(vt.getViewport()), `the History seat must be visible:\n${opened}`)
  assert.ok(opened.includes('transcript stays visible above the seat'),
    'the Transcript must stay visible above the seat (no overlay blackout)')
  assert.ok(opened.includes('Enter use'), 'the seat action bar is painted')
  vt.sendInput('nginx')
  // Settle on the FILTERED result state — both the match painted AND the
  // non-matching row gone — and the verified exact body admitted, never on a
  // fixed delay: acceptance stays frozen until the debounced search commits.
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return frame.includes('fix nginx reload')
      && !frame.includes('old prompt from yesterday')
      && frame.includes('Enter use')
      && frame.includes('Alt+C copy')
  })
  vt.sendInput('\r') // Enter = accept
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'fix nginx reload', 'the selected history text replaces the draft')
  assert.deepEqual(submitted, [], 'accept must NEVER submit')
  assert.ok(!panelVisible(vt.getViewport()), 'accepting restores the ordinary editor seat')
  assert.ok(strip(vt.getViewport()).includes('fix nginx reload'), 'the restored editor paints the accepted draft')
})

test('Esc closes the seat and leaves the original draft, cursor and input mode untouched', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app, submitted } = await makeApp(life)
  // A shell-mode draft with a cursor: the cancellation must restore ALL of it.
  app.setDraft('!ls -la')
  await vt.waitForRender()
  const hostEditor = (app as unknown as { editor: { getCursor(): unknown } }).editor
  const cursorBefore = hostEditor.getCursor()
  const modeBefore = app.inputModeForTest()
  assert.notEqual(modeBefore, 'prompt', 'the `!` draft opened in a shell input mode')
  vt.sendInput('\x12') // Ctrl+R
  await vt.waitForRender()
  assert.ok(panelVisible(vt.getViewport()))
  vt.sendInput('\x1b') // Esc
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'Esc must close the seat')
  assert.equal(app.getDraft(), '!ls -la', 'Esc must never modify the draft')
  // The visible seat document is the DECODED body; `getDraft` is the
  // serialized wire form (mode prefix + body).
  assert.equal(app.seatTextForTest(), 'ls -la', 'the visible seat document is the original draft body')
  assert.equal(app.inputModeForTest(), modeBefore, 'Esc must preserve the input mode')
  assert.deepEqual(hostEditor.getCursor(), cursorBefore, 'Esc must preserve the cursor position')
  assert.deepEqual(submitted, [], 'Esc must never submit')
})

test('an active transcript-search overlay keeps its keys (Ctrl+R never opens a second surface)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app } = await makeApp(life, { historyRows: [] })
  app.startTranscriptSearch()
  await vt.waitForRender()
  assert.ok(app.isSearching())
  vt.sendInput('\x12') // Ctrl+R
  await vt.waitForRender()
  assert.ok(app.isSearching(), 'the search overlay stays up')
  assert.ok(!panelVisible(vt.getViewport()), 'the History seat must NOT open over the search overlay')
  app.closeTranscriptSearch()
  vt.sendInput('\x12')
  await vt.waitForRender()
  assert.ok(panelVisible(vt.getViewport()), 'the released seat admits History')
})

test('a live blocking Question REFUSES Ctrl+R (silent no-op, question untouched)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app } = await makeApp(life)
  const question = app.askQuestions([{ id: 'q1', question: 'block the history?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  assert.ok(strip(vt.getViewport()).includes('block the history?'), 'the question owns the seat')
  vt.sendInput('\x12') // Ctrl+R while the blocking owner is live
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'a refused request must not paint History')
  assert.ok(strip(vt.getViewport()).includes('block the history?'), 'the blocking owner is untouched')
  vt.sendInput('\r')
  vt.sendInput('\r')
  assert.deepEqual(await question, [{ id: 'q1', selected: ['Yes'] }], 'the question still answers normally')
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'the refused History never appears after the settle')
})

test('a REFUSED Remote History open acquires no Host scope or reader', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  let disposed = 0
  let captured = 0
  let searched = 0
  const remote = remoteScope({ initialScope: 'all', dispose: () => { disposed += 1 } })
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    captureHistoryScope: () => { captured += 1; return { sessionId: undefined, isCurrent: () => true, remote } },
    historySeatFactory: (options: RemoteHistorySeatOptions) => createRemoteHistorySeat(options),
    historySearchRead: {
      search: async () => { searched += 1; return { kind: 'ready', generation: 'g', items: [], nextCursor: null } },
      readText: async () => { throw new Error('a refused open must not read') },
    },
    historySearchDiag: QUIET_DIAG,
  })
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  await vt.waitForRender()
  const question = app.askQuestions([{ id: 'q1', question: 'block the remote history?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  app.openHistorySearch() // direct entry must also refuse before capture
  await vt.waitForRender()
  assert.equal(captured, 0, 'the refused open never created a Host scope capture')
  assert.equal(searched, 0)
  assert.equal(disposed, 0, 'the refused open never acquired the Remote transport observation')
  assert.ok(!panelVisible(vt.getViewport()))
  vt.sendInput('\r')
  vt.sendInput('\r')
  assert.deepEqual(await question, [{ id: 'q1', selected: ['Yes'] }])
  vt.sendInput('\x12')
  await waitFor(() => searched === 1 && panelVisible(vt.getViewport()))
  assert.equal(captured, 1)
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(disposed, 1)
})

test('Ctrl+R captures the live Directory at OPEN time (a session switch moves the Directory scope)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const rows = [
    row('prompt from a', 1, '/work/a'),
    row('prompt from b', 2, '/work/b'),
  ]
  const port = new StubReadPort(rows)
  let liveCwd = '/work/a'
  const { vt } = await makeApp(life, {
    read: port,
    captureHistoryScope: () => {
      const capturedCwd = liveCwd
      const current = () => true
      return {
        sessionId: undefined,
        isCurrent: current,
        remote: remoteScope({
          initialScope: 'all',
          directory: { available: true, cwd: capturedCwd },
          isCurrent: current,
        }),
      }
    },
  })
  // "Session switch": the live cwd moves before Ctrl+R is pressed. The open
  // captures the directory, not a later live read.
  liveCwd = '/work/b'
  vt.sendInput('\x12') // Ctrl+R
  await waitFor(() => strip(vt.getViewport()).includes('prompt from b'))
  // A sessionless Remote open defaults to All, not Directory.
  assert.ok(strip(vt.getViewport()).includes('prompt from a'),
    'the sessionless All scope includes every directory')
  liveCwd = '/work/a'
  vt.sendInput('\t') // All -> Directory (captured /work/b)
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return frame.includes('prompt from b') && !frame.includes('prompt from a')
  })
  assert.deepEqual(port.searchCalls[0], { scope: 'all', query: '', limit: 25 })
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'directory', cwd: '/work/b', query: '', limit: 25 })
  vt.sendInput('\x1b') // Esc closes the seat
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()))
  // The NEXT open captures the moved live cwd.
  vt.sendInput('\x12')
  await waitFor(() => strip(vt.getViewport()).includes('prompt from a'))
  vt.sendInput('\t')
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return frame.includes('prompt from a') && !frame.includes('prompt from b')
  })
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'directory', cwd: '/work/a', query: '', limit: 25 })
})

test('Ctrl+R captures the session identity at OPEN time (a session switch moves the scope)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const port = new StubReadPort([
    row('prompt from A', 1, '/work/a', 'ses_a'),
    row('prompt from B', 2, '/work/a', 'ses_b'),
  ])
  let liveSessionId: string | undefined = 'ses_a'
  const { vt } = await makeApp(life, {
    read: port,
    captureHistoryScope: () => {
      const capturedId = liveSessionId
      const current = () => liveSessionId === capturedId
      return {
        sessionId: capturedId,
        isCurrent: current,
        remote: remoteScope({ initialScope: 'session', isCurrent: current }),
      }
    },
  })
  vt.sendInput('\x12') // Ctrl+R
  await waitFor(() => strip(vt.getViewport()).includes('prompt from A'))
  assert.ok(!strip(vt.getViewport()).includes('prompt from B'),
    'the session scope must filter by the LIVE session identity')
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'session', sessionId: 'ses_a', query: '', limit: 25 })
  vt.sendInput('\x1b') // Esc closes the seat
  await vt.waitForRender()
  // "Session switch": the live identity moves before the next Ctrl+R.
  liveSessionId = 'ses_b'
  vt.sendInput('\x12')
  await waitFor(() => strip(vt.getViewport()).includes('prompt from B'))
  assert.ok(!strip(vt.getViewport()).includes('prompt from A'),
    'the reopened seat must search the NEW session, not the construction snapshot')
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'session', sessionId: 'ses_b', query: '', limit: 25 })
})

test('Ctrl+R Session scope searches the session across cwds; Enter fills the draft and Directory stays single-cwd', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // The SAME session submitted from two working directories.
  const port = new StubReadPort([
    row('current cwd prompt', 1, '/work/a', 'ses_a'),
    row('old cwd prompt', 2, '/work/b', 'ses_a'),
    row('other session in old cwd', 3, '/work/b', 'ses_b'),
  ])
  const { vt, app, submitted } = await makeApp(life, {
    read: port,
    sessionId: 'ses_a',
    directory: { available: true, cwd: '/work/a' },
  })
  app.setDraft('draft before history')
  await vt.waitForRender()
  vt.sendInput('\x12') // Ctrl+R — a live session opens in Session scope
  // The old-cwd row of THIS session and its verified exact body are ready,
  // while the other session's row in the same old-cwd file is never eligible.
  await waitForHistoryReady(vt, 'old cwd prompt')
  const sessionFrame = strip(vt.getViewport())
  assert.ok(sessionFrame.includes('current cwd prompt'), 'the live-cwd row is listed too')
  assert.ok(!sessionFrame.includes('other session in old cwd'), 'another session never leaks into Session scope')
  assert.deepEqual(port.searchCalls[0], { scope: 'session', sessionId: 'ses_a', query: '', limit: 25 })
  vt.sendInput('\r') // Enter accepts the newest row (ts 2, from /work/b)
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'old cwd prompt', 'Enter restores the cross-cwd row into the CURRENT draft')
  assert.deepEqual(submitted, [], 'accepting history never submits')
  // Reopen and switch to Current Directory: only the live Host cwd's rows are shown.
  vt.sendInput('\x12')
  await waitFor(() => strip(vt.getViewport()).includes('old cwd prompt'))
  vt.sendInput('\t') // Tab: Session -> Directory
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return frame.includes('current cwd prompt') && !frame.includes('old cwd prompt')
  })
  assert.deepEqual(port.searchCalls.at(-1), { scope: 'directory', cwd: '/work/a', query: '', limit: 25 })
  const directoryFrame = strip(vt.getViewport())
  assert.ok(directoryFrame.includes('current cwd prompt'), 'Directory shows the live cwd rows')
  assert.ok(!directoryFrame.includes('old cwd prompt'), 'Directory never includes another cwd\'s rows')
  vt.sendInput('\x1b') // Esc
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'old cwd prompt', 'Esc leaves the draft untouched')
  assert.deepEqual(submitted, [])
})

test('Ctrl+R on a TINY terminal (8 rows) keeps the header and Esc usable', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app } = await makeApp(life, {
    historyRows: [row('fix nginx reload', 3, '/work/a')],
    columns: 80,
    terminalRows: 8,
  })
  vt.sendInput('\x12') // Ctrl+R
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return frame.includes('Input History') && frame.includes('Esc cancel')
  })
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()))
  vt.sendInput('edit')
  assert.equal(app.getDraft(), 'edit')
})

test('Alt+C copies the selected entry through the app clipboard owner', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app, copied, tasks } = await makeApp(life)
  vt.sendInput('\x12')
  await vt.waitForRender()
  await waitForHistoryReady(vt, 'fix nginx reload')
  vt.sendInput('\x1bc') // Alt+C
  await vt.waitForRender()
  assert.equal(tasks.length, 1)
  await tasks[0]
  assert.deepEqual(copied, ['fix nginx reload'], 'Alt+C copies the exact stored prompt')
  assert.equal(app.getDraft(), '', 'copying must never accept into the editor')
})

test('a second Ctrl+R while the seat is open is a no-op (ONE History instance)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app } = await makeApp(life)
  vt.sendInput('\x12')
  await vt.waitForRender()
  vt.sendInput('nginx')
  await waitFor(() => {
    const frame = strip(vt.getViewport())
    return frame.includes('fix nginx reload')
      && !frame.includes('old prompt from yesterday')
      && frame.includes('Enter use')
      && frame.includes('Alt+C copy')
  })
  const panel = app.focusedComponentForTest()
  vt.sendInput('\x12') // a second Ctrl+R
  await vt.waitForRender()
  assert.equal(app.focusedComponentForTest(), panel)
  assert.ok(strip(vt.getViewport()).includes('Search: > nginx'), 'the SAME seat keeps its query')
})

test('a pending Approval REFUSES Ctrl+R (silent no-op, approval untouched)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app } = await makeApp(life)
  const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'block the history?' })
  await vt.waitForRender()
  assert.ok(strip(vt.getViewport()).includes('block the history?'), 'the approval owns the seat')
  vt.sendInput('\x12') // Ctrl+R while the approval is pending
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'a refused request must not paint History')
  assert.ok(strip(vt.getViewport()).includes('block the history?'), 'the approval is untouched')
  vt.sendInput('y')
  assert.equal(await approval, 'allowed-once')
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'the refused History never appears after the approval settles')
})

test('a clipboard failure reports Copy failed, and a settle after the seat closed stays silent', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const notices: string[] = []
  const payloads: string[] = []
  let mode: 'fail' | 'deferred' = 'fail'
  let release: ((ok: boolean) => void) | undefined
  const deferred = new Promise<boolean>((resolve) => { release = resolve })
  const { vt, app, tasks } = await makeApp(life, {
    cwd: '/work/a',
    copySelection: text => { payloads.push(text); return mode === 'fail' ? Promise.resolve(false) : deferred },
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text: string, kind?: 'info' | 'error'): void => {
    notices.push(text)
    originalNotify(text, kind)
  }
  vt.sendInput('\x12')
  await vt.waitForRender()
  await waitForHistoryReady(vt, 'fix nginx reload')
  vt.sendInput('\x1bc') // Alt+C — the clipboard capability answers `false`
  await vt.waitForRender()
  await tasks[0]
  assert.ok(notices.includes('Copy failed'), 'a rejected clipboard write is reported through the owned diagnostic')

  // A copy whose settlement lands AFTER the seat closed must not notify.
  mode = 'deferred'
  vt.sendInput('\x1b') // Esc closes the seat (the copy above already settled)
  await vt.waitForRender()
  vt.sendInput('\x12')
  await vt.waitForRender()
  await waitForHistoryReady(vt, 'fix nginx reload')
  vt.sendInput('\x1bc') // Alt+C — the payload is captured now, the write is pending
  await vt.waitForRender()
  assert.deepEqual(payloads, ['fix nginx reload', 'fix nginx reload'])
  assert.equal(tasks.length, 2)
  vt.sendInput('\x1b') // Esc closes the seat before the clipboard settles
  await vt.waitForRender()
  const settledBefore = notices.length
  release?.(true)
  await tasks[1]
  assert.equal(notices.length, settledBefore,
    'a stale copy settle must not notify over a closed/replacement surface')
})

test('a REAL large-paste registry entry survives a History round trip (expanded payload identity)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { vt, app, submitted } = await makeApp(life)
  // A REAL large paste through the fork editor's bracketed-paste path: >10 lines
  // makes the editor store the payload in its paste REGISTRY and insert a marker
  // token (never an inline body).
  const body = Array.from({ length: 40 }, (_, index) => `pasted line ${index}`).join('\n')
  vt.sendInput(`before \x1b[200~${body}\x1b[201~ after`)
  await vt.waitForRender()
  // The RAW document carries the registry marker; the production WIRE form
  // (`getDraft`, the submit/steer source) carries the expanded payload.
  const document = app.seatTextForTest()
  const expanded = app.getDraft()
  assert.match(document, /\[paste #\d+ \+40 lines\]/, `the editor must create a REAL marker token:\n${document}`)
  assert.equal(expanded, 'before ' + body + ' after')
  assert.ok(!expanded.includes('[paste #'), 'the wire form never carries registry-bound marker text')
  const cursorBefore = (app as unknown as { editor: { getCursor(): unknown } }).editor.getCursor()

  vt.sendInput('\x12') // Ctrl+R
  await vt.waitForRender()
  assert.ok(panelVisible(vt.getViewport()), 'the History seat opens over the pasted draft')
  vt.sendInput('\x1b') // Esc
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), document,
    'the marker document survives a History round trip byte for byte')
  assert.equal(app.getDraft(), expanded,
    'the paste REGISTRY entry still resolves to the same full payload (the editor was never rebuilt)')
  assert.deepEqual((app as unknown as { editor: { getCursor(): unknown } }).editor.getCursor(), cursorBefore,
    'the cursor is untouched')
  assert.deepEqual(submitted, [], 'cancelling never submits the expanded paste')
})

test('currentness: a copy settling while the seat is PARKED notifies nothing', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const notices: string[] = []
  let release: ((ok: boolean) => void) | undefined
  const deferred = new Promise<boolean>((resolve) => { release = resolve })
  const payloads: string[] = []
  const { vt, app, tasks } = await makeApp(life, {
    cwd: '/work/a',
    copySelection: text => { payloads.push(text); return deferred },
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text: string, kind?: 'info' | 'error'): void => {
    notices.push(text)
    originalNotify(text, kind)
  }
  vt.sendInput('\x12')
  await vt.waitForRender()
  await waitForHistoryReady(vt, 'fix nginx reload')
  vt.sendInput('\x1bc') // Alt+C: the payload is captured, the clipboard write is pending
  await vt.waitForRender()
  assert.deepEqual(payloads, ['fix nginx reload'])
  const question = app.askQuestions([{ id: 'q1', question: 'park during the copy?', options: [{ label: 'Yes' }] }])
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'the Question parks (and hides) the History seat')
  release?.(true)
  assert.equal(tasks.length, 1)
  await tasks[0]
  assert.deepEqual(notices, [], 'a copy that settles while the seat is PARKED is not visible feedback')
  vt.sendInput('\r')
  vt.sendInput('\r')
  await question
  await vt.waitForRender()
  assert.ok(panelVisible(vt.getViewport()), 'the parked seat is restored for the SAME tenant')
})

test('currentness: a session switch while a search is in flight never publishes the old session page', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  let resolveSearch: ((response: HistorySearchResponse) => void) | undefined
  const pending = new Promise<HistorySearchResponse>((resolve) => {
    resolveSearch = resolve
  })
  const scopes: (string | undefined)[] = []
  const newRow = row('new session row', 2, '/work/a', 'ses_b')
  const read: HistorySearchReadPort = {
    search: async (request: HistorySearchRequest) => {
      scopes.push(request.scope === 'session' ? request.sessionId : request.scope)
      if (request.scope === 'session' && request.sessionId === 'ses_a') return pending
      return { kind: 'ready', generation: 'gen-b', items: [stubItem(newRow)], nextCursor: null }
    },
    readText: async (request: HistoryReadTextRequest, signal: AbortSignal) => {
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const item = stubItem(newRow)
      if (request.sessionId !== item.sessionId || request.messageId !== item.messageId) {
        return { kind: 'unavailable', reason: 'not-found' }
      }
      const text = newRow.content
      const chunk = text.slice(request.offset, request.offset + request.limit)
      const nextOffset = request.offset + chunk.length < text.length ? request.offset + chunk.length : null
      return { kind: 'ready', chunk, nextOffset, contentLength: text.length }
    },
    readSessionRecall: async (request: HistorySessionRecallRequest) => ({
      kind: 'ready', sessionId: request.sessionId, items: [],
    }),
  }
  let liveSessionId: string | undefined = 'ses_a'
  const { vt, app } = await makeApp(life, {
    read,
    captureHistoryScope: () => {
      const capturedId = liveSessionId
      const current = () => liveSessionId === capturedId
      return {
        sessionId: capturedId,
        isCurrent: current,
        remote: remoteScope({ initialScope: 'session', isCurrent: current }),
      }
    },
  })
  vt.sendInput('\x12') // Ctrl+R: the captured subject is ses_a
  await vt.waitForRender()
  await waitFor(() => panelVisible(vt.getViewport()))
  assert.deepEqual(scopes, ['ses_a'])
  // The session is replaced BEFORE the search settles.
  liveSessionId = 'ses_b'
  resolveSearch?.({
    kind: 'ready',
    generation: 'gen-a',
    items: [stubItem(row('previous session row', 1, '/work/a', 'ses_a'))],
    nextCursor: null,
  })
  await pending
  await waitFor(() => !panelVisible(vt.getViewport()))
  assert.ok(!strip(vt.getViewport()).includes('previous session row'),
    'a page resolved for the previous session is never published')
  assert.ok(!strip(vt.getViewport()).includes('Loading history'),
    'dropping the stale page also repaints the loading state away')
  // The stale seat is INERT (no acceptance, no copy, no pointer action)…
  assert.equal(app.getDraft(), '', 'the stale seat accepts nothing')
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'Enter on a stale seat is inert')
  // …and the next keystroke lands in the NEW session's editor.
  vt.sendInput('a')
  await vt.waitForRender()
  assert.ok(!panelVisible(vt.getViewport()), 'the stale seat is retired')
  assert.equal(app.getDraft(), 'a', 'the retired seat lets the key reach the new session editor')
  // The lease was really released: a fresh Ctrl+R captures the NEW session.
  vt.sendInput('\x12')
  await waitForHistoryReady(vt, 'new session row')
  assert.deepEqual(scopes, ['ses_a', 'ses_b'])
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'new session row')
})

test('currentness: a copy settling after a SESSION SWITCH notifies nothing', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const notices: string[] = []
  const payloads: string[] = []
  let release: ((ok: boolean) => void) | undefined
  const deferred = new Promise<boolean>((resolve) => { release = resolve })
  let liveSessionId: string | undefined = 'ses_a'
  const { vt, app, tasks } = await makeApp(life, {
    read: new StubReadPort([row('fix nginx reload', 3, '/work/a', 'ses_a')]),
    copySelection: text => { payloads.push(text); return deferred },
    captureHistoryScope: () => {
      const capturedId = liveSessionId
      const current = () => liveSessionId === capturedId
      return {
        sessionId: capturedId,
        isCurrent: current,
        remote: remoteScope({ initialScope: 'session', isCurrent: current }),
      }
    },
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text: string, kind?: 'info' | 'error'): void => {
    notices.push(text)
    originalNotify(text, kind)
  }
  vt.sendInput('\x12')
  await vt.waitForRender()
  await waitForHistoryReady(vt, 'fix nginx reload')
  vt.sendInput('\x1bc') // Alt+C: the payload is captured for ses_a, the clipboard write is pending
  await vt.waitForRender()
  assert.deepEqual(payloads, ['fix nginx reload'])
  // The session is replaced while the copy is in flight, with NO further input
  // (so the tenant has not been retired by a revalidation entry yet).
  liveSessionId = 'ses_b'
  release?.(true)
  assert.equal(tasks.length, 1)
  await tasks[0]
  assert.deepEqual(notices, [],
    'a copy started for the previous session must not report its outcome over the new session')
})

test('a throwing PiTui History close releases the preserved Remote scope exactly once and writes no draft', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  let disposed = 0
  const remote = remoteScope({ initialScope: 'all', dispose: () => { disposed += 1 } })
  const remoteRow = {
    id: 'ses-a\u0000m1', sessionId: 'ses-a', messageId: 'm1', firstEventSeq: 1,
    acceptedAt: 1, effectiveCwd: null, preview: 'restored exact text',
    contentLength: 'restored exact text'.length,
    contentSha256: '0'.repeat(64), hasNonText: false,
  }
  let closes = 0
  class ExplodingSeat {
    open(): void {}
    setQuery(): void {}
    setScope(): void {}
    select(): void {}
    more(): void {}
    retry(): void {}
    subscribe(): () => void { return () => {} }
    view() {
      return {
        serial: 1, queryRevision: 1, pageRevision: 1, scope: 'all' as const, query: '', status: 'ready' as const,
        message: '', rows: [remoteRow], selectedId: remoteRow.id, hasMore: false, moreLoading: false,
        directory: remote.directory(),
        body: { kind: 'ready' as const, row: remoteRow, text: 'restored exact text', hasNonText: false },
      }
    }
    close(): void {
      closes += 1
      throw new Error('close exploded')
    }
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    captureHistoryScope: () => ({ sessionId: undefined, isCurrent: () => true, remote }),
    historySearchRead: { search: async () => { throw new Error('not used') }, readText: async () => { throw new Error('not used') } },
    historySearchDiag: QUIET_DIAG,
    historySeatFactory: () => new ExplodingSeat(),
  })
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  await vt.waitForRender()
  app.openHistorySearch()
  await vt.waitForRender()
  assert.throws(() => vt.sendInput('\r'), /close exploded/)
  await vt.waitForRender()
  assert.equal(closes, 1, 'the seat close is attempted once')
  assert.equal(disposed, 1, 'the preserved Remote scope is released exactly once through the finally')
  assert.equal(app.getDraft(), '', 'the failed close never writes the old Restore draft')
})
