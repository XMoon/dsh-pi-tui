/**
 * Phase 3B / B3-B L6: the History editor-seat tenant's Session lifecycle
 * (plan §2 LIFECYCLE/CURRENTNESS/PUBLISH/FOCUS, §5 H3B-01..H3B-12).
 *
 * The fixture composes the REAL production pieces:
 * - `createSessionOwnershipCore` + `createSessionScopeAuthority` (the ONE
 *   Session owner/generation authority) and `bindSessionRuntime` (the real
 *   ordinary-transition / fork / first-session publication path) drive the app
 *   exactly like `src/app/bootstrap.ts` does: `captureHistoryScope` is the same
 *   one-line `sessionScope.capture()` bridge and the ownership core's
 *   `resetForGeneration` hook calls `app.retireStaleHistorySeat()` — the two
 *   production History-retirement entries.
 * - a real `TuiApp` over the real `VirtualTerminal`, the real History
 *   editor-seat tenant (`HistoryPanel`), the real Question / Approval / Save
 *   Location blockers and the real `EditorRegistry` plugin-editor handoff.
 *
 * Substitutes (deliberately minimal, bottom-of-stack IO only): the opaque
 * `owners` mapping, the `retirement` port and the `lifecycle` open/fork, plus
 * a structural scripted `HistorySearchReadPort` feeding the official
 * `createRemoteHistorySeat`. There is deliberately NO DSH Host/wire here —
 * History writes nothing Host-side.
 *
 * Owner publication itself is NEVER faked: `core.setCurrentOwner` runs inside
 * the real `runOrdinaryCommit` / `runForkCommit` / `runFirstSessionCommit` via
 * `bindSessionRuntime`.
 * @module @xmoon76/dsh-pi-tui/history-seat-lifecycle.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, test, vi } from 'vitest'
import { EditorRegistry } from '../../src/extension/internal/editor-registry.ts'
import type { ExtensionEditor } from '../../src/extension/public-types.ts'
import {
  createSessionOwnershipCore,
  type SessionOwnershipCore,
} from '../../src/app/session/ownership-core.ts'
import {
  createSessionScopeAuthority,
  type SessionScopeAuthority,
} from '../../src/app/session/scope.ts'
import {
  bindSessionRuntime,
  type SessionRuntime,
  type SessionRuntimeSurface,
} from '../../src/app/session/runtime.ts'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import type { SessionOwnerRef } from '../../src/app/session/subject.ts'
import type { SessionOwnerRetirement } from '../../src/app/session/owner-access.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import type { OwnedTaskOptions } from '../../src/runtime/process/tasks.ts'
import type { RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import { createRemoteHistorySeat, type RemoteHistorySeatOptions } from '../../src/runtime/history-search-seat.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type {
  HistorySearchItem,
  HistorySearchRequest,
  HistorySearchResponse,
} from '../../src/runtime/history-search-dto.ts'
import { HistoryPanel } from '../../src/tui/panels/history-panel.ts'
import type { SaveLocationDeps, SaveLocationResult } from '../../src/tui/interaction/save-location.ts'
import { TuiApp, type HistoryOpenScope, type OwnedRunner } from '../../src/tui-app.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Every TuiApp built here is disposed after each test — the vendored fork
 * keybindings are a process-global slot (see `src/tui/process-slot.ts`). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const fakeDiag: Diag = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
}

const strip = (lines: readonly string[]): string =>
  lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')

const panelVisible = (vt: VirtualTerminal): boolean =>
  vt.getViewport().some(line => line.includes('Input History'))

async function waitFor(probe: () => boolean, maxMs = 2000): Promise<void> {
  await vi.waitFor(() => assert.ok(probe(), 'expected History state'), { timeout: maxMs })
}

/** The selected row is painted AND its exact Remote body is verified (the
 *  Preview notice is gone and the exact-body actions are offered). */
async function waitForHistory(vt: VirtualTerminal, content: string): Promise<void> {
  await waitFor(() => {
    const viewport = strip(vt.getViewport())
    return viewport.includes(content)
      && viewport.includes('Enter use')
      && !viewport.includes('Loading full text…')
  })
}

// ---------------------------------------------------------------------------
// The ONE History dispose probe: the real panel's caller-owned cleanup path.
// ---------------------------------------------------------------------------

interface HistoryDisposeProbe {
  /** Every `HistoryPanel.dispose()` attempt (a double close would count twice). */
  count(): number
  /** Make the NEXT real dispose run its effect, then throw exactly `value`. */
  armThrow(value: unknown): void
  restore(): void
}

/**
 * Count the real `HistoryPanel.dispose()` entries (the ONE lease-close sink) and
 * optionally inject the shape of a throwing caller cleanup. The original is
 * saved UNBOUND and re-invoked with `original.call(this)` — never `.bind` — so
 * the production method keeps its own receiver and no default branch can hide.
 */
function probeHistoryPanelDispose(life: TestLifecycle): HistoryDisposeProbe {
  const original = HistoryPanel.prototype.dispose
  let count = 0
  let pending: { value: unknown } | undefined
  HistoryPanel.prototype.dispose = function patchedDispose(this: HistoryPanel): void {
    count += 1
    const armed = pending
    pending = undefined
    original.call(this)
    if (armed !== undefined) throw armed.value
  }
  const restore = (): void => { HistoryPanel.prototype.dispose = original }
  life.defer(restore)
  return {
    count: () => count,
    armThrow: (value) => { pending = { value } },
    restore,
  }
}

// ---------------------------------------------------------------------------
// Remote History IO substitutes (the official seat over scripted reads only).
// ---------------------------------------------------------------------------

interface StaticRow { readonly content: string; readonly ts: number }

const REMOTE_HISTORY_DEBOUNCE_MS = 5

function contentSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function historySearchItem(row: StaticRow, index: number): HistorySearchItem {
  return {
    sessionId: 'session-history',
    messageId: `message-${String(index)}`,
    firstEventSeq: index + 1,
    acceptedAt: row.ts,
    effectiveCwd: '/work/a',
    preview: row.content,
    contentLength: row.content.length,
    contentSha256: contentSha256(row.content),
    hasNonText: false,
  }
}

/** The real seat factory with a deterministic short debounce for these cases. */
function createHistorySeat(options: RemoteHistorySeatOptions): ReturnType<typeof createRemoteHistorySeat> {
  return createRemoteHistorySeat({ ...options, debounceMs: REMOTE_HISTORY_DEBOUNCE_MS })
}

/** A structural Remote scope derived from a real captured authority predicate. */
function createHistoryScope(
  sessionId: string | undefined,
  isCurrent: () => boolean,
): RemoteHistoryOpenScope {
  let disposed = false
  const listeners = new Set<() => void>()
  return {
    initialScope: sessionId === undefined ? 'all' : 'session',
    directory: () => ({ available: false, reason: 'directory-unavailable' }),
    isCurrent: () => !disposed && isCurrent(),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {
      disposed = true
      listeners.clear()
    },
  }
}

interface ScriptedReadPort extends HistorySearchReadPort {
  readonly requests: HistorySearchRequest[]
  readonly signals: AbortSignal[]
}

/** A deterministic in-memory read port that filters like the real seat. */
function filterReadPort(rows: readonly StaticRow[]): ScriptedReadPort {
  const indexed = rows.map((row, index) => ({ row, item: historySearchItem(row, index) }))
  const texts = new Map(indexed.map(({ row, item }) => [`${item.sessionId}\u0000${item.messageId}`, row.content]))
  const requests: HistorySearchRequest[] = []
  const signals: AbortSignal[] = []
  return {
    requests,
    signals,
    async search(request, signal) {
      requests.push(request)
      signals.push(signal)
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const items = indexed
        .filter(({ row }) => request.query === '' || row.content.includes(request.query))
        .map(({ item }) => item)
      return { kind: 'ready', generation: 'gen-1', items, nextCursor: null }
    },
    async readText(request, signal) {
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const text = texts.get(`${request.sessionId}\u0000${request.messageId}`)
      if (text === undefined) return { kind: 'unavailable', reason: 'not-found' }
      const chunk = text.slice(request.offset, request.offset + request.limit)
      const nextOffset = request.offset + chunk.length < text.length ? request.offset + chunk.length : null
      return { kind: 'ready', chunk, nextOffset, contentLength: text.length }
    },
    async readSessionRecall(request) {
      return { kind: 'ready', sessionId: request.sessionId, items: [] }
    },
  }
}

interface DeferredReadPort {
  readonly port: HistorySearchReadPort
  requests(): readonly HistorySearchRequest[]
  signals(): readonly AbortSignal[]
  settle(response: HistorySearchResponse): void
  fail(error: unknown): void
}

/** A controllable read port: each search pends until the test settles it. */
function deferredReadPort(): DeferredReadPort {
  const requests: HistorySearchRequest[] = []
  const signals: AbortSignal[] = []
  const pending: Array<{ resolve: (response: HistorySearchResponse) => void; reject: (error: unknown) => void }> = []
  const port: HistorySearchReadPort = {
    search: (request, signal) => {
      requests.push(request)
      signals.push(signal)
      return new Promise<HistorySearchResponse>((resolve, reject) => { pending.push({ resolve, reject }) })
    },
    async readText() {
      return { kind: 'unavailable', reason: 'not-found' }
    },
    async readSessionRecall(request) {
      return { kind: 'ready', sessionId: request.sessionId, items: [] }
    },
  }
  const settle = (response: HistorySearchResponse): void => {
    const next = pending.shift()
    assert.ok(next !== undefined, 'settling the read port requires one pending search')
    next.resolve(response)
  }
  const fail = (error: unknown): void => {
    const next = pending.shift()
    assert.ok(next !== undefined, 'fail() requires one pending search')
    next.reject(error)
  }
  return { port, requests: () => requests, signals: () => signals, settle, fail }
}

// ---------------------------------------------------------------------------
// The Session fixture: real ownership core + real scope + real runtime.
// ---------------------------------------------------------------------------

interface SessionFixture {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly core: SessionOwnershipCore
  readonly runtime: SessionRuntime
  /** Every `HistoryOpenScope` the app captured, in open order (the REAL capture + Remote scope). */
  readonly captures: HistoryOpenScope[]
  /** The generation-reset retirement observations (owner not yet published). */
  readonly resetRetires: Array<{ generation: number; ownerId: string | undefined; focusSeat: string }>
  /** The publishOwner-seam retirement observations (owner published). */
  readonly publicationRetires: Array<{ sessionId: string | undefined; focusSeat: string }>
  readonly copied: string[]
  readonly notices: string[]
  /** Publish one owner synchronously through the REAL resume commit shape. */
  publish(sessionId: string): void
  /** Fail the NEXT ordinary commit at the pre-publication `resetSubmitLatency`. */
  armResetSubmitLatencyFailure(): void
  /** Fail the owner metadata lookup for `sessionId` (post-bump, pre-publication). */
  armCompletionIdentityFailure(sessionId: string): void
}

function buildSessionFixture(life: TestLifecycle, options: {
  read: HistorySearchReadPort
  copySelection?: (text: string) => Promise<boolean>
  runOwned?: OwnedRunner
}): SessionFixture {
  const vt = new VirtualTerminal(80, 24)
  const ownerIds = new Map<SessionOwnerRef, string>()
  const copied: string[] = []
  const notices: string[] = []

  let disposed = false
  let failResetSubmitLatency = false
  let failCompletionFor: string | undefined

  const fromHandle = (handle: { session: { id: string } }): SessionOwnerRef => {
    // Every lifecycle handle is a FRESH owner ref: a same-id reopen is a NEW
    // ownership generation (the exact A→B→A discriminator).
    const owner = {} as SessionOwnerRef
    ownerIds.set(owner, handle.session.id)
    return owner
  }

  let app!: TuiApp
  let core!: SessionOwnershipCore

  const captures: HistoryOpenScope[] = []
  const resetRetires: SessionFixture['resetRetires'] = []
  const publicationRetires: SessionFixture['publicationRetires'] = []

  core = createSessionOwnershipCore({
    isSurfaceDisposed: () => disposed,
    // The bootstrap's `createSessionOwnershipCore({ resetForGeneration })` hook:
    // the authoritative generation has ALREADY moved when this runs, so a same-
    // owner bump (and a post-bump pre-publication failure) expires the captured
    // scope here. This is the production entry, not a test-only close.
    resetForGeneration: () => {
      app.retireStaleHistorySeat()
      resetRetires.push({
        generation: core.generation(),
        ownerId: core.currentSessionId(),
        focusSeat: app.focusSeatForTest(),
      })
    },
  })

  // The EXACT `src/app/bootstrap.ts` bridge: ONE atomic capture, handed to the
  // TUI as `{ sessionId, isCurrent }`; no string fallback exists.
  const sessionScope: SessionScopeAuthority = createSessionScopeAuthority({
    current: () => {
      const subject = core.subject()
      if (subject === undefined) {
        return { subject: undefined, sessionId: undefined, generation: core.generation() }
      }
      return { subject, sessionId: core.currentSessionId()!, generation: core.generation() }
    },
    isSubjectCurrent: subject => core.isSubjectCurrent(subject),
  })

  const surface: SessionRuntimeSurface = {
    warnRetirement: () => {},
    warnRetirementSkipped: () => {},
    isSurfaceDisposed: () => disposed,
    beginOpening: () => ({}),
    clearOpening: () => {},
    settlePendingQueueRecalls: () => {},
    settleLocalSubmitAck: () => {},
    resetSubmitLatency: () => {
      if (!failResetSubmitLatency) return
      failResetSubmitLatency = false
      throw new Error('commit seam exploded before publication')
    },
    setCompletionOwner: () => {},
    initLiveSession: async () => {},
    refreshLiveCatalog: async () => {},
    reportSwitch: () => {},
    clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    // The real app entry (the mounted surface half of the publication).
    beginInputHistoryScope: (owner) => { app.beginInputHistoryScope(owner) },
    bindInputRecallScope: () => {},
    // The real publication-commit retirement, with an in-commit observation:
    // the focus seat AFTER the app retired, still inside the synchronous
    // publishOwner section (before any post-commit await).
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {
      app.retireStaleHistorySeat()
      publicationRetires.push({
        sessionId: core.currentSessionId(),
        focusSeat: app.focusSeatForTest(),
      })
    },
    withdrawReplacedPresentation: () => {},
    reportSwitchFailure: () => {},
    warnCommittedDurability: () => {},
    launchComposition: async () => ({ composition: {} }),
    setResumeFailure: () => {},
    clearResumeFailure: () => {},
    reportFirstSessionCreateFailure: () => {},
    notifyResumeFailure: () => {},
    newSessionId: () => 'session-first',
    currentOpening: () => undefined,
    resetOpening: () => {},
  }

  const owners = {
    fromHandle: (handle: { session: { id: string } }): SessionOwnerRef => fromHandle(handle),
    sessionId: (owner: SessionOwnerRef): string => {
      const id = ownerIds.get(owner)
      if (id === undefined) throw new Error('unknown SessionOwnerRef')
      return id
    },
    completionIdentity: (owner: SessionOwnerRef): string | undefined => {
      const id = owners.sessionId(owner)
      if (failCompletionFor === id) {
        failCompletionFor = undefined
        throw new Error('completionIdentity exploded before publication')
      }
      return `completion:${id}`
    },
  }

  const retirement: SessionOwnerRetirement = {
    whenIdleOrAbort: async () => false,
    cancel: async () => ({ kind: 'committed', value: undefined }),
    retire: async () => ({ failures: [], durabilityFailure: undefined }),
  }

  const lifecycle = {
    resolveWorkspace: async () => ({ workspaceId: 'ws-a', path: '/work/a' }),
    create: async () => { throw new Error('unexpected create in this fixture') },
    open: async (request: { sessionId: string }) => ({
      ownership: 'current' as const,
      outcome: { kind: 'opened' as const, handle: { session: { id: request.sessionId } } },
    }),
    fork: async () => { throw new Error('unexpected fork in this fixture') },
  }

  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    ...(options.runOwned === undefined ? {} : { runOwned: options.runOwned }),
  }, {
    historySearchRead: options.read,
    historySearchDiag: fakeDiag,
    historySeatFactory: createHistorySeat,
    ...(options.copySelection === undefined ? {} : { copySelection: options.copySelection }),
    captureHistoryScope: () => {
      const scope = sessionScope.capture()
      const isCurrent = (): boolean => sessionScope.isCurrent(scope)
      const pair: HistoryOpenScope = {
        sessionId: scope.sessionId,
        isCurrent,
        remote: createHistoryScope(scope.sessionId, isCurrent),
      }
      captures.push(pair)
      return pair
    },
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text: string, kind?: 'info' | 'error'): void => {
    notices.push(text)
    originalNotify(text, kind)
  }
  startedApps.add(app)
  life.defer(() => app.stop())

  const runtime = bindSessionRuntime(core, {
    owners,
    retirement,
    lifecycle,
    workspaceNextIntent: createWorkspaceNextIntentOwner('/work/a', 'manual'),
    lifecycleSignal: new AbortController().signal,
    surface,
    isScopeCurrent: scope => sessionScope.isCurrent(scope),
    archiveEligibility: () => 'current',
    captureScope: () => sessionScope.capture(),
    diag: fakeDiag,
  })

  return {

    vt,
    app,
    core,
    runtime,
    captures,
    resetRetires,
    publicationRetires,
    copied,
    notices,
    publish: (sessionId) => {
      runtime.publishResumedOwner({ session: { id: sessionId } }, () => undefined)
    },
    armResetSubmitLatencyFailure: () => { failResetSubmitLatency = true },
    armCompletionIdentityFailure: (sessionId) => { failCompletionFor = sessionId },
  }
}

// ---------------------------------------------------------------------------
// The modal fixture: a controllable capture pair (no Session changes happen in
// these tests) but a REAL History tenant and REAL blocking owners.
// ---------------------------------------------------------------------------

interface ModalFixture {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly copied: string[]
  readonly notices: string[]
  readonly captures: HistoryOpenScope[]
  /** Flip the captured scope's currentness (the Session-fence stand-in). */
  setTenantCurrent(value: boolean): void
  /** The History panel that currently owns the seat, or undefined. */
  livePanel(): HistoryPanel | undefined
}

function buildModalFixture(life: TestLifecycle, options: {
  read: HistorySearchReadPort
  registry?: EditorRegistry
  copySelection?: (text: string) => Promise<boolean>
  runOwned?: OwnedRunner
  onProgramStatus?: () => void
}): ModalFixture {
  const vt = new VirtualTerminal(80, 24)
  const copied: string[] = []
  const notices: string[] = []
  const captures: HistoryOpenScope[] = []
  let tenantCurrent = true
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    ...(options.runOwned === undefined ? {} : { runOwned: options.runOwned }),
  }, {
    ...(options.registry === undefined ? {} : { editorRegistry: options.registry }),
    historySearchRead: options.read,
    historySearchDiag: fakeDiag,
    historySeatFactory: createHistorySeat,
    ...(options.copySelection === undefined ? {} : { copySelection: options.copySelection }),
    captureHistoryScope: () => {
      const isCurrent = (): boolean => tenantCurrent
      const pair: HistoryOpenScope = {
        sessionId: undefined,
        isCurrent,
        remote: createHistoryScope(undefined, isCurrent),
      }
      captures.push(pair)
      return pair
    },
    onProgramStatus: options.onProgramStatus,
  })
  const originalNotify = app.notify.bind(app)
  app.notify = (text: string, kind?: 'info' | 'error'): void => {
    notices.push(text)
    originalNotify(text, kind)
  }
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  return {
    vt,
    app,
    copied,
    notices,
    captures,
    setTenantCurrent: (value) => { tenantCurrent = value },
    livePanel: () => {
      const focused = app.focusedComponentForTest()
      return focused instanceof HistoryPanel ? focused : undefined
    },
  }
}

/** A Client-local save-location deps set with no real filesystem. */
function saveDeps(): SaveLocationDeps {
  return {
    resolveDirectory: (input) => input === './' ? '/tmp/dsh-b3b-out' : input,
    isDirectory: () => true,
    targetExists: () => false,
    complete: async () => null,
  }
}

function askSave(app: TuiApp): Promise<SaveLocationResult> {
  return app.askSaveLocation(
    { title: 'Save session archive', filename: 'dsh-session-abc.zip', initialDirectory: './' },
    saveDeps(),
  )
}

/** The hidden host editor's cursor (the draft/cursor round-trip witness). */
function hostCursor(app: TuiApp): unknown {
  return (app as unknown as { editor: { getCursor(): unknown } }).editor.getCursor()
}

/** Open History and return the REAL tenant instance that owns the keyboard. */
async function openHistory(vt: VirtualTerminal, app: TuiApp): Promise<HistoryPanel> {
  vt.sendInput('\x12') // Ctrl+R
  await vt.waitForRender()
  const focused = app.focusedComponentForTest()
  assert.ok(focused instanceof HistoryPanel, 'the History tenant must own the seat')
  return focused
}

/** A plugin editor whose input hook records every semantic event it receives. */
function recordingPluginEditor(state: { text: string; received: string[] }): ExtensionEditor {
  return {
    get component() {
      return { kind: 'text' as const, spans: [{ text: state.text }] }
    },
    getText: () => state.text,
    setText: (text) => { state.text = text },
    getCursor: () => 0,
    setCursor: () => {},
    handleInput: (event) => {
      // Ordinary typing arrives as a `key` (one char per chunk) or as a short
      // printable `text` run; both belong to the plugin's own document here.
      const typed = event.kind === 'text'
        ? event.text
        : event.kind === 'key' && !event.key.ctrl && !event.key.alt && [...event.key.key].length === 1
          ? event.key.key
          : undefined
      if (typed === undefined) return false
      state.received.push(typed)
      state.text += typed
      return true
    },
    dispose: () => {},
  }
}

// ---------------------------------------------------------------------------
// H3B-01: Question FIFO Q1 → Q2
// ---------------------------------------------------------------------------

test('a Question FIFO parks History across Q1→Q2 and restores the same filtered query and selected entry', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const read = filterReadPort([
    { content: 'fix nginx reload', ts: 3 },
    { content: 'old nginx prompt', ts: 1 },
    { content: 'unrelated row', ts: 0 },
  ])
  const h = buildModalFixture(life, { read })
  await h.vt.waitForRender()
  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'fix nginx reload')
  assert.equal(h.captures[0]!.remote?.initialScope, 'all', 'a sessionless open defaults to All')
  assert.equal(h.captures[0]!.remote?.directory().available, false, 'Directory stays unavailable without proof')
  assert.deepEqual(read.requests[0], { scope: 'all', query: '', limit: 25 })
  h.vt.sendInput('nginx')
  await waitFor(() => {
    const viewport = strip(h.vt.getViewport())
    return viewport.includes('old nginx prompt')
      && !viewport.includes('unrelated row')
      && viewport.includes('Results · 2 shown')
  })
  assert.deepEqual(read.requests.at(-1), { scope: 'all', query: 'nginx', limit: 25 })
  h.vt.sendInput('\x1b[B') // select the second (older) row
  await waitForHistory(h.vt, 'old nginx prompt')
  assert.equal(h.app.focusSeatForTest(), 'editor-panel', 'the History tenant owns the derived seat')

  const first = h.app.askQuestions([{ id: 'q1', question: 'first flow?', options: [{ label: 'Yes' }] }])
  const second = h.app.askQuestions([{ id: 'q2', question: 'second flow?', options: [{ label: 'Yes' }] }])
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('first flow?'), 'Q1 owns the seat')
  assert.notEqual(h.app.focusSeatForTest(), 'editor-panel', 'a parked History is not the keyboard owner')
  assert.equal(panel.focused, false, 'the parked tenant lost focus')
  // An ordinary key while Q1 owns the seat must never reach the parked panel.
  h.vt.sendInput('Z')
  await h.vt.waitForRender()
  assert.ok(!strip(h.vt.getViewport()).includes('nginxZ'), 'no key may leak into the parked History query')

  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  assert.deepEqual(await first, [{ id: 'q1', selected: ['Yes'] }])
  await h.vt.waitForRender()
  // The FIFO middle: Q2 takes the seat DIRECTLY — History must stay parked.
  assert.ok(strip(h.vt.getViewport()).includes('second flow?'), 'Q2 owns the seat after Q1 settles')
  assert.notEqual(h.app.focusSeatForTest(), 'editor-panel', 'no History restore between the two flows')
  assert.equal(panel.focused, false, 'no tenant focus between the two flows')

  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  assert.deepEqual(await second, [{ id: 'q2', selected: ['Yes'] }])
  await h.vt.waitForRender()
  assert.equal(h.app.focusedComponentForTest(), panel, 'the LAST settle restores the SAME tenant instance')
  assert.equal(h.app.focusSeatForTest(), 'editor-panel')
  assert.equal(dispose.count(), 0, 'parking must never dispose the tenant')
  assert.ok(strip(h.vt.getViewport()).includes('nginx'))
  assert.ok(!strip(h.vt.getViewport()).includes('nginxZ'))
  assert.ok(!strip(h.vt.getViewport()).includes('unrelated row'))
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'old nginx prompt', 'the actual restored selection is accepted')
  assert.equal(dispose.count(), 1)
})

// ---------------------------------------------------------------------------
// H3B-02: Approval A → B, including the hasPending() handover gap
// ---------------------------------------------------------------------------

test('an Approval A→B FIFO keeps History parked across the hasPending() handover gap', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const gaps: Array<{ seat: string; panelFocused: boolean }> = []
  let armed = false
  const h = buildModalFixture(life, {
    read: filterReadPort([{ content: 'approval park row', ts: 3 }]),
    onProgramStatus: () => {
      if (armed) gaps.push({ seat: h.app.focusSeatForTest(), panelFocused: panel.focused })
    },
  })
  await h.vt.waitForRender()
  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'approval park row')

  const first = h.app.showApprovalPrompt({ toolName: 'bash', reason: 'approval first' })
  const second = h.app.showApprovalPrompt({ toolName: 'fs', reason: 'approval second' })
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('bash'), 'A owns the seat')
  assert.notEqual(h.app.focusSeatForTest(), 'editor-panel', 'the approval parks History')

  armed = true
  h.vt.sendInput('y')
  assert.equal(await first, 'allowed-once')
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('fs'), 'B took the seat after A settled')
  assert.notEqual(h.app.focusSeatForTest(), 'editor-panel', 'no History restore between A and B')
  assert.ok(gaps.length >= 1, 'the settle tail really ran inside the active→next handover window')
  assert.ok(gaps.every(gap => gap.seat !== 'editor-panel' && !gap.panelFocused),
    `the parked History must never regain the seat in the handover gap: ${JSON.stringify(gaps)}`)

  armed = false
  h.vt.sendInput('n')
  assert.equal(await second, 'rejected')
  await h.vt.waitForRender()
  assert.equal(h.app.focusedComponentForTest(), panel, 'the drained queue releases the SAME tenant')
  assert.equal(dispose.count(), 0, 'park/restore must never dispose the tenant')
})

// ---------------------------------------------------------------------------
// H3B-03: Save Location cancel + confirm
// ---------------------------------------------------------------------------

test('a Save Location prompt parks History; cancel and confirm both restore it with draft/cursor/paste registry intact', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildModalFixture(life, { read: filterReadPort([{ content: 'save prompt row', ts: 3 }]) })
  await h.vt.waitForRender()
  // A REAL large paste through the fork editor's bracketed-paste path: the raw
  // document carries the registry marker, the wire form expands it.
  const body = Array.from({ length: 40 }, (_, index) => `pasted line ${index}`).join('\n')
  h.vt.sendInput(`before \x1b[200~${body}\x1b[201~ after`)
  await h.vt.waitForRender()
  const document = h.app.seatTextForTest()
  const expanded = h.app.getDraft()
  const cursor = hostCursor(h.app)
  assert.match(document, /\[paste #1 \+40 lines\]/, 'the editor created a REAL registry marker')

  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'save prompt row')

  // Cancel.
  const cancelled = askSave(h.app)
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('Save session archive'), 'the Save prompt owns the seat')
  assert.ok(!panelVisible(h.vt), 'the parked History is not painted')
  assert.notEqual(h.app.focusSeatForTest(), 'editor-panel')
  h.vt.sendInput('\x1b')
  assert.deepEqual(await cancelled, { kind: 'cancelled' })
  await h.vt.waitForRender()
  assert.equal(h.app.focusedComponentForTest(), panel, 'the cancel restores the SAME History tenant')
  assert.equal(h.app.seatTextForTest(), document, 'cancel leaves the marker document byte-identical')
  assert.equal(h.app.getDraft(), expanded, 'the paste registry still resolves to the same payload')
  assert.deepEqual(hostCursor(h.app), cursor, 'cancel preserves the cursor')

  // Confirm.
  const confirmed = askSave(h.app)
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('Save session archive'), 'the second Save prompt owns the seat')
  h.vt.sendInput('\r')
  assert.deepEqual(await confirmed, { kind: 'selected', directory: '/tmp/dsh-b3b-out', overwrite: false })
  await h.vt.waitForRender()
  assert.equal(h.app.focusedComponentForTest(), panel, 'the confirm restores the SAME History tenant')
  assert.equal(h.app.seatTextForTest(), document, 'confirm leaves the marker document byte-identical')
  assert.equal(h.app.getDraft(), expanded, 'the paste registry still resolves to the same payload')
  assert.deepEqual(hostCursor(h.app), cursor, 'confirm preserves the cursor')
  assert.equal(dispose.count(), 0, 'the park/restore round trips never dispose the tenant')
})

// ---------------------------------------------------------------------------
// H3B-04: a throwing stale-History cleanup during a blocker park
// ---------------------------------------------------------------------------

test('a stale History whose cleanup throws while a Question preempts the seat surfaces the error identity and rolls the owner back once', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildModalFixture(life, { read: filterReadPort([{ content: 'reentrant row', ts: 3 }]) })
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'reentrant row')
  // The captured subject expires (a replaced owner / switched Session): the next
  // re-projection must retire the tenant through its ONE caller cleanup.
  h.setTenantCurrent(false)
  assert.equal(h.captures[0]!.remote?.isCurrent(), false, 'the Remote scope follows the captured tenant currentness')
  const boom = new Error('history seat cleanup boom')
  dispose.armThrow(boom)

  const question = h.app.askQuestions([{ id: 'q1', question: 'never presented?', options: [{ label: 'Yes' }] }])
  let caught: unknown
  try { await question } catch (error) { caught = error }
  assert.equal(caught, boom, 'the ORIGINAL cleanup failure must surface by identity')
  await h.vt.waitForRender()
  assert.equal(dispose.count(), 1, 'the stale tenant is closed exactly once (no double close)')
  assert.ok(!strip(h.vt.getViewport()).includes('never presented?'),
    'the Question whose park failed must not be presented')
  assert.ok(!panelVisible(h.vt), 'the retired History must not stay painted')
  assert.equal(h.app.focusSeatForTest(), 'editor', 'the seat projects the live editor again')

  // No half-committed modal: a fresh Question/Save handoff still works and the
  // History is long gone.
  const healthy = h.app.askQuestions([{ id: 'q2', question: 'healthy after rollback?', options: [{ label: 'Yes' }] }])
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('healthy after rollback?'), 'no half-committed Question may remain')
  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  assert.deepEqual(await healthy, [{ id: 'q2', selected: ['Yes'] }])
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt), 'the retired History never comes back')
})

// ---------------------------------------------------------------------------
// H3B-05: a real A → B publication
// ---------------------------------------------------------------------------

test('a real A→B publication retires the open History seat exactly once before the first new-session frame', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildSessionFixture(life, { read: filterReadPort([{ content: 'session a row', ts: 3 }]) })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  assert.equal(h.captures.length, 0, 'the resume publication opens no History scope')

  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'session a row')
  assert.equal(h.app.focusSeatForTest(), 'editor-panel')
  const captured = h.captures[0]!
  assert.equal(captured.remote?.initialScope, 'session')
  assert.equal(captured.remote?.isCurrent(), true)

  assert.equal(await h.runtime.switchSession('session-b'), undefined, 'the switch committed')
  assert.equal(captured.remote?.isCurrent(), false, 'the retired Remote scope is no longer current')
  // The generation-reset hook already retired the seat while the OLD owner was
  // still current (the bump runs BEFORE publishOwner in `runOrdinaryCommit`).
  assert.equal(h.resetRetires.length, 1, 'exactly one generation reset ran')
  assert.equal(h.resetRetires[0]!.generation, 1, 'the authoritative generation really moved')
  assert.equal(h.resetRetires[0]!.ownerId, 'session-a', 'History closed while the OLD owner was still current')
  assert.notEqual(h.resetRetires[0]!.focusSeat, 'editor-panel', 'the seat left the History tenant at the reset')
  // The publishOwner seam ran too (idempotently) with the NEW owner published.
  assert.equal(h.publicationRetires.length, 1, 'the publication commit retirement ran exactly once')
  assert.equal(h.publicationRetires[0]!.sessionId, 'session-b', 'the new owner was already published')
  assert.notEqual(h.publicationRetires[0]!.focusSeat, 'editor-panel', 'History never owns the seat after the commit')
  assert.equal(dispose.count(), 1, 'the stale seat was disposed exactly once across both entries')

  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt), 'the first new-session frame must not paint the old History')
  assert.equal(h.app.focusSeatForTest(), 'editor')
  assert.equal(h.app.focusedComponentForTest() !== panel, true, 'the old panel owns nothing')

  // Idempotence: a repeated retirement entry is a strict no-op.
  h.app.retireStaleHistorySeat()
  h.app.retireStaleHistorySeat()
  assert.equal(dispose.count(), 1, 'repeated retirement calls never close again')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt))

  // Positive control: a fresh open captures the NEW session.
  const reopened = await openHistory(h.vt, h.app)
  assert.equal(h.captures.at(-1)!.sessionId, 'session-b', 'the new open binds the published Session')
  assert.equal(h.captures.at(-1)!.remote?.initialScope, 'session')
  assert.equal(h.captures.at(-1)!.remote?.isCurrent(), true)
  assert.equal(reopened, h.app.focusedComponentForTest())
})

// ---------------------------------------------------------------------------
// H3B-06: A → B → A with the same id string
// ---------------------------------------------------------------------------

test('an A→B→A switch with the SAME id string leaves the old capture retired and admits only the fresh same-id seat', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildSessionFixture(life, {
    read: filterReadPort([{ content: 'stale session-a row', ts: 3 }]),
  })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'stale session-a row')
  const oldCapture = h.captures[0]!
  assert.equal(oldCapture.sessionId, 'session-a')
  assert.equal(oldCapture.isCurrent(), true, 'the captured scope starts current')
  assert.equal(oldCapture.remote?.initialScope, 'session')
  assert.equal(oldCapture.remote?.isCurrent(), true)
  const oldPanel = h.app.focusedComponentForTest()
  assert.ok(oldPanel instanceof HistoryPanel)

  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  await h.vt.waitForRender()
  assert.equal(oldCapture.isCurrent(), false, 'B replaced the captured owner')
  assert.equal(oldCapture.remote?.isCurrent(), false, 'the Remote scope follows the same exact-owner fence')

  // Back to the SAME id string — but a NEW owner generation (a fresh binding).
  assert.equal(await h.runtime.switchSession('session-a'), undefined)
  await h.vt.waitForRender()
  assert.equal(h.captures.length, 1, 'the switch never auto-reopens History (no capture)')
  assert.equal(oldCapture.sessionId, 'session-a', 'the re-opened session carries the same id string')
  assert.equal(oldCapture.isCurrent(), false,
    'the OLD captured scope must still refuse after the same-id reopen (exact owner, not string)')
  assert.equal(dispose.count(), 1, 'the old seat was retired exactly once by the first switch')
  assert.ok(!panelVisible(h.vt), 'the stale History is gone')
  assert.equal(oldPanel instanceof HistoryPanel && oldPanel.focused, false, 'the stale panel owns nothing')
  assert.equal(oldPanel.canAccept(), false,
    'the stale panel\'s own acceptance predicate refuses (the app guard reads the SAME captured scope)')

  // Positive control: a FRESH seat (same id, NEW owner generation) is captured
  // current and really accepts into the same-id session.
  const freshPanel = await openHistory(h.vt, h.app)
  const fresh = h.captures[1]!
  assert.equal(fresh.sessionId, 'session-a', 'the fresh seat binds the same id string')
  assert.equal(fresh.isCurrent(), true, 'the NEW capture is current')
  assert.equal(fresh.remote?.initialScope, 'session')
  assert.equal(fresh.remote?.isCurrent(), true)
  assert.notEqual(fresh, oldCapture)
  assert.equal(oldCapture.isCurrent(), false, 'the old capture stays refused')
  assert.equal(oldCapture.remote?.isCurrent(), false, 'the old Remote scope stays refused')
  assert.notEqual(freshPanel, oldPanel)
  await waitForHistory(h.vt, 'stale session-a row')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'stale session-a row', 'the current capture really accepts')
  assert.equal(oldCapture.isCurrent(), false, 'accepting through the new scope did not revive the old one')
})

// ---------------------------------------------------------------------------
// H3B-07: same-owner generation bump and sessionless → first Session
// ---------------------------------------------------------------------------

test('a same-owner generation bump expires the captured scope and retires the seat even though the id did not move', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildSessionFixture(life, { read: filterReadPort([{ content: 'bump row', ts: 3 }]) })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'bump row')
  const captured = h.captures[0]!
  assert.equal(captured.isCurrent(), true)
  assert.equal(captured.remote?.initialScope, 'session')
  assert.equal(captured.remote?.isCurrent(), true)

  h.core.bumpGeneration()
  assert.equal(h.core.currentSessionId(), 'session-a', 'the OWNER is unchanged by a generation bump')
  assert.equal(h.core.generation(), 1)
  assert.equal(captured.isCurrent(), false, 'the same-id capture is refused: the generation moved')
  assert.equal(captured.remote?.isCurrent(), false, 'the Remote scope expires with the same generation fence')
  assert.equal(h.resetRetires.length, 1, 'the ONE generation-reset hook ran')
  assert.notEqual(h.resetRetires[0]!.focusSeat, 'editor-panel', 'the seat was closed at the bump, before any keypress')
  assert.equal(dispose.count(), 1, 'the stale seat was disposed exactly once')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt), 'the bump is reflected in the very next frame')
  assert.equal(h.captures.length, 1, 'no new open happened')

  // Positive control: a fresh capture at the new generation is current.
  await openHistory(h.vt, h.app)
  assert.equal(h.captures[1]!.isCurrent(), true)
  assert.equal(h.captures[1]!.sessionId, 'session-a')
  assert.equal(h.captures[1]!.remote?.initialScope, 'session')
  assert.equal(h.captures[1]!.remote?.isCurrent(), true)
})

test('the first published Session kills a sessionless History seat at the publication seam', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const read = filterReadPort([{ content: 'sessionless row', ts: 3 }])
  const h = buildSessionFixture(life, { read })
  h.app.start()
  await h.vt.waitForRender()
  assert.equal(h.core.owner(), undefined, 'the fixture really starts sessionless')
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'sessionless row')
  const captured = h.captures[0]!
  assert.equal(captured.sessionId, undefined, 'the sessionless capture carries no id')
  assert.equal(captured.isCurrent(), true)
  assert.equal(captured.remote?.initialScope, 'all', 'a sessionless capture defaults to All')
  assert.equal(captured.remote?.isCurrent(), true)
  assert.deepEqual(read.requests[0], { scope: 'all', query: '', limit: 25 })
  assert.equal(h.resetRetires.length, 0)

  assert.equal(await h.runtime.commitFirstSession({ session: { id: 'session-first' } }), true)
  assert.equal(h.core.currentSessionId(), 'session-first')
  // The publication seam itself retired the sessionless seat (the owner exists
  // now, so the sessionless capture fails even though no id string moved).
  assert.equal(h.publicationRetires.length, 1, 'the first-session publication commit retired exactly once')
  assert.equal(h.publicationRetires[0]!.sessionId, 'session-first')
  assert.notEqual(h.publicationRetires[0]!.focusSeat, 'editor-panel')
  assert.equal(captured.isCurrent(), false, 'the sessionless capture is refused once an owner exists')
  assert.equal(captured.remote?.isCurrent(), false, 'the sessionless Remote scope follows the publication fence')
  assert.equal(dispose.count(), 1, 'the sessionless seat was disposed exactly once')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt), 'the first published frame must not paint the sessionless History')

  const reopened = await openHistory(h.vt, h.app)
  assert.equal(h.captures.at(-1)!.sessionId, 'session-first')
  assert.equal(h.captures.at(-1)!.remote?.initialScope, 'session')
  assert.equal(h.captures.at(-1)!.remote?.isCurrent(), true)
  assert.equal(reopened, h.app.focusedComponentForTest())
})

// ---------------------------------------------------------------------------
// H3B-08: failed / pre-commit switches
// ---------------------------------------------------------------------------

test('a pre-publication switch failure never retires a still-current History seat nor rewrites the owner', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildSessionFixture(life, { read: filterReadPort([{ content: 'survivor row', ts: 3 }]) })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'survivor row')
  const captured = h.captures[0]!
  assert.equal(captured.remote?.initialScope, 'session')
  const draftBefore = h.app.getDraft()

  // The commit section throws BEFORE the generation bump: the owner was never
  // published, so nothing may treat the History as switched away.
  h.armResetSubmitLatencyFailure()
  const result = await h.runtime.switchSession('session-b')
  assert.match(String(result), /commit seam exploded before publication/, 'the truthful failure surfaces')
  assert.equal(h.core.currentSessionId(), 'session-a', 'no new owner was published')
  assert.equal(h.resetRetires.length, 0, 'no generation reset ran')
  assert.equal(captured.isCurrent(), true, 'the captured scope is STILL current')
  assert.equal(captured.remote?.isCurrent(), true, 'the Remote scope is STILL current')
  assert.equal(dispose.count(), 0, 'a failed switch must never retire a current History seat')
  await h.vt.waitForRender()
  assert.equal(h.app.focusedComponentForTest(), panel, 'the SAME seat is still open')
  assert.ok(panelVisible(h.vt), 'the History survives a failed switch')
  assert.equal(h.app.getDraft(), draftBefore, 'the failed switch left the draft untouched')

  // A later successful switch still retires it exactly once.
  assert.equal(await h.runtime.switchSession('session-c'), undefined)
  await h.vt.waitForRender()
  assert.equal(dispose.count(), 1, 'the eventually committed switch retired it exactly once')
  assert.ok(!panelVisible(h.vt))
})

test('a post-bump pre-publication failure keeps the owner and still retires through the generation contract', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildSessionFixture(life, { read: filterReadPort([{ content: 'post bump row', ts: 3 }]) })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'post bump row')
  const captured = h.captures[0]!
  const draftBefore = h.app.getDraft()

  // The owner-metadata lookup throws AFTER the generation bump and BEFORE
  // `core.setCurrentOwner`: the publication never happened, but the generation
  // legally moved — the captured scope expires through the SAME authority.
  h.armCompletionIdentityFailure('session-b')
  const result = await h.runtime.switchSession('session-b')
  assert.match(String(result), /completionIdentity exploded before publication/)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the OLD owner stands (no publication)')
  assert.equal(h.core.generation(), 1, 'the bump is not rolled back')
  assert.equal(captured.isCurrent(), false, 'the generation-contract expiry is authoritative')
  assert.equal(captured.remote?.isCurrent(), false, 'the Remote scope expires through the same generation fence')
  assert.equal(h.resetRetires.length, 1, 'the ONE reset hook retired the seat at the bump')
  assert.notEqual(h.resetRetires[0]!.ownerId, 'session-b', 'the new owner was NEVER published when History closed')
  assert.equal(dispose.count(), 1, 'retired exactly once, by the generation contract')
  assert.equal(h.app.getDraft(), draftBefore, 'History cleanup never rewrote the session draft')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt))

  // A fresh open on the STILL-CURRENT owner A works (the owner was untouched).
  await openHistory(h.vt, h.app)
  assert.equal(h.captures.at(-1)!.sessionId, 'session-a')
  assert.equal(h.captures.at(-1)!.isCurrent(), true)
  assert.equal(h.captures.at(-1)!.remote?.initialScope, 'session')
  assert.equal(h.captures.at(-1)!.remote?.isCurrent(), true)
})

// ---------------------------------------------------------------------------
// H3B-09: an async History query across a real publication
// ---------------------------------------------------------------------------

test('a deferred History search resolving/rejecting after a switch paints nothing, writes nothing and cleans up once', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const deferred = deferredReadPort()
  const h = buildSessionFixture(life, { read: deferred.port })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  assert.equal(deferred.requests().length, 1, 'the open runs exactly ONE immediate search')
  assert.deepEqual(deferred.requests()[0], {
    scope: 'session', sessionId: 'session-a', query: '', limit: 25,
  })
  const firstSignal = deferred.signals()[0]!
  assert.equal(firstSignal.aborted, false, 'the search is in flight')

  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  assert.equal(firstSignal.aborted, true, 'the committed switch aborted the in-flight search exactly once')
  assert.equal(dispose.count(), 1, 'the seat was retired exactly once')

  // The stale page resolves AFTER the switch: it must not paint and must not
  // write into the new session.
  deferred.settle({
    kind: 'ready',
    generation: 'gen-1',
    items: [historySearchItem({ content: 'previous session row', ts: 1 }, 0)],
    nextCursor: null,
  })
  await h.vt.waitForRender()
  await new Promise(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.ok(!strip(h.vt.getViewport()).includes('previous session row'),
    'a page resolved for the replaced Session is never painted')
  assert.equal(h.app.getDraft(), '', 'the stale page wrote nothing into the new session')
  assert.ok(!panelVisible(h.vt), 'the stale seat is not resurrected')

  // Reject phase: a search scheduled by the NEW session is aborted by the next
  // switch, and its debounce timer is cleared exactly once.
  await openHistory(h.vt, h.app)
  assert.equal(deferred.requests().length, 2, 'the second open runs its own immediate search')
  assert.deepEqual(deferred.requests()[1], {
    scope: 'session', sessionId: 'session-b', query: '', limit: 25,
  })
  const secondSignal = deferred.signals()[1]!
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
  h.vt.sendInput('q') // schedules the debounce and aborts the in-flight request
  assert.equal(secondSignal.aborted, true, 'the debounce invalidated the previous generation')
  assert.equal(await h.runtime.switchSession('session-c'), undefined)
  assert.equal(dispose.count(), 2, 'the second seat was retired exactly once')
  deferred.fail(new Error('late search failure'))
  await new Promise(resolve => setImmediate(resolve))
  await vi.advanceTimersByTimeAsync(REMOTE_HISTORY_DEBOUNCE_MS + 1)
  assert.equal(deferred.requests().length, 2, 'the disposed panel cleared the debounce')
  } finally { vi.useRealTimers() }
  await h.vt.waitForRender()
  assert.ok(!strip(h.vt.getViewport()).includes('History unavailable'),
    'a late rejection must not paint the failure state into the new session')
  assert.equal(h.app.getDraft(), '', 'a late rejection wrote nothing')
})

// ---------------------------------------------------------------------------
// H3B-10: Copy All settling across a real publication
// ---------------------------------------------------------------------------

test('a Copy All payload is captured synchronously and a late settlement neither notifies nor repaints the new session', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const copied: string[] = []
  const completed: Promise<unknown>[] = []
  const settlements: Array<(ok: boolean) => void> = []
  // The runner starts the clipboard task SYNCHRONOUSLY, so the payload reaching
  // the clipboard capability is observed without any await.
  const syncRunner: OwnedRunner = <T,>(
    _label: string,
    task: () => T | Promise<T>,
    options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>,
  ): void => {
    let result: T | Promise<T>
    try { result = task() } catch (error) { options.onError?.(error); return }
    completed.push(Promise.resolve(result).then(value => options.onResult?.(value), error => options.onError?.(error)))
  }
  const h = buildSessionFixture(life, {
    read: filterReadPort([{ content: 'copy payload exact', ts: 3 }]),
    copySelection: (text) => {
      copied.push(text)
      return new Promise<boolean>((resolve) => { settlements.push(resolve) })
    },
    runOwned: syncRunner,
  })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'copy payload exact')

  h.vt.sendInput('\x1bc') // Alt+C
  assert.deepEqual(copied, ['copy payload exact'],
    'the EXACT payload reaches the clipboard capability synchronously (no await)')
  assert.equal(h.app.getDraft(), '', 'Copy All never accepts into the editor')
  assert.equal(settlements.length, 1, 'the clipboard write is pending')

  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  await h.vt.waitForRender()
  assert.equal(dispose.count(), 1, 'the switch retired the copy-owning seat exactly once')

  // The failure settlement of the copy started for A would notify "Copy failed"
  // while the seat were live; the switch must have fenced it.
  settlements[0]!(false)
  await Promise.all(completed)
  await h.vt.waitForRender()
  assert.deepEqual(h.notices, [], 'a copy settling after the Session switch must not notify')
  assert.ok(!strip(h.vt.getViewport()).includes('Copy failed'), 'no stale failure is painted')
  assert.ok(!strip(h.vt.getViewport()).includes('copy payload exact'),
    'the stale copy neither repaints its row nor the old History')
  assert.equal(h.app.getDraft(), '', 'the late settlement wrote nothing into the new session')

  // POSITIVE control: a copy on the NEW session's live seat DOES notify, so the
  // negative above really tests the session fence (not a dead notification path).
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'copy payload exact')
  h.vt.sendInput('\x1bc')
  assert.equal(settlements.length, 2, 'the live-seat copy really started')
  settlements[1]!(true)
  await Promise.all(completed)
  assert.deepEqual(h.notices, ['Copy sent'], 'the live-seat settlement notifies as expected')
})

// ---------------------------------------------------------------------------
// H3B-11: reentrancy inside the onAccept lease close
// ---------------------------------------------------------------------------

test('a synchronous reentry inside onAccept\'s lease.close() never overwrites the newer tenant, and the old lease retires only itself', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const h = buildModalFixture(life, { read: filterReadPort([{ content: 'accepted prompt', ts: 3 }]) })
  await h.vt.waitForRender()
  h.app.setDraft('original draft')
  await h.vt.waitForRender()
  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'accepted prompt')

  // The reentry hook: `retireOptionalSeat` re-projects the seat after the old
  // lease's close; a synchronous callback there opens a NEWER History tenant.
  const proto = TuiApp.prototype as unknown as { mountSeatChild(): void }
  const originalMount = proto.mountSeatChild
  let reentered = false
  proto.mountSeatChild = function patchedMountSeatChild(this: TuiApp): void {
    originalMount.call(this)
    if (!reentered) {
      reentered = true
      this.openHistorySearch()
    }
  }
  life.defer(() => { proto.mountSeatChild = originalMount })

  h.vt.sendInput('\r') // accept the selected row; onAccept closes THIS lease first
  await h.vt.waitForRender()
  assert.equal(reentered, true, 'the lease close really re-entered a newer tenant')
  assert.equal(dispose.count(), 1, 'the old lease retired exactly ITS OWN panel once')
  const newer = h.app.focusedComponentForTest()
  assert.ok(newer instanceof HistoryPanel, 'the newer tenant owns the seat')
  assert.notEqual(newer, panel, 'the newer tenant is a different instance')
  assert.equal(h.app.seatTextForTest(), 'original draft',
    'the stale onAccept must NOT overwrite the newer owner with the accepted content')
  assert.ok(panelVisible(h.vt), 'the newer History tenant stays painted')
  assert.equal(h.app.focusSeatForTest(), 'editor-panel')

  // The newer owner is fully usable: Esc closes it and the editor keeps the
  // original draft (the accepted content was dropped, never queued).
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt))
  h.vt.sendInput('x')
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'original draftx', 'the current editor is editable after the reentry')
})

// ---------------------------------------------------------------------------
// H3B-12: a plugin editor winner change while History is PARKED
// ---------------------------------------------------------------------------

test('a plugin editor winner change during a PARK never ejects the blocker and History\'s Esc hands the keyboard to the CURRENT winner', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const registry = new EditorRegistry()
  const h = buildModalFixture(life, {
    read: filterReadPort([{ content: 'park winner row', ts: 3 }]),
    registry,
  })
  await h.vt.waitForRender()
  h.app.setDraft('host draft')
  await h.vt.waitForRender()
  const first = { text: 'first plugin', received: [] as string[] }
  registry.register({ id: 'plugin-first', priority: 0, create: () => recordingPluginEditor(first) }, 'plugin-first')
  h.app.reconcileEditorNow()
  await h.vt.waitForRender()
  // The handoff PRESERVES the draft: the host draft was transferred into the
  // plugin. Write a distinct plugin document, then the seat text is the plugin's.
  h.app.setDraft('first plugin')
  await h.vt.waitForRender()
  assert.equal(h.app.seatEditorForTest().id, 'plugin-first', 'the first plugin is the seat winner')
  assert.equal(h.app.seatTextForTest(), 'first plugin', 'the first plugin owns the seat')

  const panel = await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'park winner row')

  const question = h.app.askQuestions([{ id: 'q1', question: 'holds the seat?', options: [{ label: 'Yes' }] }])
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('holds the seat?'), 'the blocker owns the seat')
  assert.ok(!panelVisible(h.vt), 'History is parked')

  // While PARKED: a NEW plugin editor (lower priority = winner) is registered
  // and recompiled. It must not eject the blocker.
  const second = { text: 'second plugin live', received: [] as string[] }
  registry.register({ id: 'plugin-second', priority: -1, create: () => recordingPluginEditor(second) }, 'plugin-second')
  h.app.reconcileEditorNow()
  await h.vt.waitForRender()
  assert.ok(strip(h.vt.getViewport()).includes('holds the seat?'),
    'the winner change must not eject the blocking Question')
  assert.ok(!panelVisible(h.vt), 'the parked History stays hidden while the blocker is live')
  assert.equal(h.app.seatEditorForTest().id, 'plugin-second',
    'the recompiled winner is already the seat editor while the blocker still owns the frame')

  h.vt.sendInput('\r')
  h.vt.sendInput('\r')
  assert.deepEqual(await question, [{ id: 'q1', selected: ['Yes'] }])
  await h.vt.waitForRender()
  assert.equal(h.app.focusedComponentForTest(), panel, 'the SAME History tenant is restored after the blocker')
  assert.equal(dispose.count(), 0, 'the park/restore never disposed History')

  // Esc closes History and the CURRENT winner — the recompiled second plugin,
  // never the hidden host editor — takes the keyboard.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt))
  assert.equal(h.app.seatEditorForTest().id, 'plugin-second', 'the CURRENT winner is the seat editor')
  assert.equal(h.app.focusedComponentForTest(), h.app.seatEditorForTest().component,
    'the CURRENT winner physically holds the keyboard')
  h.vt.sendInput('x')
  await h.vt.waitForRender()
  assert.deepEqual(second.received, ['x'], 'the current winner receives the keys')
  assert.deepEqual(first.received, [], 'the replaced winner receives nothing')
  assert.equal(h.app.hostEditorTextForTest(), 'host draft', 'the hidden host editor is never written by the plugin winner')
})


// ---------------------------------------------------------------------------
// B3-B composition lock: the bootstrap reset-callback wiring.
// ---------------------------------------------------------------------------

test('composition: bootstrap retires History in the ONE resetForGeneration callback', () => {
  // Why a source lock: the L6 harness above mirrors bootstrap's reset wiring, so
  // removing THIS production line is otherwise invisible (the publishOwner seam
  // still retires after the ordinary switch's bump). A pure generation bump has
  // no publishOwner, so this is the only entry that closes History then.
  const source = readFileSync(new URL('../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const coreCall = /createSessionOwnershipCore\(\{([\s\S]*?)\n {4}\}\)/.exec(withoutComments)?.[1]
  assert.ok(coreCall !== undefined, 'the composition root must construct the ownership core')
  assert.ok(coreCall.includes('surface.retireStaleHistorySeat()'),
    'a same-owner generation bump must retire the History seat from the ONE reset callback')
  assert.match(withoutComments, /retireStaleHistorySeat:\s*\(\)\s*=>\s*surface\.retireStaleHistorySeat\(\)/,
    'the publication port also reaches the surface retirement')
  // The OTHER History composition line: the ONE scope bridge. A mutation to it
  // (e.g. isCurrent: () => true) would survive the behavioural suite because the
  // fixture mirrors this exact bridge, so lock its authoritative shape.
  const bridge = /captureHistoryScope: \(\) => \{([\s\S]*?)\n {6}\}/.exec(withoutComments)?.[1]
  assert.ok(bridge !== undefined, 'the composition root must inject the ONE History scope bridge')
  assert.ok(bridge.includes('sessionScope.capture()'), 'the bridge must capture ONE atomic authority scope')
  assert.ok(bridge.includes('sessionScope.isCurrent(scope)'), 'the bridge must re-read the SAME captured scope')
  assert.ok(bridge.includes('createRemoteHistoryOpenScope('),
    'the bridge must build the ONE Remote scope from the captured authority')
  assert.match(bridge, /return\s*\{[^}]*\bremote\b/,
    'the capture must expose its Remote scope face to the seat')
})


// ---------------------------------------------------------------------------
// H3B-05b: a throwing History cleanup AT PUBLICATION (plan §2.4 item 7)
// ---------------------------------------------------------------------------

test('a throwing History cleanup at publication keeps the published owner, surfaces the error identity and closes once', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dispose = probeHistoryPanelDispose(life)
  const ownedFailures: unknown[] = []
  // The owned-task channel the app uses to report a retirement cleanup failure
  // (`routeTerminalSettlementFailure`): capture every primary failure identity.
  const capturingRunner: OwnedRunner = <T,>(
    _label: string,
    task: () => T | Promise<T>,
    options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>,
  ): void => {
    const settle = (handler: ((value: T) => void) | undefined, value: T): void => {
      try { handler?.(value) } catch (error) { ownedFailures.push(error) }
    }
    let result: T | Promise<T>
    try { result = task() } catch (error) { settle(options.onError as ((value: T) => void) | undefined, error as T); return }
    Promise.resolve(result).then(
      value => settle(options.onResult as ((value: T) => void) | undefined, value),
      error => settle(options.onError as ((value: T) => void) | undefined, error as T),
    )
  }
  const h = buildSessionFixture(life, {
    read: filterReadPort([{ content: 'publication cleanup row', ts: 3 }]),
    runOwned: capturingRunner,
  })
  h.publish('session-a')
  h.app.start()
  await h.vt.waitForRender()
  await openHistory(h.vt, h.app)
  await waitForHistory(h.vt, 'publication cleanup row')

  const boom = new Error('history cleanup at publication boom')
  dispose.armThrow(boom)

  assert.equal(await h.runtime.switchSession('session-b'), undefined,
    'the throwing History cleanup must NOT roll back or reject the Session commit')
  assert.equal(h.core.currentSessionId(), 'session-b',
    'the NEW owner stays published; the OLD owner is never restored')
  assert.equal(dispose.count(), 1,
    'the stale seat closed exactly once (the failure did not truncate the cleanup)')
  assert.equal(ownedFailures.length, 1, 'the cleanup failure reached the owned-failure channel')
  assert.equal(ownedFailures[0], boom, 'the ORIGINAL error identity is preserved')
  await h.vt.waitForRender()
  assert.ok(!panelVisible(h.vt), 'the retired History never stays painted')
  assert.equal(h.app.focusSeatForTest(), 'editor', 'the seat projects the live editor')

  // Positive control: the NEW owner's History still opens and acts normally.
  await openHistory(h.vt, h.app)
  assert.equal(h.captures.at(-1)!.sessionId, 'session-b')
  assert.equal(h.captures.at(-1)!.isCurrent(), true)
  assert.equal(h.captures.at(-1)!.remote?.initialScope, 'session')
  assert.equal(h.captures.at(-1)!.remote?.isCurrent(), true)
})
