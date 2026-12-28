/** Production TSP Session Browser, observed through the SDK's reconciled pane wire. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { connect, type PickerGroup } from '@stencil-hq/tern'
import { mountTspRenderer } from '../../src/tui/tsp/session.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import type { SessionBrowserOpenOptions, SessionBrowserReadOwnerOptions } from '../../src/app/command/session-browser-read.ts'
import type {
  SessionBrowserPanelRequest,
  SessionBrowserReadSnapshot,
} from '../../src/app/command/session-browser-presentation.ts'
import { TspSessionBrowser } from '../../src/tui/tsp/session-browser.ts'
import type { SessionContentSearchFrame, SessionContentSearchPage, SessionProjectionSummary, SessionReader, SessionSummary } from '../../src/runtime/session-reader-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { SessionForkTarget } from '../../src/app/command/session-archive-action.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { SessionBrowserViewOwner } from '../../src/app/command/session-browser-view-owner.ts'
import { findSessionMatch, formatSessionAge, shortSessionId } from '../../src/tui/pickers/sessions.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import type { SessionInspectorData, SessionWorkspaceFactsPort, WorkspaceFactsFrame, WorkspaceFactsHandle } from '../../src/runtime/session-workspace-facts-port.ts'
import {
  layerNodes,
  sf,
  pickerActionByBase,
  pickerNode,
  pickerProps,
  scrollOps,
  sendAction,
  sheetText,
  sendActivate,
  sendPickerAction,
  sendResize,
  sendSelect,
  type WireNode,
} from '../support/tsp-picker-wire.ts'
import { inertActivityObservation, unconfiguredSessionWorkspaceFacts } from '../support/session-workspace-facts-fake.ts'
import type { ActivityObservation } from '../../src/runtime/session-workspace-facts-port.ts'
import type { ScheduleCatalogEntry, SchedulePort } from '../../src/runtime/schedule-port.ts'

/** An observation that publishes the given facts for every roster commit. */
function fixedActivityObservation(
  factsFor: (rows: readonly SessionSummary[]) => readonly import('../../src/runtime/session-workspace-facts-port.ts').SessionActivityFact[],
): ActivityObservation {
  let rosterRevision = 0
  let revision = 0
  let facts: readonly import('../../src/runtime/session-workspace-facts-port.ts').SessionActivityFact[] = []
  const listeners = new Set<() => void>()
  return {
    setRoster(rows, nextRosterRevision) {
      rosterRevision = nextRosterRevision
      facts = factsFor(rows)
      revision += 1
      for (const listener of [...listeners]) listener()
    },
    getSnapshot: () => ({ rosterRevision, revision, facts }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => { listeners.clear() },
  }
}

/** An observation that publishes ONE whole-observation failure. */
function failingActivityObservation(message: string): ActivityObservation {
  let rosterRevision = 0
  let error: string | undefined
  const listeners = new Set<() => void>()
  return {
    setRoster(_rows, nextRosterRevision) {
      rosterRevision = nextRosterRevision
      error = message
      for (const listener of [...listeners]) listener()
    },
    getSnapshot: () => ({ rosterRevision, revision: 1, facts: [], ...(error === undefined ? {} : { error }) }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => { listeners.clear() },
  }
}

const BROWSER = 'session-browser-'
const props = (pane: TspPane): Record<string, unknown> => pickerProps(pane, BROWSER)
const picker = (pane: TspPane): WireNode | undefined => pickerNode(pane, BROWSER)
const items = (pane: TspPane): Array<Record<string, unknown>> => (props(pane).items ?? []) as Array<Record<string, unknown>>
const order = (pane: TspPane): Array<string | PickerGroup> => props(pane).order as Array<string | PickerGroup>
const details = (pane: TspPane): WireNode | undefined => layerNodes(pane, BROWSER).find((node) => node.k === 'overlay')
const detailBody = (pane: TspPane): WireNode | undefined => layerNodes(pane, BROWSER)
  .find((node) => node.k === 'col' && node.id.includes('session-browser-details-body-'))

/** The native Rename editor's ONE input node (same-layer `ui.input`), or
 *  `undefined` while it is not painted. */
const renameInput = (pane: TspPane): WireNode | undefined =>
  layerNodes(pane, BROWSER).find((node) => node.k === 'input' && node.id.includes('session-browser-rename-'))
/** The raw title buffer the editor currently shows. */
const renameValue = (pane: TspPane): string | undefined => {
  const value = renameInput(pane)?.p.text
  return typeof value === 'string' ? value : undefined
}
/** Deliver the client's native `edit` (replace UTF-16 [from,to) with text). */
const sendRenameEdit = (pane: TspPane, from: number, to: number, text: string): void => {
  const node = renameInput(pane)
  assert.ok(node, 'the native Rename editor must be painted to edit')
  pane.event({ ev: 'edit', sf: sf(pane), id: node.id, from, to, text, cursor: from + text.length, len: text.length })
}
/** Every footer action the pane really received, in painted order. */
const footerActions = (pane: TspPane): Array<Record<string, unknown>> => (props(pane).actions ?? []) as Array<Record<string, unknown>>
const footerLabels = (pane: TspPane): string[] => footerActions(pane).map((action) => String(action.label))
const footerBases = (pane: TspPane): string[] => footerActions(pane)
  .map((action) => String(action.id).replace(/#\d+$/u, ''))
/** Open the same-layer Actions page through its real Footer action. */
const openActions = async (pane: TspPane): Promise<void> => {
  sendPickerAction(pane, 'actions', BROWSER)
  await waitUntil('the same-layer Actions page is painted', () =>
    pickerProps(pane, BROWSER).title !== undefined && String(pickerProps(pane, BROWSER).title).endsWith('Actions'))
}
/** Highlight one Actions/View menu item and commit it with the explicit `Select`. */
const chooseMenuItem = async (pane: TspPane, label: string): Promise<void> => {
  const entry = items(pane).find((item) => item.label === label)
  assert.ok(entry, `no ${JSON.stringify(label)} item in ${JSON.stringify(items(pane).map((item) => item.label))}`)
  const id = String(entry.id)
  const frames = pane.frameCount()
  sendSelect(pane, id, picker(pane)!.id)
  // The revision-tokened `Select` belongs to the frame the highlight repaint
  // commits; waiting for that frame (not only the already-default highlight)
  // keeps the action token from being one revision stale.
  await waitUntil(`the ${label} highlight frame is committed`, () =>
    pane.frameCount() > frames && props(pane).selected === id)
  sendPickerAction(pane, 'select', BROWSER)
}
/** Activate one Actions/View menu item (the row activation route). */
const activateMenuItem = (pane: TspPane, label: string): void => {
  const entry = items(pane).find((item) => item.label === label)
  assert.ok(entry, `no ${JSON.stringify(label)} item in ${JSON.stringify(items(pane).map((item) => item.label))}`)
  sendActivate(pane, String(entry.id), picker(pane)!.id)
}
const confirmPageText = (pane: TspPane): string => sheetText(pane, BROWSER)
const confirmOverlay = (pane: TspPane): WireNode | undefined => layerNodes(pane, BROWSER)
  .find((node) => node.k === 'overlay' && node.id.includes('session-browser-confirm-'))
const confirmStopNode = (pane: TspPane): WireNode | undefined => layerNodes(pane, BROWSER)
  .find((node) => node.k === 'button' && node.id.includes('session-browser-confirm-stop-'))
const confirmCancelNode = (pane: TspPane): WireNode | undefined => layerNodes(pane, BROWSER)
  .find((node) => node.k === 'button' && node.id.includes('session-browser-confirm-cancel-'))

/** The Details Reader's facts, read from the WIRE the pane received.
 *
 *  A pane that negotiated `kv` paints a group as one grid whose pairs live in the
 *  node's OWN props, so the observation point is those props — not a text node the
 *  component never built. A pane without `kv` alternates a muted label node with a
 *  wrapped value node, which this reads in the same shape so one helper serves both
 *  branches. Adding a hidden text copy of a gridded fact to keep an old extractor
 *  happy would paint every fact twice and prove nothing about the client. */
function detailGroups(pane: TspPane): Map<string, Array<readonly [string, string]>> {
  const out = new Map<string, Array<readonly [string, string]>>()
  for (const node of layerNodes(pane, BROWSER)) {
    const key = String(node.p.key ?? '')
    if (node.k === 'kv' && key.startsWith('session-browser-kv-')) {
      const items = (node.p.items ?? []) as Array<{ readonly k?: unknown; readonly v?: unknown }>
      out.set(key.slice('session-browser-kv-'.length), items.map((item) => [String(item.k), String(item.v)] as const))
    }
  }
  return out
}

/** Every `kv` node id the layer really carries (a degradation case asserts it is
 *  empty, so "no kv" is a fact about the wire and not about one lookup). */
const kvNodes = (pane: TspPane): WireNode[] => layerNodes(pane, BROWSER).filter((node) => node.k === 'kv')

/** The Reader's text nodes as `label | value` runs, the ORIGINAL shape: used by the
 *  no-`kv` case and by the Host excerpt, which stays wrapped text at every capability. */
const detailTextRuns = (pane: TspPane): string[] => layerNodes(pane, BROWSER)
  .filter((node) => node.k === 'text')
  .map((node) => {
    const spans = node.p.spans
    if (Array.isArray(spans)) {
      return spans.map((entry) => String((entry as { t?: unknown })?.t ?? '')).join('')
    }
    return String(node.p.text ?? '')
  })
  .filter((text) => text !== '')
const row = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  updatedAt: 100,
  createdAt: 10,
  cwd: '/workspace/project',
  live: false,
  ...overrides,
})

async function* searchPages(page: SessionContentSearchPage | undefined): AsyncIterable<SessionContentSearchFrame> {
  if (page === undefined) {
    yield { type: 'done' as const, available: false, hasMore: false, complete: true }
    return
  }
  if (page.items.length > 0) yield { type: 'matches' as const, items: page.items }
  yield {
    type: 'done' as const,
    available: true,
    hasMore: page.hasMore,
    complete: page.complete,
    ...(page.progressState === undefined ? {} : { progressState: page.progressState }),
  }
}

function reader(overrides: Partial<SessionReader> = {}): SessionReader {
  return {
    list: async () => [],
    projectionBatch: async () => new Map(),
    searchStream: async function* () { yield* searchPages(undefined) },
    blank: () => undefined,
    measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
    ...overrides,
  }
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((ok) => { resolve = ok })
  return { promise, resolve }
}

async function mounted(t: { onTestFinished(fn: () => unknown): void }, read: SessionReader = reader({
  // rc.1 ordinary forks are independent Sessions, so these LEGACY
  // parentSession rows must stay flat roots; real subagent rows are excluded
  // from the Browser by the read owner. The grouping/orphan/cycle fixtures
  // below therefore exercise flat ordering and membership, not nesting.
  list: async () => [
    row('session-current', { live: true }),
    row('session-other', { cwd: '/workspace/project', parentSession: 'session-current' }),
    row('session-content', { cwd: '/workspace/other', parentSession: 'session-other' }),
    row('session-cross-child', { cwd: '/workspace/project', parentSession: 'session-content' }),
    row('session-orphan', { cwd: '/workspace/other', parentSession: 'session-not-listed' }),
    row('session-cycle-a', { cwd: '/workspace/other', parentSession: 'session-cycle-b' }),
    row('session-cycle-b', { cwd: '/workspace/other', parentSession: 'session-cycle-a' }),
    row('session-subagent', { origin: 'subagent' }),
  ],
  projectionBatch: async (rows) => new Map(rows.map((entry) => [entry.id, {
    title: entry.id === 'session-current' ? 'Needle current\u001b[31m title\u001b[0m'
      : entry.id === 'session-other' ? 'Other title' : 'Unrelated title',
    preset: 'reviewer',
  }])),
  searchStream: async function* () { yield* searchPages({
    items: [
      { sessionId: 'session-content', snippet: '\u001b[31mHost content excerpt\u001b[0m' },
      { sessionId: 'session-current', snippet: 'Host current excerpt' },
      { sessionId: 'session-subagent', snippet: 'subagent is not a main row' },
      { sessionId: 'session-foreign', snippet: 'unlisted hit' },
    ],
    hasMore: true, complete: true,
  }) },
}), waitForProjection = true, expectedState: 'ready' | 'loading' | 'error' = 'ready', openOptions: SessionBrowserOpenOptions = {},
  // The pane's OWN advertised capability set. A case defaults to the native Browser
  // opt-in; a case that must prove the no-`kv` degradation passes its kinds verbatim,
  // so `nativeKv` always arrives through the real handshake and is never a value the
  // test forced on the View.
  paneOptions: Parameters<typeof installTspPane>[0] = { sessionBrowser: true },
  workspaceFacts?: SessionWorkspaceFactsPort,
  ownerCallbacks: Pick<
    SessionBrowserReadOwnerOptions,
    'onAddDirectory' | 'onUseDirectory' | 'onWorkspaceNewSession'
    | 'onArchiveSession' | 'onConfirmArchiveStop' | 'onUnarchiveSession' | 'onCopySessionId' | 'sessionBrowserView'
    | 'onPinSession' | 'onUnpinSession' | 'onRenameSession' | 'onRenameAdmission'
    | 'onForkSession' | 'archiveCurrentSupported'
    | 'schedule'
    | 'onRenameWorkspace' | 'onMoveWorkspace' | 'onRemoveWorkspace' | 'onArchiveAllWorkspaceSessions' | 'workspaceMoveAnchor' | 'workspaceOrderPosition'
  > = {},
  currentSessionId: string | null = 'session-current',
  nextCreateWorkspaceId?: string,
) {
  const pane = installTspPane(paneOptions)
  t.onTestFinished(() => pane.restore())
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session, 'the scripted pane must connect through the shipped SDK')
  const fatals: unknown[] = []
  const renderer = mountTspRenderer(session, { copyVisual: async () => false,
    requestExit() {},
    onFatal: (error) => { fatals.push(error) },
  })
  t.onTestFinished(() => renderer.dispose())
  renderer.bindInput({
    exit() {},
    cancel() {},
    submit: () => assert.fail('the read-only Browser must capture Enter'),
    steer() {},
    pasteMedia: () => {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true, shouldRememberInput: () => true,
    noteUserInput() {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker() {}, openModelQuick() {}, openSessionBrowser() {}, sessionBrowserAvailable: () => true, openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
  })
  const browserPresentation = renderer.sessionBrowserPresentation
  assert.ok(browserPresentation, 'the pane advertises picker, row, overlay, text and scroll')
  let presentedDirectoryEntry: boolean | undefined
  let presentedInitialDirectoryEntry: boolean | undefined
  let presentedInitialDirectoryPath: string | undefined
  let presentedHandleDisposed: boolean | undefined
  let latestPresentedHandle: import('../../src/app/command/session-browser-presentation.ts').SessionBrowserPanelHandle | undefined
  let latestReadSnapshot: import('../../src/app/command/session-browser-presentation.ts').SessionBrowserReadSnapshot | undefined
  const inspectorSelections: Array<import('../../src/app/command/session-browser-presentation.ts').SessionInspectorSelection | undefined> = []
  const readPresentation = {
    open: (request: Parameters<typeof browserPresentation.open>[0]) => {
      presentedDirectoryEntry = request.initialDirectoryChooser
      presentedInitialDirectoryEntry = request.initialDirectoryEntry
      presentedInitialDirectoryPath = request.initialDirectoryPath
      // Record what the REAL native Presenter itself reports (its committed
      // renderLayer), while still forwarding every report to the read owner.
      const own = request.onInspectorSelection
      const observed = own === undefined ? request : {
        ...request,
        onInspectorSelection: (selection: import('../../src/app/command/session-browser-presentation.ts').SessionInspectorSelection | undefined) => {
          inspectorSelections.push(selection)
          own(selection)
        },
      }
      const rawHandle = browserPresentation.open(observed)
      const handle = {
        isDisposed: () => rawHandle.isDisposed(),
        setSnapshot: (
          snapshot: import('../../src/app/command/session-browser-presentation.ts').SessionBrowserReadSnapshot,
          options?: { readonly initialQuery?: string; readonly inspectorOnly?: boolean },
        ) => {
          latestReadSnapshot = snapshot
          rawHandle.setSnapshot(snapshot, options)
        },
        close: () => rawHandle.close(),
      }
      latestPresentedHandle = handle
      presentedHandleDisposed = handle.isDisposed()
      return handle
    },
    notify: browserPresentation.notify,
  }
  const diag = createDiag({ stderrLevel: 'off' })
  t.onTestFinished(() => diag.dispose())
  // SB-3: the ONE Client-root archive observation, started before the open and
  // borrowed by the Browser instead of a per-open follow. A case that does not
  // configure Workspace facts still needs a PROVEN archive fact for admission;
  // the shared fake publishes the truthful empty composition baseline (nothing
  // archived), while the read owner keeps that case's flat Workspace fallback.
  const archiveController = new AbortController()
  const workspaceArchive = new WorkspaceArchiveObservation({
    facts: workspaceFacts ?? unconfiguredSessionWorkspaceFacts(),
    signal: archiveController.signal,
    diag,
  })
  workspaceArchive.start()
  t.onTestFinished(() => { archiveController.abort(); workspaceArchive.dispose() })
  const resumeIntents: Array<{ sessionId: string; currentSessionId: string | undefined; source: string }> = []
  const resumeSettlements: Array<(outcome: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement) => void> = []
  let current = true
  const owner = createSessionBrowserReadOwner({
    reader: read,
    presentation: readPresentation,
    captureSubject: () => ({
      subject: {
        currentSessionId: currentSessionId ?? undefined,
        currentCwd: '/workspace/project',
        ...(currentSessionId === null && nextCreateWorkspaceId !== undefined ? { currentWorkspaceId: nextCreateWorkspaceId } : {}),
        isCurrent: () => current,
      },
      scope: { sessionId: currentSessionId ?? undefined } as SessionScope,
    }),
    diag,
    sessionId: () => currentSessionId ?? undefined,
    sessionWorkspaceFacts: workspaceFacts,
    workspaceArchive,
    ...ownerCallbacks,
    onResumeIntent: (intent, _scope, settle) => { resumeIntents.push(intent); resumeSettlements.push(settle) },
  })
  t.onTestFinished(() => owner.dispose())
  const readHandle = owner.open(openOptions)
  if (openOptions.initialDirectoryChooser !== true) {
    await waitUntil(`the Session Browser picker is ${expectedState}`, () => props(pane).state === expectedState)
  }
  if (waitForProjection) {
    await waitUntil('the first projection batch is visible', () => items(pane).some((entry) => entry.label === 'Needle current title'))
  }
  return {
    pane,
    renderer,
    owner,
    readHandle,
    resumeIntents,
    resumeSettlements,
    fatals,
    presentedDirectoryEntry: () => presentedDirectoryEntry,
    presentedInitialDirectoryEntry: () => presentedInitialDirectoryEntry,
    presentedInitialDirectoryPath: () => presentedInitialDirectoryPath,
    presentedHandleDisposed: () => presentedHandleDisposed,
    presentedHandleIsDisposed: () => latestPresentedHandle?.isDisposed(),
    latestInspector: () => latestReadSnapshot?.inspector,
    latestSnapshot: () => latestReadSnapshot,
    publishSnapshot: (
      snapshot: SessionBrowserReadSnapshot,
      options?: { readonly initialQuery?: string; readonly inspectorOnly?: boolean },
    ) => { latestPresentedHandle?.setSnapshot(snapshot, options) },
    inspectorSelections,
    moveSubject: () => { current = false },
  }
}

test('raw query text and cursor survive a late projection while input continues', async (t) => {
  const projection = deferred<Map<string, SessionProjectionSummary>>()
  const searches: string[] = []
  let projectionStarted = false
  const m = await mounted(t, reader({
    list: async () => [row('session-current', { live: true }), row('session-query-result')],
    projectionBatch: async () => {
      projectionStarted = true
      return projection.promise
    },
    searchStream: async function* (query) {
      searches.push(query)
      yield* searchPages({ items: [], hasMore: false, complete: true })
    },
  }), false, 'ready', { initialQuery: 'hello' })
  const { pane } = m

  assert.equal(props(pane).query, 'hello', 'the explicit initial query seeds the native input once')
  assert.equal(props(pane).cursor, 5)
  assert.deepEqual(searches, ['hello'])
  await waitUntil('the first projection batch is held', () => projectionStarted)
  pane.key(' ')
  await waitUntil('the trailing space reaches the native input', () => props(pane).query === 'hello ')
  assert.equal(props(pane).cursor, 6)

  projection.resolve(new Map([['session-query-result', { title: 'hello projected result' }]]))
  await waitUntil('the late projection contributes a metadata result', () =>
    items(pane).some((item) => item.id === 'session:session-query-result'))
  assert.equal(props(pane).query, 'hello ')
  assert.equal(props(pane).cursor, 6)
  assert.deepEqual(searches, ['hello'], 'the same canonical query does not restart Host Search')

  pane.key('world')
  await waitUntil('typing continues after the retained separator', () => props(pane).query === 'hello world')
  assert.equal(props(pane).cursor, 11)
  assert.equal(m.fatals.length, 0)
})

test('TSP paints Scheduled only for idle rows targeted by an active schedule', async (t) => {
  const activity = [
    {
      sessionId: 'session-current',
      running: true,
      pendingKinds: [] as const,
      continuedQuestionCallIds: [] as const,
      attention: 'none' as const,
      attentionSourceState: 'known' as const,
    },
    {
      sessionId: 'session-other',
      running: false,
      pendingKinds: [] as const,
      continuedQuestionCallIds: [] as const,
      attention: 'none' as const,
      attentionSourceState: 'known' as const,
    },
  ]
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => fixedActivityObservation(rows =>
      activity.filter(fact => rows.some(row => row.id === fact.sessionId))),
    readActivity: async () => { throw new Error('the Browser never takes a whole-roster sample') },
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const,
          items: [{ workspaceId: 'ws', path: '/srv/ws', title: 'Workspace', sessionIds: ['session-current', 'session-other'] }],
        }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const listeners = new Set<() => void>()
  let entries: readonly ScheduleCatalogEntry[] = [
    {
      id: 'sched-working', status: 'active', target: { kind: 'session', sessionId: 'session-current' },
    },
    {
      id: 'sched-idle', status: 'active', target: { kind: 'session', sessionId: 'session-other' },
    },
    {
      id: 'sched-paused', status: 'paused', target: { kind: 'session', sessionId: 'session-other' },
    },
  ] as unknown as readonly ScheduleCatalogEntry[]
  const schedule = {
    catalog: async () => entries,
    onChanged: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as unknown as SchedulePort
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, { schedule })
  const { pane } = m
  const badges = (id: string): Array<Record<string, unknown>> =>
    (items(pane).find(item => item.id === `session:${id}`)?.badges ?? []) as Array<Record<string, unknown>>
  await waitUntil('the idle scheduled badge is painted', () =>
    badges('session-other').some(badge => badge.text === 'Scheduled' && badge.tone === 'muted'))
  assert.equal(badges('session-current').some(badge => badge.text === 'Scheduled'), false,
    'the working row keeps its primary Working status without a Scheduled badge')
  assert.match(String(items(pane).find(item => item.id === 'session:session-current')?.detail ?? ''), /Working/u)
  entries = []
  for (const listener of [...listeners]) listener()
  await waitUntil('a schedule change removes the badge', () =>
    badges('session-other').some(badge => badge.text === 'Scheduled') === false)
  assert.equal(listeners.size, 1, 'the subscription remains attached until close')
})

test('whitespace-only input while typed Resume loads suppresses the native direct switch', async (t) => {
  const listed = deferred<SessionSummary[] | undefined>()
  const searches: string[] = []
  t.onTestFinished(() => listed.resolve([row('session-target')]))
  const m = await mounted(t, reader({
    list: async () => listed.promise,
    searchStream: async function* (query) {
      searches.push(query)
      yield* searchPages(undefined)
    },
  }), false, 'loading', {
    directMatch: { query: 'session-target', find: findSessionMatch },
  })
  const { pane } = m

  pane.key(' ')
  await waitUntil('the whitespace-only edit reaches the native input', () => props(pane).query === ' ')
  assert.equal(props(pane).cursor, 1)
  listed.resolve([row('session-current', { live: true }), row('session-target')])

  assert.deepEqual(await m.readHandle.settlement, { kind: 'ready' })
  await waitUntil('the Browser remains open with the listed target', () =>
    picker(pane) !== undefined && items(pane).some((item) => item.id === 'session:session-target'))
  assert.deepEqual(m.resumeIntents, [], 'whitespace-only user editing supersedes typed /resume')
  assert.deepEqual(searches, [], 'an unchanged canonical query does not start Host Search')
  assert.equal(props(pane).query, ' ')
  assert.equal(props(pane).cursor, 1)
  assert.equal(m.fatals.length, 0)
})

test('workspace-first TSP browse uses official Workspace ids and emits real folder items', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const,
          items: [
            { workspaceId: 'ws-project', path: '/srv/project', title: 'Project', sessionIds: ['session-current'] },
            { workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['session-other'] },
          ],
        }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { cwd: '/unrelated' })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts)
  await waitUntil('official Workspace folder item', () => items(m.pane).some(item => item.id === 'workspace:ws-project'))
  assert.ok(items(m.pane).some(item => item.id === 'workspace:ws-other'))
  assert.ok(items(m.pane).some(item => item.id === 'session:session-current'))
  assert.ok(!order(m.pane).some(entry => typeof entry !== 'string'), 'Workspace identity is a real PickerItem, not a PickerGroup header')
})
test('keyboard Enter toggles the selected Folder and reveals selected Show more rows, never resuming a stale Session', async (t) => {
  const sessionRows = [row('session-current', { live: true }), ...Array.from({ length: 10 }, (_, index) => row(`session-history-${index}`, { updatedAt: 900 - index }))]
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [{ workspaceId: 'ws-current', path: '/srv/project', title: 'Project', sessionIds: sessionRows.map(item => item.id) }] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({ list: async () => sessionRows }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  await waitUntil('official folder and Show more rows are painted', () => items(pane).some(item => item.id === 'more:ws-current'))
  sendSelect(pane, 'workspace:ws-current', picker(pane)!.id)
  pane.key('\r')
  await waitUntil('Enter collapses the selected folder', () => items(pane).some(item => item.id === 'workspace:ws-current' && item.open === false))
  assert.deepEqual(m.resumeIntents, [], 'Folder Enter never resumes the previously selected current Session')
  assert.ok(!items(pane).some(item => item.id === 'session:session-current'), 'manual collapse never pins an active or current Session row')
  assert.ok(!items(pane).some(item => item.id === 'more:ws-current'), 'collapsed folders contain only the Folder item')
  pane.key('\r')
  await waitUntil('Enter explicitly reopens the Folder and its history watermark', () => items(pane).some(item => item.id === 'session:session-history-7'))
  sendSelect(pane, 'more:ws-current', picker(pane)!.id)
  await waitUntil('the Show more typed row is selected', () => props(pane).selected === 'more:ws-current')
  pane.key('\r')
  await waitUntil('Show more Enter exposes the previously hidden history row', () => items(pane).some(item => item.id === 'session:session-history-9'))
  assert.deepEqual(m.resumeIntents, [], 'Show more Enter never resumes a stale Session')
})

test('expanding a non-current TSP folder reveals its first five history rows', async (t) => {
  const history = Array.from({ length: 7 }, (_, index) => row(`session-tsp-history-${index}`, { updatedAt: 900 - index }))
  const allRows = [row('session-current', { live: true }), ...history]
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-current', path: '/srv/current', title: 'Current', sessionIds: ['session-current'] },
          { workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: history.map(item => item.id) },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({ list: async () => allRows }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  await waitUntil('non-current folder begins collapsed', () => items(pane).some(item => item.id === 'workspace:ws-other'))
  assert.ok(!items(pane).some(item => item.id === 'more:ws-other'))
  assert.ok(!items(pane).some(item => item.id === 'session:session-tsp-history-0'))
  sendSelect(pane, 'workspace:ws-other', picker(pane)!.id)
  await waitUntil('Folder selection commits before Enter', () => props(pane).selected === 'workspace:ws-other')
  pane.key('\r')
  await waitUntil('explicit expansion reveals the first history batch', () => items(pane).some(item => item.id === 'session:session-tsp-history-4'))
  assert.ok(items(pane).some(item => item.id === 'session:session-tsp-history-0'))
  assert.ok(!items(pane).some(item => item.id === 'session:session-tsp-history-5'), 'first expansion exposes five rows, not all history')
  assert.deepEqual(m.resumeIntents, [], 'folder expansion is never Resume')
})
test('sessionless TSP Browse prioritizes the Host-confirmed next-create Workspace without claiming Session membership', async (t) => {
  const nextRows = Array.from({ length: 10 }, (_, index) => row(`session-next-${index}`, { updatedAt: 1000 - index }))
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-other', path: '/other', title: 'Other', sessionIds: [] },
          { workspaceId: 'ws-next', path: '/next', title: 'Next target', sessionIds: nextRows.map(item => item.id) },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({ list: async () => nextRows }), false, 'ready', {}, { sessionBrowser: true }, facts, {}, null, 'ws-next')
  const { pane } = m
  await waitUntil('sessionless Workspace rows are ready', () => items(pane).some(item => item.id === 'workspace:ws-next'))
  const rows = items(pane) as Array<{ readonly id: string; readonly label: string }>
  assert.equal(rows[0]?.id, 'workspace:ws-next', 'the Host-confirmed destination is the first official folder')
  assert.ok(rows[0]?.label.includes('Next'), 'the folder is marked as a next-create destination, not Current Session membership')
  assert.equal(rows.filter(item => item.id.startsWith('session:session-next-')).length, 8, 'the next-create Workspace gets the current-directory history watermark')
  assert.ok(rows.some(item => item.id === 'more:ws-next'), 'remaining history stays incrementally discoverable')
  assert.equal(m.resumeIntents.length, 0, 'showing a next-create Workspace does not activate any Session')
})
test('Welcome chooser lists official folders and Add directory retains rejected paths before returning on success', async (t) => {
  const view = new SessionBrowserViewOwner()
  const submittedPaths: string[] = []
  const settlements: Array<(outcome: import('../../src/app/command/session-browser-presentation.ts').SessionBrowserDirectorySettlement) => void> = []
  let selectedWorkspace: { readonly id: string; readonly path: string } | undefined
  const workspaceFacts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [{ workspaceId: 'ws-existing', path: '/srv/existing', title: 'Existing', sessionIds: [] }] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({ list: async () => [] }), false, 'ready', {
    initialDirectoryChooser: true,
  }, { sessionBrowser: true }, workspaceFacts, {
    onAddDirectory: (path, settle) => { submittedPaths.push(path); settlements.push(settle) },
    onUseDirectory: (id, path) => { selectedWorkspace = { id, path } },
    sessionBrowserView: view,
  }, null)
  const { pane } = m
  assert.equal(m.presentedDirectoryEntry(), true, 'ReadOwner passes Welcome chooser mode to the same TSP presentation')
  await waitUntil('Welcome chooser presents a real official Workspace Folder', () => items(pane).some(item => item.id === 'workspace:ws-existing'))
  assert.equal(props(pane).title, 'Sessions', 'the chooser starts at the common Browser folder list')
  // F4 and the Actions View item are inert in the Sessionless chooser: the
  // chooser forces Workspace rendering and may never rewrite the saved Group.
  pane.key('\x1bOS')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(props(pane).title, 'Sessions', 'F4 never opens View Options in the chooser')
  assert.equal(view.groupMode(), 'workspace', 'an attempted chooser View gesture mutates no preference')
  sendSelect(pane, 'workspace:ws-existing', picker(pane)!.id)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(pickerActionByBase(pane, 'use-directory', BROWSER), `selected=${String(props(pane).selected)}; actions=${JSON.stringify(props(pane).actions)}; items=${JSON.stringify(items(pane).map(item => item.id))}`)
  await waitUntil('the sessionless folder selection is committed before actions', () => {
    const action = pickerActionByBase(pane, 'use-directory', BROWSER)
    return action !== undefined && action.disabled === undefined && action.primary === true
  })
  // The compact footer keeps ONE primary; Add directory is a same-layer Actions
  // item that must reach the SAME real path chooser.
  await openActions(pane)
  assert.ok(!items(pane).some(item => item.id === 'action:view'),
    'the chooser Actions page offers no View Options item')
  await chooseMenuItem(pane, 'Add directory')
  await waitUntil('Add directory uses the same Picker path query', () => props(pane).title === 'Add directory')
  pane.key('/client/proposed')
  await waitUntil('absolute path edits reach the native Picker query', () => props(pane).query === '/client/proposed')
  pane.key('\r')
  await waitUntil('the Host path reaches the registered resolver owner', () => submittedPaths.length === 1)
  settlements[0]!({ kind: 'failed', message: 'unavailable on Host' })
  await waitUntil('a rejected Host path leaves the chooser input intact', () => props(pane).query === '/client/proposed')
  assert.ok(sheetText(pane, 'dock').includes('unavailable on Host'), 'the path refusal remains visible in shared Dock notice')
  pane.key('\r')
  await waitUntil('retry submits the retained absolute path', () => submittedPaths.length === 2)
  assert.deepEqual(submittedPaths, ['/client/proposed', '/client/proposed'])
  settlements[1]!({ kind: 'registered', workspaceId: 'ws-new', path: '/host/canonical' })
  await waitUntil('successful chooser registration returns to Welcome', () => picker(pane) === undefined)
  assert.equal(m.fatals.length, 0)
})

test('a failed Activity sample is ONE low-noise diagnostic and never fabricates idle facts', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => failingActivityObservation('activity sample refused'),
    readActivity: async () => { throw new Error('the Browser never takes a whole-roster sample') },
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-folder', path: '/srv/folder', title: 'Folder', sessionIds: ['session-current', 'session-other'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  await waitUntil('the failed Activity sample is diagnosed', () =>
    String(props(pane).message ?? '').includes('Activity unavailable: activity sample refused'))
  const currentItem = items(pane).find(item => item.id === 'session:session-current')
  assert.ok(currentItem !== undefined, 'the roster stays usable after a failed Activity read')
  assert.doesNotMatch(String(currentItem?.detail), /Working|Needs attention/u, 'no idle/working fact is fabricated')
  sendSelect(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('the row is selected', () => props(pane).selected === 'session:session-current')
  // F2 is the direct read-only shortcut; the compact footer no longer carries a
  // Details button.
  pane.key('\x1bOQ')
  await waitUntil('Details opens', () => details(pane) !== undefined)
  const grids = detailGroups(pane)
  assert.deepEqual(grids.get('activity')?.filter(([label]) => ['Running', 'Pending', 'Source'].includes(label)), [
    ['Running', 'Unknown'],
    ['Pending', 'Pending unknown'],
    ['Source', 'unknown'],
  ], 'a failed sample stays Unknown, never idle/none')
})

test('a Folder or Show more selection never inherits the previous Session actions', async (t) => {
  const history = Array.from({ length: 12 }, (_, index) => row(`session-history-${index}`, { updatedAt: 80 - index }))
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-folder', path: '/srv/folder', title: 'Folder', sessionIds: ['session-current', 'session-other', ...history.map(item => item.id)] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 }), ...history],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onAddDirectory: () => {},
    onWorkspaceNewSession: () => {},
    sessionBrowserView: new SessionBrowserViewOwner(),
  })
  const { pane } = m
  await waitUntil('the Folder and its children are listed', () => items(pane).some(item => item.id === 'workspace:ws-folder'))
  sendSelect(pane, 'workspace:ws-folder', picker(pane)!.id)
  await waitUntil('the Folder is the typed selection', () => props(pane).selected === 'workspace:ws-folder')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'the inapplicable Resume primary is omitted, never targeting the Session selected before the Folder')
  assert.equal(pickerActionByBase(pane, 'details', BROWSER), undefined,
    'Details is a same-layer Actions item, never a Folder Footer button')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'new-session'],
    'the compact Folder footer is Close + Actions + the ONE applicable Folder primary')
  await openActions(pane)
  assert.deepEqual(items(pane).map((item) => item.id), ['action:view', 'action:add-directory'],
    'a Folder with New session as its primary exposes only the shared secondary actions')
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to the same Browse Folder', () => props(pane).selected === 'workspace:ws-folder')
  assert.deepEqual(m.resumeIntents, [], 'an omitted Folder-era Resume dispatches nothing')
  // A real re-expanded Folder exposes Show more; selecting it has the same rule.
  pane.key('\r')
  await waitUntil('Enter collapses the currently expanded Folder', () =>
    items(pane).some(item => item.id === 'workspace:ws-folder' && item.open === false))
  pane.key('\r')
  await waitUntil('Enter expands the Folder and reveals Show more', () => items(pane).some(item => item.id === 'more:ws-folder'))
  sendSelect(pane, 'more:ws-folder', picker(pane)!.id)
  await waitUntil('Show more is the typed selection', () => props(pane).selected === 'more:ws-folder')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'Show more has no Session target, so no disabled Resume placeholder is painted')
  assert.deepEqual(footerBases(pane), ['close', 'actions'],
    'no target keeps the safe Close + Actions core')
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('a Session row is selected again', () => props(pane).selected === 'session:session-other')
  await waitUntil('Resume is the ONE primary for that Session',
    () => pickerActionByBase(pane, 'resume', BROWSER)?.primary === true)
})

test('synthetic Unassigned/ambiguous groups never authorize a Host create or directory adoption', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-empty', path: '/srv/empty', title: 'Empty', sessionIds: [] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-unassigned', { title: '\u001b[31m', cwd: '/synthetic/source' })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onUseDirectory: () => { throw new Error('synthetic groups must never adopt a directory') },
    onWorkspaceNewSession: () => { throw new Error('synthetic groups must never create a Session') },
  }, null)
  const { pane } = m
  await waitUntil('the synthetic Unassigned group is listed', () => items(pane).some(item => item.id === 'workspace:unassigned'))
  sendSelect(pane, 'workspace:unassigned', picker(pane)!.id)
  await waitUntil('the synthetic group is selected', () => props(pane).selected === 'workspace:unassigned')
  if (!items(pane).some(item => item.id === 'session:session-unassigned')) {
    sendActivate(pane, 'workspace:unassigned', picker(pane)!.id)
  }
  await waitUntil('the synthetic child is listed', () => items(pane).some(item => item.id === 'session:session-unassigned'))
  const syntheticChild = items(pane).find(item => item.id === 'session:session-unassigned')!
  assert.equal(syntheticChild.label, shortSessionId('session-unassigned'),
    'a control-only title falls back to the canonical short id')
  assert.match(String(syntheticChild.detail), /synthetic\/source/u,
    'a synthetic group keeps its real cwd source hint')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'a synthetic group is not an official Workspace, so no New primary is fabricated')
  assert.equal(pickerActionByBase(pane, 'use-directory', BROWSER), undefined,
    'a synthetic group never becomes an adoptable directory primary')
  assert.deepEqual(footerBases(pane), ['close'],
    'a synthetic Folder with no applicable action paints only the safe Close core')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(m.fatals.length, 0, 'no Host create or adoption was attempted for the synthetic group')
})

test('the same Activity facts paint the compact row status and the complete Details facts', async (t) => {
  const activity = [
    {
      sessionId: 'session-current',
      running: true,
      pendingKinds: [] as const,
      continuedQuestionCallIds: [] as const,
      attention: 'none' as const,
      attentionSourceState: 'known' as const,
    },
  ]
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => fixedActivityObservation(rows => activity.filter(fact => rows.some(row => row.id === fact.sessionId))),
    readActivity: async () => { throw new Error('the Browser never takes a whole-roster sample') },
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-folder', path: '/srv/folder', title: 'Folder', sessionIds: ['session-current', 'session-other'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  // Wait for the accepted Activity sample to be painted: the row detail is the
  // authoritative observation, and it also settles the frame revision before
  // the Details action is dispatched.
  await waitUntil('the working row paints its positive status', () => String(
    items(pane).find(item => item.id === 'session:session-current')?.detail ?? '',
  ).includes('Working'))
  const currentItem = items(pane).find(item => item.id === 'session:session-current')!
  assert.match(String(currentItem.detail), /Working/u, 'the compact row carries the positive working fact')
  sendSelect(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('the current row is selected', () => props(pane).selected === 'session:session-current')
  // Use the direct read-only chord: the compact footer carries Close/Actions/primary.
  pane.key('\x1bOQ')
  await waitUntil('Details opens', () => details(pane) !== undefined)
  const grids = detailGroups(pane)
  assert.deepEqual(grids.get('activity')?.filter(([label]) => ['Running', 'Pending', 'Source'].includes(label)), [
    ['Running', 'Yes'],
    ['Pending', 'No pending'],
    ['Source', 'known'],
  ], `Details keeps the complete activity truth: ${JSON.stringify(grids.get('activity'))}`)
})

test('global Cards search never keeps a Folder-only Footer action target', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-folder', path: '/srv/folder', title: 'Folder', sessionIds: ['session-current', 'session-other'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, { onWorkspaceNewSession: () => {} })
  const { pane } = m
  await waitUntil('the Folder is listed', () => items(pane).some(item => item.id === 'workspace:ws-folder'))
  sendSelect(pane, 'workspace:ws-folder', picker(pane)!.id)
  await waitUntil('the Folder is selected with its action', () => props(pane).selected === 'workspace:ws-folder'
    && pickerActionByBase(pane, 'new-session', BROWSER)?.primary === true)
  pane.key('needle')
  await waitUntil('typing enters the global Cards search', () => props(pane).layout === 'cards')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'Cards never offer a Folder-only New session with an invisible prior target')
  assert.equal(pickerActionByBase(pane, 'use-directory', BROWSER), undefined)
  pane.key('\x1b')
  await waitUntil('clearing the query restores the browse Folder selection', () =>
    props(pane).layout === 'tree' && props(pane).selected === 'workspace:ws-folder')
  await waitUntil('the Folder action is restored with the visible Folder', () =>
    pickerActionByBase(pane, 'new-session', BROWSER)?.primary === true)
})

test('the Folder New session action delegates its exact Workspace and retires only on the commit continuation', async (t) => {
  const requests: Array<{ readonly workspaceId: string; readonly close: () => void }> = []
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-folder', path: '/srv/folder', title: 'Folder', sessionIds: ['session-current', 'session-other'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onWorkspaceNewSession: (workspaceId, closeAfterCommit) => { requests.push({ workspaceId, close: closeAfterCommit }) },
  })
  const { pane } = m
  await waitUntil('the official folder is listed', () => items(pane).some(item => item.id === 'workspace:ws-folder'))
  sendSelect(pane, 'workspace:ws-folder', picker(pane)!.id)
  await waitUntil('the Folder is selected before its action', () => props(pane).selected === 'workspace:ws-folder')
  const action = pickerActionByBase(pane, 'new-session', BROWSER)
  assert.ok(action !== undefined && action.disabled === undefined, 'New session is offered for the selected Folder')
  sendPickerAction(pane, 'new-session', BROWSER)
  await waitUntil('the action reaches the shared command owner', () => requests.length === 1)
  assert.equal(requests[0]!.workspaceId, 'ws-folder', 'the existing /new transaction receives the official WorkspaceId')
  assert.ok(picker(pane) !== undefined, 'a refusal (no commit continuation) keeps the same Browser open')
  assert.deepEqual(m.resumeIntents, [], 'Folder New session never becomes a Resume intent')
  requests[0]!.close()
  await waitUntil('the committed transaction continuation retires the Browser', () => picker(pane) === undefined)
})

test('a failed first-submit chooser opens the same TSP Browser prefilled in Host path mode and submits once per settlement', async (t) => {
  const submittedPaths: string[] = []
  const settlements: Array<(outcome: import('../../src/app/command/session-browser-presentation.ts').SessionBrowserDirectorySettlement) => void> = []
  const m = await mounted(t, reader({ list: async () => [] }), false, 'ready', {
    initialDirectoryChooser: true,
    initialDirectoryEntry: true,
    initialDirectoryPath: '/launch/failed',
  }, { sessionBrowser: true }, undefined, {
    onAddDirectory: (path, settle) => { submittedPaths.push(path); settlements.push(settle) },
  }, null)
  const { pane } = m
  assert.equal(m.presentedDirectoryEntry(), true)
  assert.equal(m.presentedInitialDirectoryEntry(), true)
  assert.equal(m.presentedInitialDirectoryPath(), '/launch/failed')
  await waitUntil('the same Browser opens directly in the retained Host path mode', () =>
    props(pane).title === 'Add directory' && props(pane).query === '/launch/failed')
  pane.key('\r')
  await waitUntil('the failed launch path reaches Host resolution once', () => submittedPaths.length === 1)
  pane.key('\r')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(submittedPaths, ['/launch/failed'], 'the verification owner is single-flight until settlement')
  settlements[0]!({ kind: 'failed', message: 'refused on Host' })
  await waitUntil('failure retains the launch path in the same submode', () => props(pane).query === '/launch/failed')
  assert.equal(props(pane).title, 'Add directory')
  // Escape from the action-focused path submode cancels the PATH ENTRY, never
  // the whole Browser: the retained path and the same Picker stay live.
  pane.key('\t')
  await waitUntil('Tab focuses the path actions', () => props(pane).focus !== 'list')
  pane.key('\u001b')
  await waitUntil('Escape in path mode cancels only the path entry', () => picker(pane) !== undefined && props(pane).title === 'Sessions')
  // Add directory is a same-layer Actions item in the compact design.
  await openActions(pane)
  assert.ok(!items(pane).some(item => item.id === 'action:view'),
    'the chooser Actions page offers no View Options item')
  await chooseMenuItem(pane, 'Add directory')
  await waitUntil('the path editor reopens for the same Browser', () => props(pane).title === 'Add directory')
  assert.equal(props(pane).query, '', 'a cancelled path entry starts empty')
  pane.key('/launch/failed')
  pane.key('\t')
  pane.key('\r')
  await waitUntil('the visible Use directory action retries the retained path', () => submittedPaths.length === 2)
  settlements[1]!({ kind: 'registered', workspaceId: 'ws-launch', path: '/host/canonical' })
  await waitUntil('Host success closes the existing chooser lease', () => picker(pane) === undefined)
  assert.equal(m.fatals.length, 0)
})
test('Use directory selects a canonical official Workspace and closes the sessionless chooser', async (t) => {
  let selectedWorkspace: { readonly id: string; readonly path: string } | undefined
  const workspaceFacts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [{ workspaceId: 'ws-existing', path: '/srv/canonical', title: 'Existing', sessionIds: [] }] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({ list: async () => [] }), false, 'ready', { initialDirectoryChooser: true },
    { sessionBrowser: true }, workspaceFacts, {
      onUseDirectory: (id, path) => { selectedWorkspace = { id, path } },
    }, null)
  await waitUntil('official chooser Folder is visible', () => items(m.pane).some(item => item.id === 'workspace:ws-existing'))
  sendSelect(m.pane, 'workspace:ws-existing', picker(m.pane)!.id)
  await waitUntil('Use directory is enabled for the selected sessionless folder', () => {
    const action = pickerActionByBase(m.pane, 'use-directory', BROWSER)
    return action !== undefined && action.disabled === undefined
  })
  sendPickerAction(m.pane, 'use-directory', BROWSER)
  await waitUntil('Use directory returns from the same Browser', () => picker(m.pane) === undefined)
  assert.deepEqual(selectedWorkspace, { id: 'ws-existing', path: '/srv/canonical' })
})

test('native Browser flat fallback keeps all listed Sessions, then a global cards union with Host-owned excerpts', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  const initial = props(pane)
  assert.equal(initial.layout, 'tree')
  assert.equal(initial.size, 'lg')
  assert.deepEqual(initial.current, ['session:session-current'])
  assert.equal(initial.selected, 'session:session-current')
  assert.equal(initial.scopes, undefined)
  assert.deepEqual(items(pane).map((entry) => entry.id), [
    'session:session-current',
    'session:session-other',
    'session:session-content',
    'session:session-cross-child',
    'session:session-orphan',
    'session:session-cycle-a',
    'session:session-cycle-b',
  ])
  assert.deepEqual(items(pane).map((entry) => entry.depth), [0, 0, 0, 0, 0, 0, 0],
    'missing official Workspace baseline paints one flat fallback, never cwd groups')
  assert.deepEqual(order(pane), items(pane).map(entry => String(entry.id)))
  assert.equal(items(pane)[0]?.label, 'Needle current title', 'terminal sequences are removed from projected titles')

  const pickerId = picker(pane)!.id
  const surfaceId = pane.frames().at(-1)!.sf
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'the current Session has no applicable primary, so no disabled Resume placeholder is painted')
  assert.deepEqual(footerBases(pane), ['close', 'actions'])
  assert.equal(m.resumeIntents.length, 0, 'the current row emits no Resume intent')
  assert.ok(picker(pane) !== undefined, 'the current Browser stays open')
  sendSelect(pane, 'session:session-other', pickerId)
  await waitUntil('a non-current row is selected', () => props(pane).selected === 'session:session-other')
  assert.deepEqual(props(pane).current, ['session:session-current'])
  const resumeAction = pickerActionByBase(pane, 'resume', BROWSER)
  assert.ok(resumeAction)
  assert.equal(resumeAction.disabled, undefined, 'a listed non-current row enables Resume')
  assert.equal(resumeAction.primary, true, 'Resume is the enabled primary footer action')
  const oldResumeActionId = String(resumeAction.id)
  assert.match(oldResumeActionId, /^resume#/u, 'the rendered Resume action carries its frame revision')

  sendAction(pane, oldResumeActionId, undefined, pickerId)
  await waitUntil('footer activation dispatches one resume intent', () => m.resumeIntents.length === 1)
  assert.deepEqual(m.resumeIntents[0], {
    sessionId: 'session-other', currentSessionId: 'session-current', source: 'footer',
  })
  await waitUntil('the pending switch withholds the primary', () =>
    pickerActionByBase(pane, 'resume', BROWSER) === undefined)
  sendActivate(pane, 'session:session-other', pickerId)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(m.resumeIntents.length, 1, 'the pending row activation cannot dispatch twice')
  m.resumeSettlements[0]!({ kind: 'switched', sessionId: 'session-other' })
  await waitUntil('settling the operation restores the Resume primary', () =>
    pickerActionByBase(pane, 'resume', BROWSER)?.primary === true)

  const settledResumeAction = pickerActionByBase(pane, 'resume', BROWSER)
  assert.ok(settledResumeAction)
  assert.notEqual(String(settledResumeAction.id), oldResumeActionId,
    'the settled Footer action belongs to a newer frame revision')
  pane.event({ ev: 'action', sf: surfaceId, id: pickerId, act: oldResumeActionId })
  pane.event({ ev: 'action', sf: `${surfaceId}-foreign`, id: pickerId, act: String(settledResumeAction.id) })
  pane.event({ ev: 'select', sf: surfaceId, id: pickerId, item: 'session:not-listed' })
  sendSelect(pane, 'session:session-cross-child', pickerId)
  await waitUntil('later valid selection is processed', () => props(pane).selected === 'session:session-cross-child')
  assert.equal(m.resumeIntents.length, 1,
    'an old resume#revision, foreign surface, or unlisted row dispatches no extra Resume')
  assert.equal(details(pane), undefined, 'stale action tokens and unlisted row ids cannot enter Details')
  assert.deepEqual(props(pane).current, ['session:session-current'])

  pane.key('needle')
  await waitUntil('global cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  assert.equal(props(pane).query, 'needle')
  assert.deepEqual(items(pane).map((entry) => entry.id), ['session:session-current', 'session:session-content'])
  assert.deepEqual(order(pane), items(pane).map((entry) => entry.id), 'global search Cards do not carry workspace groups')
  const currentCard = items(pane)[0]!
  const contentCard = items(pane)[1]!
  assert.equal((currentCard.badges as Array<Record<string, unknown>>)[0]?.text, 'Both')
  assert.ok((contentCard.badges as Array<Record<string, unknown>>).some((badge) => badge.text === 'Content'))
  assert.match(String(contentCard.detail), /Host content excerpt/u)
  assert.doesNotMatch(String(contentCard.detail), /\u001b/u, 'Host excerpt is terminal-sanitized at presentation')
  assert.equal(props(pane).total, 2)
  assert.match(String(props(pane).message), /refine the query/u, 'hasMore is a refine hint, never a page request')
  assert.equal(m.fatals.length, 0)
})

test('a hidden quiet current blank re-anchors on its proved current Folder', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-current', path: '/srv/current', title: 'Project', sessionIds: ['session-current', 'session-other'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current', { blank: true }), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onAddDirectory: () => {},
    onWorkspaceNewSession: () => {},
    sessionBrowserView: new SessionBrowserViewOwner(),
  })
  const { pane } = m
  await waitUntil('the current Folder is listed', () => items(pane).some(item => item.id === 'workspace:ws-current'))
  await waitUntil('the hidden current blank re-anchors on the Folder', () => props(pane).selected === 'workspace:ws-current')
  assert.ok(!items(pane).some(item => item.id === 'session:session-current'),
    'the quiet current blank has no synthetic item')
  assert.deepEqual(props(pane).current, [], 'no item carries a fabricated current marker')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER)?.label, 'New session · Current',
    'the existing New action of the proved Folder carries Current')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER)?.primary, true,
    'the proved Folder New action is the ONE compact primary')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'the inapplicable Resume primary is omitted')
  assert.equal(pickerActionByBase(pane, 'details', BROWSER), undefined,
    'Details is a same-layer Actions item, never a Folder Footer button')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'new-session'])
  await openActions(pane)
  assert.ok(items(pane).some(item => item.id === 'action:add-directory'),
    'the existing Add directory action remains reachable in the Folder Actions page')
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to the same Folder', () => props(pane).selected === 'workspace:ws-current')
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the ordinary sibling Session stays selectable', () => props(pane).selected === 'session:session-other')
})

test('native flat fallback filters quiet blanks and revokes Details/action/Inspector targets', async (t) => {
  const rows = [
    row('session-current', { title: 'Current visible', blank: false }),
    row('session-quiet', { title: 'Quiet blank', blank: true }),
    row('session-unknown', { title: 'Unknown visible' }),
  ]
  const m = await mounted(t, reader({ list: async () => rows }), false)
  const { pane } = m
  assert.deepEqual(items(pane).map(entry => entry.id), ['session:session-current', 'session:session-unknown'],
    'all flat fallback item paths consume the eligible corpus')

  const pickerId = picker(pane)!.id
  sendActivate(pane, 'session:session-quiet', pickerId)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(m.resumeIntents.length, 0, 'a hidden flat-fallback row cannot be activated')

  sendSelect(pane, 'session:session-unknown', pickerId)
  await waitUntil('the unknown row is selected', () => props(pane).selected === 'session:session-unknown')
  pane.key('\x1bOQ')
  await waitUntil('Details opens for the eligible row', () => details(pane) !== undefined)

  m.publishSnapshot({
    listState: 'ready',
    rows: [rows[0]!, { ...rows[2]!, blank: true, title: 'Unknown now quiet' }],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 2,
  })
  await waitUntil('the hidden Details target exits', () => details(pane) === undefined)
  assert.equal(props(pane).selected, 'session:session-current', 'selection re-anchors on an eligible survivor')
  assert.notEqual(m.inspectorSelections.at(-1)?.sessionId, 'session-unknown', 'the hidden target is not reported')

  m.publishSnapshot({
    listState: 'ready',
    rows: rows.map(entry => ({ ...entry, blank: true })),
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 3,
  })
  await waitUntil('the committed current quiet blank is filtered with the rest',
    () => items(pane).length === 0)
  assert.deepEqual(props(pane).current, [], 'no item carries a fabricated Current marker')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'without a proved Workspace no New action/Current target is fabricated')
  assert.equal(props(pane).state, 'ready', 'the hidden current blank does not fabricate a Host empty/error state')
})

test('TSP F2: an exact unmodified F2 opens the SAME admitted Details reading', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-folder', path: '/srv/folder', title: 'Folder', sessionIds: ['session-current', 'session-other'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  await waitUntil('the Folder baseline is listed', () => items(pane).some(item => item.id === 'workspace:ws-folder'))
  await waitUntil('the initial Session row is selected', () => props(pane).selected === 'session:session-current')

  pane.key('\x1bOQ')
  await waitUntil('exact F2 opens the same Details reading', () => details(pane) !== undefined)
  pane.key('\x1b')
  await waitUntil('Esc returns to the same Browser', () => details(pane) === undefined
    && props(pane).selected === 'session:session-current')

  // A Folder target has no Session reading to open.
  sendSelect(pane, 'workspace:ws-folder', picker(pane)!.id)
  await waitUntil('the Folder is selected', () => props(pane).selected === 'workspace:ws-folder')
  pane.key('\x1bOQ')
  await new Promise<void>(resolve => setTimeout(resolve, 50))
  assert.equal(details(pane), undefined, 'F2 on a Folder dispatches no reading')

  // A typed query with no accepted result target is inert.
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('a Session row is selected before the query', () => props(pane).selected === 'session:session-other')
  pane.key('needle')
  await waitUntil('typing enters the Cards query', () => props(pane).layout === 'cards')
  pane.key('\x1bOQ')
  await new Promise<void>(resolve => setTimeout(resolve, 50))
  assert.equal(details(pane), undefined, 'F2 in a typed query without a legal target dispatches no reading')
})

test('Current keyboard Enter closes the native Browser with no Resume intent', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  assert.equal(props(pane).selected, 'session:session-current', 'the current row is the initial selection')
  assert.deepEqual(props(pane).current, ['session:session-current'])
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'the current row has no applicable primary, never a disabled Resume placeholder')
  pane.key('\r')
  await waitUntil('Current Enter closes the Browser', () => picker(pane) === undefined)
  assert.deepEqual(m.resumeIntents, [], 'Current Enter is a Return, never a Resume intent')
  assert.equal(m.presentedHandleIsDisposed(), true, 'the same read handle is disposed by the Return')
  assert.equal(m.fatals.length, 0, 'returning to the same Session never fails')
})

test('Current native activate closes while native select only selects', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  const pickerId = picker(pane)!.id
  sendSelect(pane, 'session:session-current', pickerId)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(picker(pane) !== undefined, 'a native select on the current row only selects')
  assert.equal(props(pane).selected, 'session:session-current')
  assert.deepEqual(m.resumeIntents, [], 'native select never emits a Resume intent')
  sendActivate(pane, 'session:session-current', pickerId)
  await waitUntil('Current activate closes the Browser', () => picker(pane) === undefined)
  assert.deepEqual(m.resumeIntents, [], 'Current activate is a Return, never a Resume intent')
  assert.equal(m.presentedHandleIsDisposed(), true, 'the same read handle is disposed by the Return')
  assert.equal(m.fatals.length, 0)
})

test('a current Session paints no Resume placeholder while native Close still closes', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'the current Session never paints a disabled Resume button')
  assert.ok(picker(pane) !== undefined)
  assert.deepEqual(m.resumeIntents, [], 'no Resume intent is emitted for the current Session')
  sendPickerAction(pane, 'close', BROWSER)
  await waitUntil('native Close retires the Browser', () => picker(pane) === undefined)
  assert.deepEqual(m.resumeIntents, [])
})

test('a retired native Picker identity never closes or resumes the newer Browser', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  const oldPickerId = picker(pane)!.id
  const oldSurface = pane.frames().at(-1)!.sf
  pane.key('\r')
  await waitUntil('the first Browser returns on the current row', () => picker(pane) === undefined)

  m.owner.open()
  await waitUntil('the second Browser is ready', () => picker(pane) !== undefined && props(pane).state === 'ready')
  const newPickerId = picker(pane)!.id
  assert.notEqual(newPickerId, oldPickerId, 'a new open gets its own Picker identity')
  pane.event({ ev: 'activate', sf: oldSurface, id: oldPickerId, item: 'session:session-current' })
  pane.event({ ev: 'select', sf: oldSurface, id: oldPickerId, item: 'session:session-other' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(picker(pane) !== undefined, 'the retired identity cannot close the newer Browser')
  assert.equal(props(pane).selected, 'session:session-current', 'the retired identity cannot select in the newer Browser')
  assert.deepEqual(m.resumeIntents, [], 'the retired identity cannot resume')

  // A LIVE non-current activate keeps the pre-existing guarded Resume intent.
  sendSelect(pane, 'session:session-other', newPickerId)
  await waitUntil('the newer Browser selects the non-current row', () => props(pane).selected === 'session:session-other')
  sendActivate(pane, 'session:session-other', newPickerId)
  await waitUntil('the live non-current activate reaches the read owner', () => m.resumeIntents.length === 1)
  assert.deepEqual(m.resumeIntents[0], {
    sessionId: 'session-other', currentSessionId: 'session-current', source: 'activate',
  })
})

test('footer keyboard focus visits only the compact footer actions', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  const actionLabels = (): string[] => (props(pane).actions as Array<Record<string, unknown>>)
    .map((action) => String(action.label))

  pane.key('\t')
  await waitUntil('the first Tab focuses the compact Close', () => props(pane).focus !== 'list' && actionLabels().includes('Close [Enter]'))
  assert.deepEqual(actionLabels().filter((label) => label.endsWith('[Enter]')), ['Close [Enter]'])
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined)

  pane.key('\u001b[C')
  await waitUntil('ArrowRight moves to Actions', () => actionLabels().includes('Actions [F3] [Enter]'))
  assert.deepEqual(actionLabels().filter((label) => label.endsWith('[Enter]')), ['Actions [F3] [Enter]'])
  pane.key('\u001b[C')
  await waitUntil('the two-action ring wraps to Close', () => actionLabels().includes('Close [Enter]'))
  assert.deepEqual(actionLabels().filter((label) => label.endsWith('[Enter]')), ['Close [Enter]'])
})

test('empty Browser footer focus falls back to enabled Close', async (t) => {
  const m = await mounted(t, reader({ list: async () => [] }), false, 'ready', {}, { sessionBrowser: true }, undefined, {
    onAddDirectory: () => {},
    sessionBrowserView: new SessionBrowserViewOwner(),
  })
  const { pane } = m
  const actionLabels = (): string[] => (props(pane).actions as Array<Record<string, unknown>>)
    .map((action) => String(action.label))

  pane.key('\t')
  await waitUntil('the first Tab focuses enabled Close action', () => actionLabels().includes('Close [Enter]'))
  assert.deepEqual(actionLabels().filter((label) => label.endsWith('[Enter]')), ['Close [Enter]'])
  assert.equal(pickerActionByBase(pane, 'details', BROWSER), undefined,
    'an empty Browser has no Details Footer button')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'an empty Browser has no Resume placeholder')

  pane.key('\u001b[C')
  await waitUntil('ArrowRight moves to Actions', () => actionLabels().includes('Actions [F3] [Enter]'))
  pane.key('\u001b[C')
  await waitUntil('the two-action ring returns to Close', () => actionLabels().includes('Close [Enter]'))
  assert.deepEqual(actionLabels().filter((label) => label.endsWith('[Enter]')), ['Close [Enter]'])
  // With no typed target the Actions page still carries the shared secondary
  // entries, and its ONE primary is Select.
  await openActions(pane)
  assert.equal(props(pane).title, 'Actions')
  assert.equal(props(pane).subtitle, 'No Session target')
  assert.deepEqual(items(pane).map((item) => item.id), ['action:view', 'action:add-directory'])
  assert.deepEqual(footerBases(pane), ['back', 'select'])
})

for (const listState of ['empty', 'loading', 'unavailable', 'error'] as const) {
  test(`no Resume placeholder is painted while the persisted list is ${listState}`, async (t) => {
    let resolveList!: (rows: SessionSummary[] | undefined) => void
    const loadingList = new Promise<SessionSummary[] | undefined>((resolve) => { resolveList = resolve })
    const m = await mounted(t, reader({
      list: async () => {
        if (listState === 'loading') return loadingList
        if (listState === 'unavailable') return undefined
        if (listState === 'error') throw new Error('controlled listing failure')
        return []
      },
    }), false, listState === 'loading' ? 'loading' : listState === 'empty' ? 'ready' : 'error',
    {}, { sessionBrowser: true }, undefined, {
      onAddDirectory: () => {},
      sessionBrowserView: new SessionBrowserViewOwner(),
    })
    try {
      const expectedEmpty = {
        empty: 'No persisted sessions are available.',
        loading: 'Loading persisted sessions…',
        unavailable: 'No session listing capability is available.',
        error: 'The session list could not be loaded.',
      } as const
      assert.equal(props(m.pane).empty, expectedEmpty[listState])
      assert.equal(pickerActionByBase(m.pane, 'resume', BROWSER), undefined,
        'no list result paints a Resume placeholder')
      assert.deepEqual(footerBases(m.pane), ['close', 'actions'],
        'the safe Close + Actions core stays available in every list state')
      assert.equal(m.resumeIntents.length, 0)
      assert.equal(m.fatals.length, 0)
    } finally {
      if (listState === 'loading') resolveList([])
    }
  })
}

test('query over failed listing remains an error instead of content-search loading', async (t) => {
  let searchCalls = 0
  const m = await mounted(t, reader({
    list: async () => { throw new Error('list failed') },
    searchStream: async function* () { searchCalls++; yield* searchPages(undefined) },
  }), false, 'error')
  const { pane } = m

  pane.key('needle')
  await waitUntil('failed-list query is captured', () => props(pane).query === 'needle')
  assert.equal(props(pane).state, 'error')
  assert.match(String(props(pane).message), /Session listing failed: list failed/u)
  assert.doesNotMatch(String(props(pane).message), /Searching session content/u)
  assert.equal(props(pane).empty, 'The session list could not be loaded.')
  assert.equal(searchCalls, 0)
})

test('browse row activity age uses updatedAt rather than createdAt', async (t) => {
  const createdAt = Date.now() - 40 * 24 * 60 * 60 * 1000
  const updatedAt = Date.now() - 60 * 1000
  assert.notEqual(formatSessionAge(createdAt), formatSessionAge(updatedAt), 'the fixture separates creation and activity ages')
  const m = await mounted(t, reader({
    list: async () => [row('session-recent', { createdAt, updatedAt })],
    projectionBatch: async () => new Map(),
  }), false)
  const detail = String(items(m.pane)[0]?.detail)
  assert.ok(detail.includes(`Updated ${formatSessionAge(updatedAt)}`), detail)
})

test('55-row projection batches keep the native Picker identity and selected row', async (t) => {
  const rows = Array.from({ length: 55 }, (_, index) => {
    const id = `session-row-${String(index).padStart(2, '0')}`
    const parentSession = index === 0 ? undefined : `session-row-${String(index - 1).padStart(2, '0')}`
    return row(id, {
      cwd: index % 2 === 0 ? '/workspace/project' : '/workspace/other',
      parentSession,
    })
  })
  const firstBatch = deferred<Map<string, SessionProjectionSummary>>()
  const batchSizes: number[] = []
  const m = await mounted(t, reader({
    list: async () => rows,
    projectionBatch: async (batch) => {
      batchSizes.push(batch.length)
      return batch[0]?.id === 'session-row-00'
        ? firstBatch.promise
        : new Map(batch.map((entry) => [entry.id, { preset: 'reviewer' }]))
    },
  }), false)
  const { pane } = m
  assert.equal(items(pane).length, 55, 'the missing Workspace baseline keeps the complete roster in flat fallback')
  pane.key('\u001b[F')
  await waitUntil('End selects the final main row', () => props(pane).selected === 'session:session-row-54')
  pane.key('\u001b[H')
  await waitUntil('Home selects the first main row', () => props(pane).selected === 'session:session-row-00')
  pane.key('\u001b[6~')
  await waitUntil('PageDown advances the native selection by five', () => props(pane).selected === 'session:session-row-05')
  pane.key('\u001b[5~')
  await waitUntil('PageUp returns to the top selection', () => props(pane).selected === 'session:session-row-00')
  const pickerId = picker(pane)!.id
  const selected = props(pane).selected
  firstBatch.resolve(new Map([['session-row-00', { title: 'Projected αβ🙂 title', preset: 'reviewer' }]]))
  await waitUntil('first projection enriches the current Picker', () => items(pane)[0]?.label === 'Projected αβ🙂 title')
  assert.equal(picker(pane)!.id, pickerId)
  assert.equal(props(pane).selected, selected)
  assert.equal(items(pane).length, 55)
  await waitUntil('remaining 35 main rows receive projection enrichment', () => String(items(pane).at(-1)?.detail).includes('Preset reviewer'))
  assert.deepEqual(batchSizes, [20, 35], 'the first projection page yields before the remaining main rows')
})

test('unavailable Host search with no metadata match is not presented as an ordinary empty search', async (t) => {
  const m = await mounted(t, reader({
    list: async () => [row('session-other')],
    projectionBatch: async (batch) => new Map(batch.map((entry) => [entry.id, { title: 'An unrelated title' }])),
    searchStream: async function* () { yield* searchPages(undefined) },
  }), false)
  const { pane } = m
  pane.key('needle')
  await waitUntil('content capability unavailable', () => props(pane).state === 'error'
    && props(pane).empty === 'No metadata matches; content search is unavailable.')
  assert.deepEqual(items(pane), [])
  assert.match(String(props(pane).message), /content search is unavailable/iu)
})

test('projection failure does not mask unavailable Host search status', async (t) => {
  const m = await mounted(t, reader({
    list: async () => [row('needle-session')],
    projectionBatch: async () => { throw new Error('Projection unavailable') },
    searchStream: async function* () { yield* searchPages(undefined) },
  }), false)
  const { pane } = m
  await waitUntil('projection failure is visible before search', () =>
    String(props(pane).message).includes('Some session details are unavailable'))
  pane.key('needle')
  await waitUntil('metadata match and both partial-state messages are visible', () => {
    const message = String(props(pane).message)
    return props(pane).state === 'error'
      && message.includes('Content search is unavailable')
      && message.includes('Some session details are unavailable')
  })
  assert.deepEqual(items(pane).map((item) => item.id), ['session:needle-session'])
})

test('projection failure does not mask thrown Host search status', async (t) => {
  const m = await mounted(t, reader({
    list: async () => [row('needle-session')],
    projectionBatch: async () => { throw new Error('Projection unavailable') },
    searchStream: async function* () { throw new Error('Host index failed') },
  }), false)
  const { pane } = m
  await waitUntil('projection failure is visible before search', () =>
    String(props(pane).message).includes('Some session details are unavailable'))
  pane.key('needle')
  await waitUntil('metadata match and both failure messages are visible', () => {
    const message = String(props(pane).message)
    return props(pane).state === 'error'
      && message.includes('Content search failed: Host index failed')
      && message.includes('Some session details are unavailable')
  })
  assert.deepEqual(items(pane).map((item) => item.id), ['session:needle-session'])
})

test('projection failure remains secondary to loading and hasMore search status', async (t) => {
  const page = deferred<SessionContentSearchPage | undefined>()
  let searchCalls = 0
  const m = await mounted(t, reader({
    list: async () => [row('needle-session')],
    projectionBatch: async () => { throw new Error('Projection unavailable') },
    searchStream: async function* () { searchCalls += 1; yield* searchPages(await page.promise) },
  }), false)
  const { pane } = m
  await waitUntil('projection failure is visible before search', () =>
    String(props(pane).message).includes('Some session details are unavailable'))
  pane.key('needle')
  await waitUntil('loading remains visible while Host search is pending', () => {
    const message = String(props(pane).message)
    return searchCalls === 1 && props(pane).state === 'loading'
      && message.includes('Searching session content…')
      && message.includes('Some session details are unavailable')
  })
  page.resolve({ items: [{ sessionId: 'needle-session', snippet: 'needle hit' }], hasMore: true, complete: true })
  await waitUntil('hasMore remains explicit after Host search completes', () => {
    const message = String(props(pane).message)
    return props(pane).state === 'ready'
      && message.includes('More matches are available; refine the query.')
      && message.includes('Some session details are unavailable')
  })
  assert.deepEqual(items(pane).map((item) => item.id), ['session:needle-session'])
})

test('native compact preview clamps a long Host excerpt to three lines while Details keeps it complete', async (t) => {
  const longSnippet = Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ')
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-content', { cwd: '/workspace/other' })],
    projectionBatch: async (rows) => new Map(rows.map(entry => [entry.id, { title: entry.id === 'session-content' ? 'Content title' : 'Current title' }])),
    searchStream: async function* () { yield* searchPages({ items: [{ sessionId: 'session-content', snippet: longSnippet }], hasMore: false, complete: true }) },
  }), false, 'ready')
  const { pane } = m
  pane.key('needle')
  await waitUntil('the native cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  sendSelect(pane, 'session:session-content', picker(pane)!.id)
  await waitUntil('the content result is selected', () => props(pane).selected === 'session:session-content')
  const excerpt = layerNodes(pane, BROWSER).find(node =>
    node.k === 'text' && node.p.lines === 3 && String(node.p.text ?? '').startsWith('word0'))
  assert.ok(excerpt !== undefined, 'the compact preview sends the Host excerpt through the native three-line clamp')
  assert.ok(String(excerpt.p.text).includes('word59'), 'the clamp keeps the complete accepted value; the client owns the visual cut')
  // The existing complete-Details excerpt proof covers the full page; this
  // focused case owns only the compact bound.
})

test('no Workspace baseline renders a flat fallback; official baseline has a dedicated folder-item proof above', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  assert.equal(order(pane).length, items(pane).length)
  assert.ok(order(pane).every(entry => typeof entry === 'string'))
  assert.ok(items(pane).every(entry => !String(entry.id).startsWith('workspace:')))
})

test('an explicit Flat keeps its identity without a baseline while a saved Tree fallback is never claimed', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setGroupMode('flat')
  const m = await mounted(t, reader({ list: async () => [row('session-a')] }), false, 'ready', {},
    { sessionBrowser: true }, undefined, {
      onAddDirectory: () => {},
      sessionBrowserView: view,
    }, null)
  const { pane } = m
  await waitUntil('the listed Session is present in the unproven fallback',
    () => props(pane).layout === 'tree' && items(pane).some(item => item.id === 'session:session-a'))
  assert.match(String(props(pane).subtitle), /Flat/u,
    'an explicit Flat stays named through the honest unproven-baseline fallback')
  view.setGroupMode('tree')
  await waitUntil('the saved Tree preference is accepted', () => view.groupMode() === 'tree')
  await waitUntil('the unproven baseline never claims Tree', () =>
    props(pane).layout === 'tree' && !String(props(pane).subtitle).includes('Tree'))
  assert.ok(items(pane).every(item => item.depth === 0), 'the fallback rows keep their flat fallback shape')
  assert.equal(m.fatals.length, 0)
})

test('Search keyboard navigation follows the painted cards, not the Browse projection', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setGroupMode('flat')
  view.setSortMode('updated')
  const rows = [
    row('session-current', { updatedAt: 300 }),
    row('session-other', { updatedAt: 200 }),
    row('session-content', { updatedAt: 100 }),
  ]
  const m = await mounted(t, reader({
    list: async () => rows,
    projectionBatch: async (batch) => new Map(batch.map(entry => [entry.id, { title: `${entry.id} title` }])),
    searchStream: async function* () { yield* searchPages({
      items: [
        { sessionId: 'session-content', snippet: 'content hit' },
        { sessionId: 'session-other', snippet: 'other hit' },
      ],
      hasMore: false, complete: true,
    }) },
  }), false, 'ready', {}, { sessionBrowser: true }, undefined, {
    sessionBrowserView: view,
  }, null)
  const { pane } = m
  await waitUntil('the unproven Browse corpus is listed',
    () => props(pane).layout === 'tree' && items(pane).some(item => item.id === 'session:session-current'))
  pane.key('zzz')
  await waitUntil('the Search cards are painted',
    () => props(pane).layout === 'cards' && items(pane).length === 2)
  const cards = items(pane).map(item => String(item.id))
  assert.deepEqual(cards, ['session:session-content', 'session:session-other'],
    'the cards keep the Host/metadata result order')
  await waitUntil('the first Search card is selected', () => props(pane).selected === cards[0])
  pane.key('\x1b[B')
  await waitUntil('Down uses the Search card order', () => props(pane).selected === 'session:session-other')
  pane.key('\x1b[H')
  await waitUntil('Home reaches the first Search card', () => props(pane).selected === 'session:session-content')
  pane.key('\x1b[F')
  await waitUntil('End reaches the last Search card', () => props(pane).selected === 'session:session-other')
  assert.equal(m.fatals.length, 0)
})

test('unproven TSP fallback keeps the shared Updated order and explicit Flat depth', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setGroupMode('flat')
  view.setSortMode('updated')
  const rows = [
    row('session-old', { updatedAt: 10 }),
    row('session-new', { updatedAt: 30 }),
    row('session-mid', { updatedAt: 20 }),
  ]
  const m = await mounted(t, reader({
    list: async () => rows,
    projectionBatch: async (batch) => new Map(batch.map(entry => [entry.id, { title: `${entry.id} title` }])),
  }), false, 'ready', {}, { sessionBrowser: true }, undefined, {
    sessionBrowserView: view,
  }, null)
  const { pane } = m
  await waitUntil('the unproven explicit Flat corpus is listed',
    () => items(pane).length === 3 && items(pane).every(item => item.depth === 0))
  assert.deepEqual(items(pane).map(item => item.id), [
    'session:session-new', 'session:session-mid', 'session:session-old',
  ], 'Updated is the one order even without a Workspace baseline')
  assert.match(String(props(pane).subtitle), /Flat/u)

  view.setGroupMode('tree')
  await waitUntil('the saved Tree preference is accepted', () => view.groupMode() === 'tree')
  await waitUntil('the unproven Tree fallback keeps the same shared order', () =>
    !String(props(pane).subtitle).includes('Tree')
    && items(pane).map(item => item.id).join(',') === 'session:session-new,session:session-mid,session:session-old')
  assert.ok(items(pane).every(item => item.depth === 0),
    'the non-Flat TSP fallback keeps its historical root-level fallback shape')
  assert.equal(m.fatals.length, 0)
})

test('clearing Search after a Group change never revives a withdrawn Folder selection', async (t) => {
  const view = new SessionBrowserViewOwner()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the official Folder is painted', () => items(pane).some(item => item.id === `workspace:${ARCHIVE_WORKSPACE}`))
  sendSelect(pane, `workspace:${ARCHIVE_WORKSPACE}`, picker(pane)!.id)
  await waitUntil('the Folder is selected before Search', () => props(pane).selected === `workspace:${ARCHIVE_WORKSPACE}`)
  pane.key('session-other')
  await waitUntil('Search cards are active', () => props(pane).layout === 'cards')
  view.setGroupMode('flat')
  await waitUntil('Flat is accepted while Search is active', () => view.groupMode() === 'flat')
  pane.key('\x1b')
  await waitUntil('Search clears back to Browse', () => props(pane).title === 'Sessions' && props(pane).layout === 'tree')
  assert.ok(!items(pane).some(item => String(item.id).startsWith('workspace:')),
    'Flat paints no Folder after clearing Search')
  assert.ok(!String(props(pane).selected ?? '').startsWith('workspace:'),
    'the restored previousBrowse Folder is reconciled against the current Flat items')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'no withdrawn Folder New action survives Search restoration')
  assert.equal(m.fatals.length, 0)
})

test('Details preserves search state, scrolls its own body, and emits read-only Resume intents', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  pane.key('needle')
  await waitUntil('global cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  sendSelect(pane, 'session:session-content', picker(pane)!.id)
  await waitUntil('content hit selected', () => props(pane).selected === 'session:session-content')
  pane.key('\x1bOQ')
  await waitUntil('Details overlay replaces the picker', () => details(pane) !== undefined)
  assert.equal(picker(pane), undefined)
  assert.equal(layerNodes(pane, BROWSER).filter((node) => node.k === 'overlay').length, 1)
  assert.ok(detailBody(pane))
  const firstDetails = sheetText(pane, BROWSER)
  // The identity/short-fact groups reach the pane as grids; only the overlay
  // head, Back row, group heads and the Host excerpt are genuinely text. The
  // FACTS are read from the grids' own props below. No count/id roster is
  // frozen here: the surviving contract is the complete field set and order.
  assert.match(firstDetails, /Identity/u)
  assert.match(firstDetails, /Host search excerpt · (Content|Both)/u, 'the excerpt source names the group in its head')
  assert.match(firstDetails, /Matching content/u, 'and the excerpt label stays a text row')
  const grids = detailGroups(pane)
  assert.deepEqual(grids.get('identity'), [
    ['Session ID', 'session-content'],
    ['Title', 'Unrelated title'],
    ['State', 'Persisted session'],
  ], 'Identity carries the row\'s own complete identity in order')
  assert.deepEqual(grids.get('session'), [
    ['Model', '—'],
    ['Effort', '—'],
    ['Preset', 'reviewer (roster)'],
    ['Context', '—'],
  ], 'a missing Inspector cut leaves roster-only facts explicitly unknown')
  assert.deepEqual(grids.get('activity'), [
    ['Turns', '—'],
    ['Steps', '—'],
    ['Running', 'Unknown'],
    ['Pending', 'Unknown'],
    ['Source', 'unknown'],
  ], 'Activity is the complete, unproven-by-default activity truth')
  assert.deepEqual(grids.get('workspace'), [
    ['Workspace', 'Unknown'],
    ['Created in', '/workspace/other'],
    ['Effective cwd', 'Unknown'],
    ['Created', new Date(10).toISOString()],
    ['Updated', new Date(100).toISOString()],
  ], 'Workspace/dates keep the header cwd, the ISO stamps and no membership guess')
  assert.deepEqual(grids.get('lineage'), [['Parent session', 'session-other']],
    'Lineage is the projection\'s own parent')
  for (const group of grids.values()) {
    for (const [, value] of group) {
      assert.doesNotMatch(value, /\u001b/u, `no grid value carries a control sequence: ${value}`)
    }
  }
  // The excerpt is matched CONTENT, so it is one complete wrapped text node and not
  // a grid pair — even on a pane that negotiated `kv`.
  assert.equal(
    kvNodes(pane).some((node) => String(node.p.key ?? '').endsWith('excerpt')),
    false,
    'the excerpt group holds no grid',
  )
  assert.ok(detailTextRuns(pane).some((text) => text === 'Host content excerpt'),
    'and the excerpt body is the complete text the Host returned')
  assert.doesNotMatch(firstDetails, /\u001b/u)
  const firstBackId = layerNodes(pane, BROWSER).find((node) => node.k === 'row' && node.id.includes('session-browser-back-'))!.id
  const bodyId = detailBody(pane)!.id
  const before = scrollOps(pane).length
  pane.key('\u001b[B')
  await waitUntil('Reader line scroll is sent to the current body', () => scrollOps(pane).length === before + 1)
  assert.deepEqual(scrollOps(pane).at(-1), { id: bodyId, to: 'line-down' })
  pane.key('\u001b[6~')
  await waitUntil('Reader page scroll is sent to the same body', () => scrollOps(pane).length === before + 2)
  assert.deepEqual(scrollOps(pane).at(-1), { id: bodyId, to: 'page-down' })

  pane.key('\u001b')
  await waitUntil('Esc returns to the same browse page', () => details(pane) === undefined && picker(pane) !== undefined)
  assert.equal(props(pane).query, 'needle')
  assert.equal(props(pane).selected, 'session:session-content')
  pane.key('\x1bOQ')
  await waitUntil('second Details reading opens', () => details(pane) !== undefined)
  const secondBodyId = detailBody(pane)!.id
  assert.notEqual(secondBodyId, bodyId, 'each reading gets its own scroll-body identity')
  const beforeSecondScroll = scrollOps(pane).length
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: firstBackId, act: 'click' })
  pane.key('\u001b[A')
  await waitUntil('second Reader scroll uses its own body', () => scrollOps(pane).length === beforeSecondScroll + 1)
  assert.deepEqual(scrollOps(pane).at(-1), { id: secondBodyId, to: 'line-up' })
  assert.ok(details(pane), 'the retired Reader Back event cannot close the newer reading')
  pane.key('\u001b')
  await waitUntil('second Reader returns to the same browse state', () => details(pane) === undefined && picker(pane) !== undefined)
  assert.equal(props(pane).query, 'needle')
  assert.equal(props(pane).selected, 'session:session-content')
  pane.key('\u001b')
  await waitUntil('clearing search restores the Browse selection', () => props(pane).layout === 'tree' && props(pane).selected === 'session:session-current')
  assert.equal(props(pane).selected, 'session:session-current', 'clearing search restores the pre-search selection')
  sendSelect(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('Current is independently selected', () => props(pane).selected === 'session:session-current')
  // A row SELECT never activates: the current row is deliberately not returned
  // from this selection path (the dedicated Current Enter case owns the Return).
  sendSelect(pane, 'session:session-content', picker(pane)!.id)
  await waitUntil('a later selection still processes', () => props(pane).selected === 'session:session-content')
  assert.equal(m.resumeIntents.length, 0, 'selecting the current Session never resumes it')
  sendActivate(pane, 'session:session-content', picker(pane)!.id)
  await waitUntil('activation emits only a Resume intent', () => m.resumeIntents.length === 1)
  assert.deepEqual(m.resumeIntents[0], {
    sessionId: 'session-content',
    currentSessionId: 'session-current',
    source: 'activate',
  })
  m.resumeSettlements[0]!({ kind: 'switched', sessionId: 'session-content' })
  await waitUntil('activation settlement restores the Resume primary', () =>
    pickerActionByBase(pane, 'resume', BROWSER)?.primary === true)
  pane.key('\r')
  await waitUntil('Enter emits only a Resume intent', () => m.resumeIntents.length === 2)
  assert.deepEqual(m.resumeIntents[1], {
    sessionId: 'session-content',
    currentSessionId: 'session-current',
    source: 'enter',
  })
  assert.equal(m.fatals.length, 0)
})

test('host migration-required state is read-only in row detail, content hits, and Details', async (t) => {
  const m = await mounted(t, reader({
    list: async () => [
      row('session-current', { live: true, formatStatus: 'current' }),
      row('session-other', { formatStatus: 'migration-required' }),
      row('session-absent', { cwd: '/workspace/other' }),
    ],
    projectionBatch: async (rows) => new Map(rows.map((entry) => [entry.id, { title: `${entry.id} title` }])),
    searchStream: async function* () { yield* searchPages({
      items: [{ sessionId: 'session-other', snippet: 'Host content excerpt' }],
      hasMore: false, complete: true,
    }) },
  }), false)
  const { pane } = m
  await waitUntil('the three rows are listed', () => items(pane).length === 3)
  const detailOf = (id: string): string => String(items(pane).find((entry) => entry.id === `session:${id}`)?.detail)
  const migrating = detailOf('session-other')
  assert.ok(migrating.includes('Migration required'), migrating)
  assert.ok(migrating.indexOf('Updated') < migrating.indexOf('Migration required'),
    `the read-only state item follows Updated: ${migrating}`)
  assert.doesNotMatch(detailOf('session-current'), /Migration required/u, 'formatStatus=current adds nothing')
  assert.doesNotMatch(detailOf('session-absent'), /Migration required/u, 'an absent fact is never invented')

  // A Host content hit rebuilds the detail string: the state label must survive.
  pane.key('session-other')
  await waitUntil('the content-hit card is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  const card = items(pane).find((entry) => entry.id === 'session:session-other')
  assert.ok(card, 'the migration-required row is a search card')
  assert.match(String(card?.detail), /Migration required/u)
  assert.match(String(card?.detail), /Host content excerpt/u)

  const framesBeforeSelect = pane.frameCount()
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the migration-required row is selected', () => props(pane).selected === 'session:session-other')
  // The single card may already be selected, so wait for the frame that carries
  // the fresh revision-scoped action before sending it.
  await waitUntil('the selection frame is rendered', () => pane.frameCount() > framesBeforeSelect)
  pane.key('\x1bOQ')
  await waitUntil('Details opens for the migration-required row', () => details(pane) !== undefined, 3_000)
  // The Host-authoritative state word reaches the grid value INTACT: the KV layout
  // aligns the pair, it never recomputes, reorders or drops the fact `rowStateText`
  // produced from the authoritative `formatStatus`.
  const grids = detailGroups(pane)
  assert.deepEqual(grids.get('identity')?.find(([label]) => label === 'State'),
    ['State', 'Persisted session · Migration required'],
    `the migration state survives into the grid value: ${JSON.stringify([...grids])}`)
  assert.equal(m.fatals.length, 0)
})

test('Details reports Unknown rather than inferring an absent createdAt', async (t) => {
  const m = await mounted(t, reader({
    list: async () => [row('session-current', { createdAt: undefined, updatedAt: 3_000, live: true })],
    projectionBatch: async () => new Map(),
  }), false)
  const { pane } = m
  await waitUntil('current row without createdAt is listed', () => items(pane).some((item) => item.id === 'session:session-current'))
  pane.key('\x1bOQ')
  await waitUntil('Details opens for row without createdAt', () => details(pane) !== undefined)
  const grids = detailGroups(pane)
  assert.deepEqual(grids.get('workspace')?.filter(([label]) => label === 'Created' || label === 'Updated'), [
    ['Created', 'Unknown'],
    ['Updated', new Date(3_000).toISOString()],
  ], `the absent stamp stays Unknown while the real one keeps its full ISO value: ${JSON.stringify([...grids])}`)
})

test('modal seat suspends Browser events and restores the same query/selection afterward', async (t) => {
  const m = await mounted(t)
  const { pane, renderer } = m
  pane.key('needle')
  await waitUntil('global cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  sendSelect(pane, 'session:session-content', picker(pane)!.id)
  await waitUntil('content hit selected', () => props(pane).selected === 'session:session-content')
  const pickerId = picker(pane)!.id
  const approval = renderer.interaction.showApprovalPrompt({ toolName: 'bash', reason: 'read-only modal priority' }, true)
  await waitUntil('modal overlay takes the layer', () => layerNodes(pane, 'modal-').some((node) => node.k === 'overlay'))
  sendSelect(pane, 'session:session-current', pickerId)
  pane.key('y')
  assert.equal(await approval, 'allowed-once')
  await waitUntil('Browser layer returns', () => picker(pane) !== undefined)
  assert.equal(props(pane).query, 'needle')
  assert.equal(props(pane).layout, 'cards')
  assert.equal(props(pane).selected, 'session:session-content', 'the hidden Browser did not receive the modal event')

  const question = renderer.interaction.askQuestions([
    { id: 'browser-question', question: 'Continue reading?', options: [{ label: 'Keep reading' }] },
  ], undefined, undefined, false)
  await waitUntil('Question form takes the layer', () => layerNodes(pane, 'modal-').some((node) => node.k === 'overlay'))
  sendSelect(pane, 'session:session-current', pickerId)
  pane.key('\u001b')
  await assert.rejects(question, /question flow cancelled/u)
  await waitUntil('Browser returns after Question cancellation', () => picker(pane) !== undefined)
  assert.equal(props(pane).query, 'needle')
  assert.equal(props(pane).selected, 'session:session-content', 'Question events do not change the suspended Browser')
})

test('Model, Browser, and Preset retire one another through the shared TSP layer', async (t) => {
  const m = await mounted(t)
  const { pane, renderer, owner } = m
  const retiredBrowserPickerId = picker(pane)!.id
  const model = renderer.modelPresentation!.open({
    entry: 'models',
    apply: async () => 'rejected' as const,
    retry() {},
    isCurrent: () => true,
    runOwned: () => assert.fail('the exclusivity test must not submit a model operation'),
  })
  await waitUntil('Model takes the shared layer', () => pickerNode(pane, 'model-') !== undefined)
  assert.equal(picker(pane), undefined, 'opening Model retires Browser')
  owner.open()
  await waitUntil('Browser reclaims the shared layer', () => picker(pane) !== undefined && props(pane).state === 'ready')
  assert.equal(model.isDisposed(), true, 'opening Browser retires the previous Model panel')
  pane.event({
    ev: 'activate',
    sf: pane.frames().at(-1)!.sf,
    id: retiredBrowserPickerId,
    item: 'session:session-other',
  })
  pane.key('needle')
  await waitUntil('the replacement Browser processes input after the retired event', () => props(pane).query === 'needle')
  assert.equal(m.resumeIntents.length, 0, 'an activation addressed to the retired Browser panel is rejected')

  const preset = renderer.presetPresentation!.open({
    apply: async () => ({ kind: 'rejected', message: 'unused' }),
    setDefault: async () => ({ kind: 'saved', preset: 'unused', sync: { kind: 'not-applicable' } }),
    retry() {},
    isCurrent: () => true,
    runOwned: () => assert.fail('the exclusivity test must not submit a preset operation'),
  })
  await waitUntil('Preset takes the shared layer', () => pickerNode(pane, 'preset-') !== undefined)
  assert.equal(picker(pane), undefined, 'the retired Browser is removed from the layer')
  const nextRead = owner.open()
  await waitUntil('a new Browser read reclaims the shared layer', () => picker(pane) !== undefined && props(pane).state === 'ready')
  assert.equal(preset.isDisposed(), true, 'opening Browser retires the previous Preset panel')
  assert.equal(pickerNode(pane, 'preset-'), undefined)
  nextRead.close()
})

test('capability negotiation fails closed without required Browser kinds or scroll', async () => {
  const cases = [
    {
      name: 'missing text',
      kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'picker', 'row', 'overlay'],
      features: ['flow', 'styles', 'scroll'],
    },
    {
      name: 'missing scroll',
      kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'picker', 'row', 'overlay', 'text'],
      features: ['flow', 'styles'],
    },
  ] as const
  for (const entry of cases) {
    const pane = installTspPane({ kinds: entry.kinds, features: entry.features })
    let renderer: ReturnType<typeof mountTspRenderer> | undefined
    try {
      const session = await connect({ timeout: 500, exitHooks: false })
      assert.ok(session)
      renderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit() {}, onFatal: (error) => assert.fail(String(error)) })
      assert.equal(renderer.sessionBrowserPresentation, undefined, entry.name)
      assert.equal(pane.frames().flatMap((frame) => frame.ops).filter((op) => op[0] === 'scroll').length, 0)
    } finally {
      await renderer?.dispose()
      pane.restore()
    }
  }
})

test('native Session: a pane WITHOUT the kv kind still opens the complete text Details', async (t) => {
  // The degradation is a HANDSHAKE fact: this pane advertises exactly the base the
  // Browser entry already required (`picker`/`row`/`overlay`/`text`) plus the `scroll`
  // feature it requires, and NO `kv`. Details must still open with the ORIGINAL text
  // facts in the same order, Back must still return to the same query/selection, and
  // the missing display kind must not turn a read-only page into a write.
  let renameDispatches = 0
  let renameAdmissions = 0
  const m = await mounted(t, reader({
    list: async () => [row('session-current', { live: true, preset: 'reviewer', parentSession: undefined })],
    projectionBatch: async (rows) => new Map(rows.map((entry) => [entry.id, { title: 'Current title', preset: 'reviewer' }])),
    searchStream: async function* () { yield* searchPages(undefined) },
  }), false, 'ready', {}, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'picker', 'row', 'overlay', 'text'],
    features: ['flow', 'styles', 'scroll'],
  }, undefined, {
    // The application DOES offer Rename and Pin here, so the Rename omission
    // below is the handshake's doing, not a missing business capability.
    onRenameSession: async () => { renameDispatches += 1; return { kind: 'renamed', title: 'x', notice: 'Session renamed' } },
    onRenameAdmission: () => { renameAdmissions += 1; return { kind: 'editable', intent: { kind: 'selected-session-rename-intent' } } },
    onPinSession: async () => ({ kind: 'pinned', notice: 'Session pinned' }),
  })
  const { pane } = m
  assert.ok(m.renderer.sessionBrowserPresentation, 'the missing `kv` kind refuses no business entry')
  await waitUntil('the row is listed', () => items(pane).some((item) => item.id === 'session:session-current'))
  // Use the direct read-only chord: the compact footer carries Close/Actions/primary.
  pane.key('\x1bOQ')
  await waitUntil('Details opens', () => details(pane) !== undefined)
  assert.equal(kvNodes(pane).length, 0, 'not one `kv` node reached a pane that cannot draw one')
  assert.equal(detailGroups(pane).size, 0, 'and no grid is read as the fact source')
  const runs = detailTextRuns(pane)
  // Every original fact, in the original order, complete — the pre-`kv` shape.
  for (const fact of [
    'Identity', 'Session ID', 'session-current', 'Title', 'Current title',
    'State', 'Current session',
    'Whole session', 'Preset', 'reviewer (roster)',
    'Activity', 'Running', 'Unknown', 'Pending', 'Source', 'unknown',
    'Token usage', 'Performance',
    'Workspace & dates', 'Created in', '/workspace/project', 'Created', new Date(10).toISOString(),
    'Updated', new Date(100).toISOString(),
    'Goal & todo', 'Lineage', 'Parent session', 'No parent session',
  ]) {
    assert.ok(runs.includes(fact), `the degraded Details still carries ${JSON.stringify(fact)}: ${JSON.stringify(runs)}`)
  }
  assert.ok(runs.indexOf('Session ID') < runs.indexOf('Created'), 'the groups stay in their reading order')
  const before = scrollOps(pane).length
  pane.key('\u001b[B')
  await waitUntil('the degraded Reader still scrolls its own body', () => scrollOps(pane).length === before + 1)
  assert.deepEqual(scrollOps(pane).at(-1), { id: detailBody(pane)!.id, to: 'line-down' })
  pane.key('\u001b')
  await waitUntil('Esc returns from the degraded Details', () => details(pane) === undefined && picker(pane) !== undefined)
  assert.equal(m.resumeIntents.length, 0, 'a degraded Reader is still read-only')

  // The native Rename editor is a `field` wrapping an `input`; this pane
  // negotiated neither. The application's Rename capability must be withheld
  // on the composition boundary: the Actions page offers no Rename verb, no
  // `field`/`input` node reaches the pane, and nothing is admitted/dispatched.
  await openActions(pane)
  assert.equal(items(pane).some(item => item.label === 'Rename session [R]'), false,
    `a pane without input+field offers no Rename verb: ${JSON.stringify(items(pane).map(item => item.label))}`)
  assert.ok(items(pane).length > 0 && items(pane).some(item => item.label !== 'Rename session [R]'),
    `the Actions page still lists its other items: ${JSON.stringify(items(pane).map(item => item.label))}`)
  assert.equal(items(pane).some(item => String(item.id).startsWith('action:rename')), false, 'no Rename action row exists either')
  assert.equal(layerNodes(pane, BROWSER).some(node => node.k === 'field' || node.k === 'input'), false,
    'no unsupported editor node reaches a pane that cannot draw it')
  assert.equal(renameAdmissions, 0, 'no Rename admission is consulted')
  assert.equal(renameDispatches, 0, 'no Rename write is dispatched')
  pane.key('\u001b')
  await waitUntil('Back returns to Browse', () => picker(pane) !== undefined && details(pane) === undefined)
})

test('a pane without input+field offers no Folder Rename verb either, while Move and Remove stay', async (t) => {
  // The registered-Folder Rename opens the SAME native `field`+`input`
  // editor as the Session Rename: the ONE composition-boundary capability
  // omission withholds both verbs, and never the editor-free Move/Remove.
  const folderRenames: string[] = []
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, {
    kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'picker', 'row', 'overlay', 'text', 'button'],
    features: ['flow', 'styles', 'scroll'],
  }, source.facts, {
    onRenameWorkspace: async (target, rawTitle) => { folderRenames.push(`${target.workspaceId}:${rawTitle}`); return { kind: 'renamed', workspaceId: target.workspaceId, title: rawTitle, notice: 'Workspace renamed' } },
    onMoveWorkspace: async () => ({ kind: 'moved', workspaceIds: ['ws-folder-a', 'ws-folder-b', 'ws-folder-c'], settled: true, followed: Promise.resolve('order-observed'), notice: 'Workspace moved' }),
    onRemoveWorkspace: async (target) => ({ kind: 'removed', workspaceId: target.workspaceId, notice: 'Workspace registration removed — files and sessions kept' }),
    ...folderProbes(['ws-folder-a', 'ws-folder-b', 'ws-folder-c']),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  const labels = items(pane).map((item) => String(item.label))
  assert.equal(labels.includes('Rename workspace [R]'), false,
    `a pane without input+field offers no Folder Rename verb: ${JSON.stringify(labels)}`)
  assert.ok(labels.includes('Move up [U]') && labels.includes('Move down [D]') && labels.includes('Remove workspace [X]'),
    `the editor-free Folder verbs stay: ${JSON.stringify(labels)}`)
  assert.equal(layerNodes(pane, BROWSER).some((node) => node.k === 'field' || node.k === 'input'), false,
    'no unsupported editor node reaches a pane that cannot draw it')
  assert.deepEqual(folderRenames, [], 'no Folder Rename write is dispatched')
  assert.equal(m.fatals.length, 0)
})

test('native Session: a KV re-render and a resize never remount the Reader body', async (t) => {
  // The Reader's scroll target is the body node the frame REALLY drew, addressed by
  // the id the SDK assigned it. The grid keys identify a GROUP within one reading, so
  // a repaint (a re-read, or a resize at 1280 -> 400 -> 900) must keep the SAME body
  // id and must not delete/re-add the scroll container out from under the scroll op.
  const m = await mounted(t)
  const { pane } = m
  await waitUntil('the rows are listed', () => items(pane).length > 0)
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the row is selected', () => props(pane).selected === 'session:session-other')
  // Use the direct read-only chord: the compact footer carries Close/Actions/primary.
  pane.key('\x1bOQ')
  await waitUntil('Details opens', () => details(pane) !== undefined)
  assert.ok(kvNodes(pane).length > 0, 'the short-fact groups paint native grids on a kv-capable pane')
  assert.ok(detailGroups(pane).size >= 1, 'the grids carry group facts')
  const bodyId = detailBody(pane)!.id
  const gridIds = kvNodes(pane).map((node) => node.id)
  const factsBefore = detailGroups(pane)
  for (const cols of [160, 50, 112]) {
    sendResize(pane, cols)
    await waitUntil(`the Details survive the resize to ${cols} columns`, () => details(pane) !== undefined)
    assert.equal(detailBody(pane)!.id, bodyId, `the body keeps its drawn id at ${cols} columns`)
    assert.deepEqual(detailGroups(pane), factsBefore, `every grid fact is unchanged at ${cols} columns`)
    assert.deepEqual(kvNodes(pane).map((node) => node.id), gridIds, `the grids keep their ids at ${cols} columns`)
  }
  const before = scrollOps(pane).length
  pane.key('\u001b[B')
  await waitUntil('the scroll still addresses the drawn body', () => scrollOps(pane).length === before + 1)
  assert.deepEqual(scrollOps(pane).at(-1), { id: bodyId, to: 'line-down' }, 'scroll names the id the client received')
  // A re-read of the SAME row is a NEW reading: it must take a new body identity, so an
  // op queued by the previous reading can never address this one.
  pane.key('\u001b')
  await waitUntil('Esc returns to the browse page', () => details(pane) === undefined && picker(pane) !== undefined)
  pane.key('\x1bOQ')
  await waitUntil('the second reading opens', () => details(pane) !== undefined)
  assert.notEqual(detailBody(pane)!.id, bodyId, 'a new reading gets its own scroll body')
  assert.deepEqual(detailGroups(pane), factsBefore, 'and it reads the same facts again')
  assert.equal(m.resumeIntents.length, 0, 'nothing on this page wrote or resumed')
})

// ── Session Workspace PR2: the real native Presenter selection report ───────

test('TSP PR3: the real presenter reports its typed Session row and keeps it through Details', async (t) => {
  const facts: SessionWorkspaceFactsPort = {
    readActivity: async () => [],
    observeActivity: () => inertActivityObservation(),
    followWorkspaces: (signal) => ({
      isCurrent: () => true,
      dispose() {},
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const,
          items: [{
            workspaceId: 'ws-current',
            path: '/workspace/project',
            title: 'Workspace',
            sessionIds: ['session-current', 'session-other'],
          }],
        }
        // Keep the observation OPEN: a normal stream end is a truthful
        // membership loss, not a baseline this case is testing.
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  await waitUntil('the baseline Folder row', () => items(pane).some(item => item.id === 'workspace:ws-current'))
  await waitUntil('the initial typed selection report', () => m.inspectorSelections.at(-1)?.sessionId === 'session-current')

  sendSelect(pane, 'workspace:ws-current', picker(pane)!.id)
  await waitUntil('the Folder selection report', () => m.inspectorSelections.at(-1) === undefined)
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the Session selection report', () => m.inspectorSelections.at(-1)?.sessionId === 'session-other')

  pane.key('\x1bOQ')
  await waitUntil('the Details Reader opens', () => details(pane) !== undefined)
  assert.deepEqual(m.inspectorSelections.at(-1), { sessionId: 'session-other', origin: 'browse' },
    'Details keeps the SAME admitted typed Session alive; it neither clears nor reopens it')
  pane.key('\x1b')
  await waitUntil('the Details Reader closes', () => details(pane) === undefined && picker(pane) !== undefined)
  await waitUntil('the restored native selection report', () => m.inspectorSelections.at(-1)?.sessionId === 'session-other')

  // A resize repaints the SAME typed selection; it never reports a different one.
  const reports = m.inspectorSelections.length
  sendResize(pane, 90)
  await waitUntil('the resized frame publishes', () => m.inspectorSelections.length > reports)
  assert.deepEqual(m.inspectorSelections.at(-1), { sessionId: 'session-other', origin: 'browse' })
  assert.equal(m.resumeIntents.length, 0, 'reporting a selection never resumes or opens a Session')
})

test('TSP PR2: inspector-only data never invalidates a painted native action', async (t) => {
  let reads = 0
  let invalidate: ((reason: 'changed' | 'source-replaced') => void) | undefined
  const pending: Array<(result: { readonly kind: 'ready'; readonly data: SessionInspectorData }) => void> = []
  const data: SessionInspectorData = {
    sessionId: 'session-current',
    asOfSeq: 1,
    stats: { turns: 1, steps: 1, llmMs: 10, toolMs: 0 },
  }
  const facts: SessionWorkspaceFactsPort = {
    readActivity: async () => [],
    observeActivity: () => inertActivityObservation(),
    followWorkspaces: (signal) => ({
      isCurrent: () => true,
      dispose() {},
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const,
          items: [{
            workspaceId: 'ws-current',
            path: '/workspace/project',
            title: 'Workspace',
            sessionIds: ['session-current', 'session-other'],
          }],
        }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
    openInspector: (_sessionId, onInvalidated) => {
      invalidate = onInvalidated
      return {
        read: async () => {
          reads += 1
          return new Promise(resolve => pending.push(resolve))
        },
        dispose() {},
      }
    },
  }
  const m = await mounted(t, reader({
    list: async () => [row('session-current'), row('session-other', { updatedAt: 90 })],
  }), false, 'ready', {}, { sessionBrowser: true }, facts)
  const { pane } = m
  await waitUntil('the baseline Folder row', () => items(pane).some(item => item.id === 'workspace:ws-current'))
  await waitUntil('the initial typed selection report', () =>
    m.inspectorSelections.at(-1)?.sessionId === 'session-current')
  const pickerId = picker(pane)!.id
  const actionsAction = pickerActionByBase(pane, 'actions', BROWSER)
  assert.ok(actionsAction !== undefined, 'the committed native Actions action exists')
  const token = String(actionsAction.id)
  assert.match(token, /#\d+$/u, 'the native action token embeds the committed revision')

  await waitUntil('the first read is pending', () => reads === 1 && pending.length === 1)
  pending.shift()!({ kind: 'ready', data })
  // Read the ACTUAL native preview wire value, not an intermediate variable.
  const previewFact = (label: string): unknown => {
    for (const kv of kvNodes(pane)) {
      const items = (kv.p.items ?? []) as Array<{ readonly k?: unknown; readonly v?: unknown }>
      const found = items.find(item => String(item.k) === label)
      if (found !== undefined) return found.v
    }
    return undefined
  }
  await waitUntil('the preview paints the settled wire fact', () => String(previewFact('Turns')) === '1')
  assert.equal(String(pickerActionByBase(pane, 'actions', BROWSER)?.id), token,
    'inspector-only data must not advance the native action revision')

  // A same-id invalidation performs ONE trailing read and repaints its newer
  // value on the same Picker/Details reading identity.
  assert.ok(invalidate)
  invalidate('changed')
  await waitUntil('the trailing read is pending', () => reads === 2 && pending.length === 1)
  pending.shift()!({ kind: 'ready', data: { ...data, asOfSeq: 2, stats: { ...data.stats!, turns: 2 } } })
  await waitUntil('the preview paints the newer same-id wire fact', () => String(previewFact('Turns')) === '2')
  assert.equal(String(pickerActionByBase(pane, 'actions', BROWSER)?.id), token,
    'the same-id refresh must not advance the native action revision')

  const selectedBefore = props(pane).selected
  const queryBefore = props(pane).query
  sendAction(pane, token, undefined, pickerId)
  await waitUntil('the painted native Actions action is admitted', () => props(pane).title === 'Session Actions')
  await chooseMenuItem(pane, 'Read-only Details [F2]')
  await waitUntil('Details opens from the painted Actions action', () => details(pane) !== undefined)
  const detailFacts = [...detailGroups(pane).values()].flat()
  assert.equal(detailFacts.find(([label]) => label === 'Turns')?.[1], '2',
    'Details reads the same source\'s newer cut')
  const body = detailBody(pane)
  assert.ok(body !== undefined, 'the Details body is really painted')
  const back = (): WireNode | undefined => layerNodes(pane, BROWSER)
    .find(node => node.k === 'row' && node.id.includes('session-browser-back-'))
  const backId = back()?.id
  assert.ok(backId !== undefined, 'the Details Back row is really painted')

  // A same-id invalidation while the reading is OPEN refreshes the SAME
  // reading in place: one trailing read, the newer cut on the same body/Back
  // identity, and no second page or remount.
  assert.ok(invalidate)
  invalidate('changed')
  await waitUntil('the open reading\'s trailing read is pending', () => reads === 3 && pending.length === 1)
  pending.shift()!({ kind: 'ready', data: { ...data, asOfSeq: 3, stats: { ...data.stats!, turns: 3 } } })
  await waitUntil('the open Details paints the newer cut', () => [...detailGroups(pane).values()]
    .flat().find(([label]) => label === 'Turns')?.[1] === '3')
  assert.equal(detailBody(pane)?.id, body.id, 'the open reading keeps the SAME body identity')
  assert.equal(back()?.id, backId, 'the open reading keeps the SAME Back identity')

  const scrollsBefore = scrollOps(pane).length
  pane.key('\u001b[B')
  await waitUntil('the key-driven scroll addresses the SAME body after the refresh', () =>
    scrollOps(pane).length === scrollsBefore + 1)
  assert.deepEqual(scrollOps(pane).at(-1), { id: body.id, to: 'line-down' },
    'the key-driven scroll still names the same painted body')
  pane.key('\u001b')
  await waitUntil('Back returns to the same Picker', () => details(pane) === undefined && picker(pane) !== undefined)
  assert.equal(props(pane).selected, selectedBefore, 'the selection survives the reading and its refresh')
  assert.equal(props(pane).query, queryBefore, 'the query survives the reading and its refresh')
  assert.equal(m.resumeIntents.length, 0, 'the read-only Inspector never resumes')
})

test('TSP PR2: a Search-result snapshot reports Search provenance', () => {
  const reports: Array<import('../../src/app/command/session-browser-presentation.ts').SessionInspectorSelection | undefined> = []
  const presenter = new TspSessionBrowser({
    surfaceId: 'session-browser-pr2-search',
    render() {},
    canInteract: () => true,
    notify() {},
    nativeScroll() {},
    scrollSupported: false,
    nativeKv: false,
  })
  const request: SessionBrowserPanelRequest = {
    subject: { currentSessionId: 'session-current', currentCwd: '/workspace/project', isCurrent: () => true },
    onQueryChange() {},
    onResumeIntent() {},
    onInspectorSelection: selection => { reports.push(selection) },
    onClose() {},
  }
  const handle = presenter.presentation.open(request)
  handle.setSnapshot({
    listState: 'ready',
    rows: [row('session-current'), row('session-other')],
    query: 'needle',
    resumePending: false,
    searchState: 'ready', searchComplete: true,
    searchResults: [{ row: row('session-other'), source: 'Content', snippet: 'hit' }],
    hasMore: false,
    listRevision: 1,
  })
  presenter.renderLayer()
  assert.deepEqual(reports.at(-1), { sessionId: 'session-other', origin: 'search' },
    'the native query layer, not an id guess, supplies Search provenance')
  presenter.retire()
})

test('TSP PR2: suspend clears the reported target before hiding; the next resume re-reports it', () => {
  const reports: Array<import('../../src/app/command/session-browser-presentation.ts').SessionInspectorSelection | undefined> = []
  const presenter = new TspSessionBrowser({
    surfaceId: 'session-browser-pr2-suspend',
    render() {},
    canInteract: () => true,
    notify() {},
    nativeScroll() {},
    scrollSupported: false,
    nativeKv: false,
  })
  const request: SessionBrowserPanelRequest = {
    subject: { currentSessionId: 'session-current', currentCwd: '/workspace/project', isCurrent: () => true },
    onQueryChange() {},
    onResumeIntent() {},
    onInspectorSelection: selection => { reports.push(selection) },
    onClose() {},
  }
  const handle = presenter.presentation.open(request)
  const snapshot: SessionBrowserReadSnapshot = {
    listState: 'ready',
    rows: [row('session-current'), row('session-other', { updatedAt: 90 })],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 1,
  }
  handle.setSnapshot(snapshot)
  presenter.renderLayer()
  assert.equal(reports.at(-1)?.sessionId, 'session-current', 'the committed browse frame reports its typed Session')
  presenter.suspend()
  assert.equal(reports.at(-1), undefined, 'a suspended/hidden page reports no live Session target')
  presenter.renderLayer()
  assert.equal(reports.at(-1)?.sessionId, 'session-current', 'the resumed frame re-reports the same typed Session')
  presenter.retire()
})

test('TSP PR3: an accepted Search result removal exits Details and a late exact cut stays inert', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  pane.key('needle')
  await waitUntil('global cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  sendSelect(pane, 'session:session-content', picker(pane)!.id)
  await waitUntil('content hit selected', () => props(pane).selected === 'session:session-content')
  pane.key('\x1bOQ')
  await waitUntil('Details opens', () => details(pane) !== undefined)
  assert.deepEqual(m.inspectorSelections.at(-1), { sessionId: 'session-content', origin: 'search' },
    'Details keeps the same admitted Search target')

  // The owner accepts a page with NO matching result while the roster row still
  // exists: the Details reading must exit and clear the vanished target.
  const rows = [row('session-current', { live: true }), row('session-content', { cwd: '/workspace/other' })]
  m.publishSnapshot({
    listState: 'ready',
    rows,
    query: 'needle',
    resumePending: false,
    searchState: 'ready', searchComplete: true,
    searchResults: [],
    hasMore: false,
    listRevision: 2,
  })
  await waitUntil('the removed accepted result exits Details', () => details(pane) === undefined)
  await waitUntil('the vanished target is cleared', () => m.inspectorSelections.at(-1) === undefined)

  // A late exact cut for the vanished result is stored but paints nowhere.
  m.publishSnapshot({
    listState: 'ready',
    rows,
    query: 'needle',
    resumePending: false,
    searchState: 'ready', searchComplete: true,
    searchResults: [],
    hasMore: false,
    listRevision: 2,
    inspector: {
      sessionId: 'session-content',
      state: 'ready',
      data: {
        sessionId: 'session-content',
        asOfSeq: 9,
        stats: { turns: 9, steps: 9, llmMs: 1, toolMs: 0 },
      },
      refreshing: false,
    },
  }, { inspectorOnly: true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(details(pane), undefined, 'the late cut opens no reading')
  assert.equal(m.inspectorSelections.at(-1), undefined, 'the late cut revives no target')
  assert.ok(!sheetText(pane, BROWSER).includes('Turns'), 'the late cut paints no fact on the emptied page')
  assert.equal(m.fatals.length, 0)
})

test('TSP F2: Details revocation re-anchors ONE coherent surviving selection', async (t) => {
  let roster = [row('session-current', { live: true }), row('session-other', { updatedAt: 90 }), row('session-content', { cwd: '/workspace/other' })]
  const m = await mounted(t, reader({
    list: async () => roster,
    projectionBatch: async (rows) => new Map(rows.map((entry) => [entry.id, {
      title: entry.id === 'session-current' ? 'Current title' : `${entry.id} title`,
      preset: 'reviewer',
    }])),
    searchStream: async function* () { yield* searchPages({
      items: [
        { sessionId: 'session-other', snippet: 'other host hit' },
        { sessionId: 'session-content', snippet: 'content host hit' },
      ],
      hasMore: false, complete: true,
    }) },
  }), false)
  const { pane } = m
  pane.key('needle')
  await waitUntil('global cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the X result is selected', () => props(pane).selected === 'session:session-other')
  pane.key('\x1bOQ')
  await waitUntil('Details opens for X', () => details(pane) !== undefined)

  // The official roster loses X while Y (session-content) remains accepted and
  // listed. This is the real acceptance boundary: the Details reading exits and
  // BOTH halves of the typed selection must become the one surviving row.
  roster = [roster[0]!, roster[2]!]
  m.owner.refresh()
  await waitUntil('the removed Details target exits its reading', () => details(pane) === undefined)
  await waitUntil('Y is the ONE typed selection', () => props(pane).selected === 'session:session-content' && picker(pane) !== undefined)
  assert.deepEqual(m.inspectorSelections.at(-1), { sessionId: 'session-content', origin: 'search' },
    'the surviving selection is reported, never the vanished X')
  assert.equal(
    ((pickerProps(pane, BROWSER).items ?? []) as Array<{ readonly id?: unknown }>).filter((item) => item.id === 'session:session-content').length,
    1,
    'the frame and the hidden typed item agree on the surviving Session',
  )

  // Enter is admitted for the selection the frame really paints, not a stale
  // session id hidden beside it.
  pane.key('\r')
  await waitUntil('Enter emits exactly the visible selection resume', () => m.resumeIntents.length === 1)
  assert.equal(m.resumeIntents[0]!.sessionId, 'session-content')
  assert.notEqual(m.resumeIntents[0]!.sessionId, 'session-other')
})

// ── SB-3 Slice 7: compact footer, same-layer Actions/View/danger pages ─────

const ARCHIVE_WORKSPACE = 'ws-archive-test'

/** One official Workspace baseline with a proven archived Session. */
function archiveWorkspaceFacts(pinnedSessionIds: readonly string[] = []): SessionWorkspaceFactsPort {
  return {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline',
          archivedSessionIds: ['session-archived'],
          pinnedSessionIds,
          items: [{
            workspaceId: ARCHIVE_WORKSPACE,
            path: '/srv/archive',
            title: 'Archive',
            sessionIds: ['session-current', 'session-other', 'session-archived'],
          }],
        }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
}

/** The SB-4A read source: one baseline, then caller-published complete pin sets
 *  through the SAME official frame seam the production observation consumes.
 *  The iterator settles its local waiter when the observation aborts/disposes. */
function pinWorkspaceFacts(initialPinned: readonly string[] = []): {
  readonly facts: SessionWorkspaceFactsPort
  publishPinned(pinned: readonly string[]): void
  /** Publish any later official frame through the SAME seam. */
  push(frame: WorkspaceFactsFrame): void
  dispose(): void
} {
  const queue: WorkspaceFactsFrame[] = []
  let resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
  let disposed = false
  const end = (): void => {
    disposed = true
    const resolve = resolveNext
    resolveNext = undefined
    resolve?.({ done: true, value: undefined })
    queue.length = 0
  }
  const handle: WorkspaceFactsHandle = {
    dispose: end,
    isCurrent: () => !disposed,
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'baseline',
        archivedSessionIds: [] as const,
        pinnedSessionIds: initialPinned,
        items: [{
          workspaceId: ARCHIVE_WORKSPACE,
          path: '/srv/pin',
          title: 'Pin',
          sessionIds: ['session-current', 'session-other'],
        }],
      }
      while (!disposed) {
        const queued = queue.shift()
        if (queued !== undefined) {
          yield queued
          continue
        }
        const next = await new Promise<IteratorResult<WorkspaceFactsFrame>>(resolve => { resolveNext = resolve })
        resolveNext = undefined
        if (disposed || next.done === true) return
        yield next.value
      }
    },
  }
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => {
      const onAbort = (): void => { end() }
      if (signal?.aborted === true) end()
      else signal?.addEventListener('abort', onAbort, { once: true })
      return {
        dispose: () => {
          signal?.removeEventListener('abort', onAbort)
          end()
        },
        isCurrent: () => !disposed,
        [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
      }
    },
  }
  const push = (frame: WorkspaceFactsFrame): void => {
    if (disposed) return
    const resolve = resolveNext
    if (resolve !== undefined) {
      resolveNext = undefined
      resolve({ done: false, value: frame })
      return
    }
    queue.push(frame)
  }
  return {
    facts,
    publishPinned: (pinned) => push({ type: 'pinned', pinnedSessionIds: pinned }),
    push,
    dispose: end,
  }
}

const archiveRows = (): SessionSummary[] => [
  row('session-current', { live: true }),
  row('session-other', { updatedAt: 90 }),
  row('session-archived', { updatedAt: 80 }),
]

function archiveReader(): SessionReader {
  return reader({
    list: async () => archiveRows(),
    projectionBatch: async (rows) => new Map(rows.map((entry) => [entry.id, {
      title: `${entry.id} title`,
      preset: 'reviewer',
    }])),
    searchStream: async function* () { yield* searchPages({
      items: [
        { sessionId: 'session-other', snippet: 'other hit' },
        { sessionId: 'session-archived', snippet: 'archived hit' },
      ],
      hasMore: false, complete: true,
    }) },
  })
}

test('a Direct current Session paints no Archive action while a sibling keeps it', async (t) => {
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, archiveWorkspaceFacts(), {
    onAddDirectory: () => {},
    onArchiveSession: async () => ({ kind: 'stale' }),
    archiveCurrentSupported: false,
  })
  const { pane } = m
  await waitUntil('the current row is listed', () => items(pane).some((item) => item.id === 'session:session-current'))
  sendSelect(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('the current row is selected', () => props(pane).selected === 'session:session-current')
  assert.ok(footerBases(pane).includes('actions'), `current footer bases: ${JSON.stringify(footerBases(pane))}`)
  pane.key('\x1bOR')
  await waitUntil('the Direct current Actions page opens',
    () => String(pickerProps(pane, BROWSER).title ?? '').endsWith('Actions'))
  assert.equal(items(pane).some((item) => item.id === 'action:archive'), false,
    'Direct current paints no Archive session action')
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to Browse', () => props(pane).title === 'Sessions')
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the sibling is selected', () => props(pane).selected === 'session:session-other')
  pane.key('\x1bOR')
  await waitUntil('the sibling Actions page opens',
    () => String(pickerProps(pane, BROWSER).title ?? '').endsWith('Actions'))
  assert.ok(items(pane).some((item) => item.id === 'action:archive'),
    'a non-current sibling keeps the ordinary Archive action')
  assert.equal(m.fatals.length, 0)
})

test('the compact footer keeps ONE shape across advertised pane widths', async (t) => {
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true, cols: 50 },
    archiveWorkspaceFacts(), { onAddDirectory: () => {}, sessionBrowserView: new SessionBrowserViewOwner() })
  const { pane } = m
  await waitUntil('the Session rows are listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  for (const cols of [50, 70, 120]) {
    sendResize(pane, cols)
    await waitUntil(`the ${cols}-column frame repaints`, () => picker(pane) !== undefined)
    sendSelect(pane, 'session:session-other', picker(pane)!.id)
    await waitUntil(`the Session row is selected at ${cols} columns`, () => props(pane).selected === 'session:session-other')
    assert.deepEqual(footerBases(pane), ['close', 'actions', 'resume'],
      `the ${cols}-column footer is the SAME Close + Actions + Resume shape`)
    assert.deepEqual(footerLabels(pane), ['Close', 'Actions [F3]', 'Resume'])
    assert.equal(pickerActionByBase(pane, 'resume', BROWSER)?.primary, true)
  }
  assert.equal(m.fatals.length, 0)
})

test('compact footer primary follows the painted target and never paints a disabled Resume', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('show')
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onCopySessionId: async () => true,
      onArchiveSession: async () => ({ kind: 'stale' }),
      onUnarchiveSession: async () => ({ kind: 'stale' }),
      onWorkspaceNewSession: () => {},
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the archived row is visible under Show', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  assert.match(String(props(pane).subtitle), /Archived shown/u,
    'the Browse subtitle names a non-default archive filter')

  // Current Session: no primary at all (never a disabled Resume placeholder).
  await waitUntil('the current row is the initial selection', () => props(pane).selected === 'session:session-current')
  assert.deepEqual(footerBases(pane), ['close', 'actions'])
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined)

  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('a normal non-current Session is selected', () => props(pane).selected === 'session:session-other')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'resume'])
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER)?.disabled, undefined)

  sendSelect(pane, 'session:session-archived', picker(pane)!.id)
  await waitUntil('the archived Session is selected', () => props(pane).selected === 'session:session-archived')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'unarchive'],
    'an archived row paints the ONE explicit Unarchive primary, never Resume')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined)

  sendSelect(pane, `workspace:${ARCHIVE_WORKSPACE}`, picker(pane)!.id)
  await waitUntil('the Folder is selected', () => props(pane).selected === `workspace:${ARCHIVE_WORKSPACE}`)
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'new-session'],
    'a Folder keeps its real New session primary')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined)
  assert.deepEqual(m.resumeIntents, [])
})

test('F3/F4 open the same-layer pages only from the root list and are inert elsewhere', async (t) => {
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      sessionBrowserView: new SessionBrowserViewOwner(),
    })
  const { pane, renderer } = m
  await waitUntil('the rows are listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the Session row is selected', () => props(pane).selected === 'session:session-other')

  pane.key('\x1bOR')
  await waitUntil('exact F3 opens the same-layer Actions page', () => props(pane).title === 'Session Actions')
  pane.key('\x1b')
  await waitUntil('Esc returns to Browse', () => props(pane).title === 'Sessions')
  pane.key('\x1bOS')
  await waitUntil('exact F4 opens the same-layer View page', () => props(pane).title === 'View Options')
  pane.key('\x1b')
  await waitUntil('Esc returns from View', () => props(pane).title === 'Sessions')

  // SB-5: an official registered Folder owns its own same-layer Actions page
  // (the Folder verbs plus its secondary); it is never a Session Actions page.
  sendSelect(pane, `workspace:${ARCHIVE_WORKSPACE}`, picker(pane)!.id)
  await waitUntil('the Folder is selected', () => props(pane).selected === `workspace:${ARCHIVE_WORKSPACE}`)
  pane.key('\x1bOR')
  await waitUntil('exact F3 opens the Folder Actions page', () => props(pane).title === 'Folder Actions')
  pane.key('\x1b')
  await waitUntil('Esc returns to Browse', () => props(pane).title === 'Sessions')

  // Details owns its own keyboard.
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the Session row is selected again', () => props(pane).selected === 'session:session-other')
  pane.key('\x1bOQ')
  await waitUntil('Details opens', () => details(pane) !== undefined)
  pane.key('\x1bOR')
  pane.key('\x1bOS')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(details(pane) !== undefined, 'F3/F4 cannot replace the Details reading')
  pane.key('\x1b')
  await waitUntil('Details returns', () => details(pane) === undefined)

  // The ordinary Browser has a view owner, so its Actions page legitimately
  // offers View Options; the path editor below owns its own keys.
  await openActions(pane)
  assert.ok(items(pane).some(item => item.id === 'action:view'),
    'the ordinary Browser Actions page offers the real View Options item')
  await chooseMenuItem(pane, 'Add directory')
  await waitUntil('the path editor is open', () => props(pane).title === 'Add directory')
  // The editor paints no rows, but it reuses the Browse picker key. A native
  // activate addressed to a row that was legal immediately before entering the
  // editor must not resume/close behind the editor.
  const editorPicker = picker(pane)!.id
  const resumesBeforeEditor = m.resumeIntents.length
  sendActivate(pane, 'session:session-other', editorPicker)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(props(pane).title, 'Add directory',
    'the directory editor keeps ownership after a latent native row activate')
  assert.equal(m.resumeIntents.length, resumesBeforeEditor,
    'the hidden Browse row emits no Resume from the directory editor')
  assert.ok(picker(pane) !== undefined, 'the same Browser/editor lease stays open')
  pane.key('\x1bOR')
  pane.key('\x1bOS')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(props(pane).title, 'Add directory', 'F3/F4 never leave the directory path mode')
  pane.key('\x1b')
  await waitUntil('the path editor cancels', () => props(pane).title === 'Sessions')

  // A suspended modal outranks every Browser chord.
  const approval = renderer.interaction.showApprovalPrompt({ toolName: 'bash', reason: 'modal first' }, true)
  await waitUntil('the modal owns the layer', () => layerNodes(pane, 'modal-').some((node) => node.k === 'overlay'))
  pane.key('\x1bOR')
  pane.key('\x1bOS')
  pane.key('y')
  assert.equal(await approval, 'allowed-once')
  await waitUntil('the Browser returns after the modal', () => picker(pane) !== undefined && props(pane).title === 'Sessions')

  // Modified chords never match the exact unmodified local keys.
  const frames = pane.frameCount()
  pane.key('\x1b[1;3R')
  pane.key('\x1b[1;5S')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(props(pane).title, 'Sessions', 'Alt+F3 and Ctrl+F4 never open a page')
  assert.ok(pane.frameCount() >= frames)
  assert.equal(m.fatals.length, 0)
})

test('the same-layer Actions page lists the installed actions and select only highlights', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('show')
  const archiveCalls: Array<{ readonly sessionId: string; readonly viewRevision: number }> = []
  const copyCalls: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onCopySessionId: async (sessionId) => { copyCalls.push(sessionId); return true },
      onArchiveSession: async (sessionId, viewRevision) => {
        archiveCalls.push({ sessionId, viewRevision })
        return { kind: 'archived', stopRequested: false, notice: 'Session archived' }
      },
      onUnarchiveSession: async () => ({ kind: 'unarchived', notice: 'Session unarchived' }),
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the archived and ordinary rows are listed', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('a normal Session row is selected', () => props(pane).selected === 'session:session-other')
  const viewRevision = 1
  await openActions(pane)
  assert.deepEqual(items(pane).map((item) => item.label), [
    'Read-only Details [F2]', 'Copy Session ID', 'Archive session', 'View Options [F4]', 'Add directory',
  ], 'a composition without the pin owner offers the installed Actions with no fabricated pin verb')
  assert.deepEqual(items(pane).map((item) => item.id), [
    'action:details', 'action:copy', 'action:archive', 'action:view', 'action:add-directory',
  ])

  // `select` is a HIGHLIGHT: no write, still the same page.
  const archiveItem = items(pane).find((item) => item.id === 'action:archive')!
  const beforeSelectFrame = pane.frameCount()
  sendSelect(pane, 'action:archive', picker(pane)!.id)
  await waitUntil('the archive item is highlighted', () => pane.frameCount() > beforeSelectFrame
    && props(pane).selected === 'action:archive')
  assert.deepEqual(archiveCalls, [], 'select dispatches nothing')
  assert.equal(props(pane).title, 'Session Actions', 'select never leaves the Actions page')

  // A row activation of a MUTATION item is still highlight-only.
  const archivedBefore = pane.frameCount()
  sendActivate(pane, 'action:archive', picker(pane)!.id)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(archiveCalls, [], 'a mutation row activation is not a business commit')
  assert.ok(pane.frameCount() >= archivedBefore)

  // The explicit Select is the ONE commit and carries the painted view revision.
  sendPickerAction(pane, 'select', BROWSER)
  await waitUntil('explicit Select dispatches exactly one archive', () => archiveCalls.length === 1)
  assert.deepEqual(archiveCalls[0], { sessionId: 'session-other', viewRevision })
  await waitUntil('the archived outcome returns to Browse', () => props(pane).title === 'Sessions')
  await waitUntil('the archived notice is visible', () => sheetText(pane, 'dock').includes('Session archived'))

  // Copy is the SAME shared clipboard policy seam.
  await openActions(pane)
  await chooseMenuItem(pane, 'Copy Session ID')
  await waitUntil('Copy Session ID reaches the shared clipboard policy', () => copyCalls.length === 1)
  assert.deepEqual(copyCalls, ['session-other'])
  await waitUntil('the copy notice is visible', () => sheetText(pane, 'dock').includes('Session ID copied'))

  // An archived row exposes Unarchive, never Archive, Details and Copy stay.
  sendSelect(pane, 'session:session-archived', picker(pane)!.id)
  await waitUntil('the archived row is selected', () => props(pane).selected === 'session:session-archived')
  await openActions(pane)
  assert.deepEqual(items(pane).map((item) => item.id), [
    'action:details', 'action:copy', 'action:unarchive', 'action:view', 'action:add-directory',
  ], 'an archived row never offers Archive')
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to the archived row', () => props(pane).selected === 'session:session-archived')
  assert.deepEqual(m.resumeIntents, [], 'an archived row is never resumed')
})

test('the native Actions page pins and unpins the exact row through Select/p, and the badge/order follow', async (t) => {
  const facts = pinWorkspaceFacts()
  const pins: Array<{ readonly sessionId: string; readonly viewRevision: number }> = []
  const unpins: Array<{ readonly sessionId: string; readonly viewRevision: number }> = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, facts.facts, {
    onAddDirectory: () => {},
    onCopySessionId: async () => true,
    onArchiveSession: async () => ({ kind: 'stale' }),
    sessionBrowserView: new SessionBrowserViewOwner(),
    onPinSession: async (sessionId, viewRevision) => {
      pins.push({ sessionId, viewRevision })
      return { kind: 'pinned', notice: 'Session pinned' }
    },
    onUnpinSession: async (sessionId, viewRevision) => {
      unpins.push({ sessionId, viewRevision })
      return { kind: 'unpinned', notice: 'Session unpinned' }
    },
  })
  const { pane } = m
  const openPage = async (): Promise<void> => {
    pane.key('\x1bOR')
    await waitUntil('the same-layer Actions page opens', () => props(pane).title === 'Session Actions')
  }
  await waitUntil('the ordinary row is listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the ordinary row is selected', () => props(pane).selected === 'session:session-other')
  await openPage()
  assert.deepEqual(items(pane).map((item) => item.label), [
    'Read-only Details [F2]', 'Copy Session ID', 'Archive session', 'Pin session [P]',
    'View Options [F4]', 'Add directory',
  ], 'the pin verb is appended after the existing ordered actions, never replacing Archive')
  assert.ok(items(pane).some((item) => item.id === 'action:pin'))

  // `select` and a mutation-row activate are highlight-only for the new verb.
  sendSelect(pane, 'action:pin', picker(pane)!.id)
  await waitUntil('the pin item is highlighted', () => props(pane).selected === 'action:pin')
  assert.deepEqual(pins, [], 'select dispatches no pin write')
  sendActivate(pane, 'action:pin', picker(pane)!.id)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(pins, [], 'a native activate of a mutation item only selects it')
  assert.equal(props(pane).title, 'Session Actions', 'activate never leaves the page')
  sendPickerAction(pane, 'select', BROWSER)
  await waitUntil('explicit Select dispatches exactly one pin', () => pins.length === 1)
  assert.deepEqual(pins[0], { sessionId: 'session-other', viewRevision: 1 })
  await waitUntil('the pin returns to Browse', () => props(pane).title === 'Sessions')
  await waitUntil('the pin notice is visible', () => sheetText(pane, 'dock').includes('Session pinned'))

  // The local unmodified `p` commits the SAME explicit sink without a click.
  await openPage()
  pane.key('p')
  await waitUntil('the local p commits the pin sink', () => pins.length === 2)
  assert.deepEqual(pins[1], { sessionId: 'session-other', viewRevision: 1 })
  await waitUntil('p returns to Browse', () => props(pane).title === 'Sessions')

  // A proven external pin repaints the row badge/leading order from the SAME
  // official frame; the page then offers exactly Unpin.
  facts.publishPinned(['session-other'])
  await waitUntil('the accepted pin set repaints the row', () => {
    const entry = items(pane).find(item => item.id === 'session:session-other')
    return entry !== undefined && Array.isArray(entry.badges)
      && (entry.badges as Array<{ text?: unknown }>).some(badge => badge.text === 'Pinned')
  })
  const ids = items(pane).map(item => String(item.id))
  assert.ok(ids.indexOf('session:session-other') < ids.indexOf('session:session-current'),
    `the pinned row leads its group in the official MRU order:\n${JSON.stringify(ids)}`)
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the pinned row is selected', () => props(pane).selected === 'session:session-other')
  await openPage()
  assert.deepEqual(items(pane).map((item) => item.id), [
    'action:details', 'action:copy', 'action:archive', 'action:unpin', 'action:view', 'action:add-directory',
  ], 'a pinned row offers Unpin and never both verbs')
  sendSelect(pane, 'action:unpin', picker(pane)!.id)
  await waitUntil('the unpin item is highlighted', () => props(pane).selected === 'action:unpin')
  pane.key('\r')
  await waitUntil('the explicit Enter dispatches exactly one unpin', () => unpins.length === 1)
  assert.deepEqual(unpins[0], { sessionId: 'session-other', viewRevision: 2 })
  await waitUntil('the unpin notice is visible', () => sheetText(pane, 'dock').includes('Session unpinned'))
  assert.equal(m.fatals.length, 0)
})

test('an archived or unknown pin fact offers no native pin verb', async (t) => {
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(['session-archived']), {
      onAddDirectory: () => {},
      onCopySessionId: async () => true,
      onArchiveSession: async () => ({ kind: 'stale' }),
      onUnarchiveSession: async () => ({ kind: 'stale' }),
      onPinSession: async () => ({ kind: 'pinned', notice: 'Session pinned' }),
      onUnpinSession: async () => ({ kind: 'unpinned', notice: 'Session unpinned' }),
      sessionBrowserView: (() => {
        const view = new SessionBrowserViewOwner()
        view.setFilter('show')
        return view
      })(),
    })
  const { pane } = m
  await waitUntil('the archived row is visible under Show', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  sendSelect(pane, 'session:session-archived', picker(pane)!.id)
  await waitUntil('the archived row is selected', () => props(pane).selected === 'session:session-archived')
  const rowLabel = String(items(pane).find((item) => item.id === 'session:session-archived')?.label ?? '')
  assert.match(rowLabel, /^Archived · /u, 'the archived shared marker still owns the label')
  await openActions(pane)
  assert.ok(!items(pane).some((item) => item.id === 'action:pin' || item.id === 'action:unpin'),
    'an archived row offers neither pin verb even when a stale pin frame names it')
  assert.equal(m.fatals.length, 0)
})

test('a Direct current native Actions page keeps Pin while Archive stays capability-limited', async (t) => {
  const pins: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onArchiveSession: async () => ({ kind: 'stale' }),
      archiveCurrentSupported: false,
      onPinSession: async (sessionId) => {
        pins.push(sessionId)
        return { kind: 'pinned', notice: 'Session pinned' }
      },
      onUnpinSession: async () => ({ kind: 'unpinned', notice: 'Session unpinned' }),
    })
  const { pane } = m
  await waitUntil('the current row is listed', () => items(pane).some((item) => item.id === 'session:session-current'))
  sendSelect(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('the current row is selected', () => props(pane).selected === 'session:session-current')
  pane.key('\x1bOR')
  await waitUntil('the Direct current Actions page opens', () => props(pane).title === 'Session Actions')
  assert.ok(items(pane).some((item) => item.id === 'action:pin'),
    'the Direct current metadata Pin is still offered')
  assert.equal(items(pane).some((item) => item.id === 'action:archive'), false,
    'the Direct current Archive capability limit is unchanged')
  sendSelect(pane, 'action:pin', picker(pane)!.id)
  await waitUntil('the current pin item is highlighted', () => props(pane).selected === 'action:pin')
  sendPickerAction(pane, 'select', BROWSER)
  await waitUntil('the current Session pin dispatches once', () => pins.length === 1)
  assert.deepEqual(pins, ['session-current'])
  assert.equal(m.fatals.length, 0)
})

test('an accepted pin frame retires a stale native pin page while the row survives', async (t) => {
  const facts = pinWorkspaceFacts()
  const pins: string[] = []
  const unpins: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, facts.facts, {
    onAddDirectory: () => {},
    onCopySessionId: async () => true,
    onArchiveSession: async () => ({ kind: 'stale' }),
    onPinSession: async (sessionId) => {
      pins.push(sessionId)
      return { kind: 'pinned', notice: 'Session pinned' }
    },
    onUnpinSession: async (sessionId) => {
      unpins.push(sessionId)
      return { kind: 'unpinned', notice: 'Session unpinned' }
    },
  })
  const { pane } = m
  await waitUntil('the ordinary row is listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the ordinary row is selected', () => props(pane).selected === 'session:session-other')
  await openActions(pane)
  assert.ok(items(pane).some((item) => item.id === 'action:pin'))
  const staleSelect = pickerActionByBase(pane, 'select', BROWSER)?.id

  // A newer accepted root frame changes the proven pin fact while the target
  // row survives. The non-busy page is retired instead of repainting Pin from
  // the captured revision; no old p/Select can reach the sink.
  facts.publishPinned(['session-other'])
  await waitUntil('the accepted pin frame retires the stale Actions page', () => props(pane).title === 'Sessions')
  assert.ok(items(pane).some((item) => item.id === 'session:session-other'),
    'the target row survives the retirement')
  const pinnedRow = items(pane).find((item) => item.id === 'session:session-other')
  assert.ok(((pinnedRow?.badges ?? []) as Array<{ text?: unknown }>).some(badge => badge.text === 'Pinned'),
    'the accepted frame paints the Pinned badge after the page retires')
  if (typeof staleSelect === 'string') sendAction(pane, staleSelect, undefined, pickerNode(pane, BROWSER)!.id)
  assert.deepEqual(pins, [], 'the retired page never dispatches pin, including through its old Select id')
  assert.deepEqual(unpins, [], 'the retired page never dispatches unpin, including through its old Select id')
  assert.equal(m.fatals.length, 0)
})

test('a fresh pinned native page offers Unpin and dispatches it once', async (t) => {
  const facts = pinWorkspaceFacts(['session-other'])
  const pins: string[] = []
  const unpins: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, facts.facts, {
    onAddDirectory: () => {},
    onCopySessionId: async () => true,
    onPinSession: async (sessionId) => {
      pins.push(sessionId)
      return { kind: 'pinned', notice: 'Session pinned' }
    },
    onUnpinSession: async (sessionId) => {
      unpins.push(sessionId)
      return { kind: 'unpinned', notice: 'Session unpinned' }
    },
  })
  const { pane } = m
  await waitUntil('the pinned row is listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the pinned row is selected', () => props(pane).selected === 'session:session-other')
  await openActions(pane)
  assert.ok(items(pane).some((item) => item.id === 'action:unpin'), 'the fresh page offers the accepted Unpin verb')
  assert.ok(!items(pane).some((item) => item.id === 'action:pin'), 'the stale Pin verb is never reversed in place')
  pane.key('p')
  await waitUntil('the fresh Unpin dispatches exactly once', () => unpins.length === 1)
  assert.deepEqual(unpins, ['session-other'])
  assert.deepEqual(pins, [])
  assert.equal(m.fatals.length, 0)
})

test('the only-known empty archived view states No archived sessions and never fakes an unknown one', async (t) => {
  const view = new SessionBrowserViewOwner()
  const newSessionCalls: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onWorkspaceNewSession: (workspaceId, closeAfterCommit) => {
        newSessionCalls.push(`${workspaceId}:${String(closeAfterCommit)}`)
      },
      sessionBrowserView: view,
    })
  const { pane } = m
  pane.key('needle')
  await waitUntil('global cards search is ready', () => props(pane).layout === 'cards' && props(pane).state === 'ready')
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('a search result is selected', () => props(pane).selected === 'session:session-other')

  pane.key('\x1bOS')
  await waitUntil('F4 opens the View page', () => props(pane).title === 'View Options')
  assert.deepEqual(items(pane).map((item) => item.label), [
    'Workspace', 'Tree', 'Flat',
    'Activity', 'Updated',
    'Hide', 'Show', 'Only',
  ], 'the eight candidate rows are painted in order under their group headers')
  const groups = order(pane).filter((entry): entry is PickerGroup => typeof entry === 'object')
  assert.deepEqual(groups.map((group) => [group.label, group.count]), [
    ['Group', 3], ['Sort', 2], ['Archived', 3],
  ], 'three non-selectable native group headers carry their real group sizes')
  assert.deepEqual(props(pane).current, ['group:workspace', 'sort:activity', 'archive:hide'],
    'the three active values are the client-native current badges')

  // Show applies immediately and preserves query/selection.
  await chooseMenuItem(pane, 'Show')
  await waitUntil('Show applies through the shared view owner', () => view.filter() === 'show')
  await waitUntil('Show returns to the SAME Browse card', () => props(pane).layout === 'cards' && props(pane).query === 'needle')
  assert.equal(props(pane).selected, 'session:session-other', 'Show preserves the typed selection')
  assert.match(String(props(pane).subtitle), /Archived shown/u, 'a non-default filter is named in the subtitle')

  // Only applies immediately too; a ready empty result states the truth.
  pane.key('\x1bOS')
  await waitUntil('F4 opens View again', () => props(pane).title === 'View Options')
  await chooseMenuItem(pane, 'Only')
  await waitUntil('Only applies through the shared view owner', () => view.filter() === 'only')
  await waitUntil('Only returns to Browse', () => props(pane).layout === 'cards' && props(pane).query === 'needle')
  assert.match(String(props(pane).subtitle), /Archived only/u)

  m.publishSnapshot({
    listState: 'ready',
    rows: [archiveRows()[0]!, archiveRows()[1]!],
    query: 'needle',
    resumePending: false,
    searchState: 'ready', searchComplete: true,
    searchResults: [],
    hasMore: false,
    listRevision: 2,
    archiveFilter: 'only',
    workspace: {
      revision: 2,
      state: 'ready',
      facts: [{
        workspaceId: ARCHIVE_WORKSPACE,
        path: '/srv/archive',
        title: 'Archive',
        sessionIds: ['session-current', 'session-other'],
      }],
      archivedSessionIds: new Set<string>(),
      pinnedSessionIds: [],
      baselineProven: true,
      answerEligibility: undefined,
    },
  })
  await waitUntil('the known-ready empty Only result states the exact empty text',
    () => props(pane).empty === 'No archived sessions')

  // Leave the search card first: the tree selection must be a real browse
  // target, not a retained query.
  pane.key('\x1b')
  await waitUntil('Esc returns to the empty-query tree browse',
    () => props(pane).query === '' && props(pane).layout === 'tree')
  // Positive control: the real Folder New capability is installed and painted
  // before Only. A fixture without it cannot prove that Only HIDES a target.
  view.setFilter('hide')
  const treeWorkspace = {
    revision: 4,
    state: 'ready' as const,
    facts: [{
      workspaceId: ARCHIVE_WORKSPACE,
      path: '/srv/archive',
      title: 'Archive',
      sessionIds: ['session-current', 'session-other'],
    }],
    archivedSessionIds: new Set<string>(),
    pinnedSessionIds: [],
    baselineProven: true,
    answerEligibility: undefined,
  }
  m.publishSnapshot({
    listState: 'ready',
    rows: [archiveRows()[0]!, archiveRows()[1]!],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 4,
    archiveFilter: 'hide',
    workspace: treeWorkspace,
  })
  await waitUntil('the real Folder is listed before Only',
    () => props(pane).layout === 'tree' && items(pane).some((item) => item.id === `workspace:${ARCHIVE_WORKSPACE}`))
  sendSelect(pane, `workspace:${ARCHIVE_WORKSPACE}`, picker(pane)!.id)
  await waitUntil('the legal Folder selection paints its real New action',
    () => pickerActionByBase(pane, 'new-session', BROWSER) !== undefined)

  // Switch to Only through the real View page, then publish the same tree with
  // a proven empty archived corpus.
  pane.key('\x1bOS')
  await waitUntil('F4 opens View for Only', () => props(pane).title === 'View Options')
  await chooseMenuItem(pane, 'Only')
  await waitUntil('Only applies through the shared view owner', () => view.filter() === 'only')
  m.publishSnapshot({
    listState: 'ready',
    rows: [archiveRows()[0]!, archiveRows()[1]!],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 5,
    archiveFilter: 'only',
    workspace: { ...treeWorkspace, revision: 5 },
  })
  await waitUntil('the tree layout paints the exact Only empty state',
    () => props(pane).layout === 'tree' && props(pane).empty === 'No archived sessions')
  assert.deepEqual(items(pane), [], 'no hidden Folder/row is a visible Only-empty target')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'the Only known-empty footer never paints the hidden Folder New')
  assert.equal(pickerActionByBase(pane, 'resume', BROWSER), undefined,
    'the Only known-empty footer never paints Resume')
  assert.equal(pickerActionByBase(pane, 'unarchive', BROWSER), undefined,
    'the Only known-empty footer never paints Unarchive')
  assert.ok(pickerActionByBase(pane, 'actions', BROWSER),
    'the legal no-target Actions page stays reachable')

  // Keyboard/native pointers cannot reach the hidden Folder or its New action.
  const newSessionsBefore = newSessionCalls.length
  pane.key('\x1b[B')
  pane.key('\r')
  sendActivate(pane, `workspace:${ARCHIVE_WORKSPACE}`, picker(pane)!.id)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(newSessionCalls.length, newSessionsBefore,
    'a hidden Folder target from keyboard/native input can never create a Session')
  assert.deepEqual(m.resumeIntents, [], 'the hidden current row is never resumed')

  // Actions is the no-target page: View/Add only, never New/Use directory.
  sendPickerAction(pane, 'actions', BROWSER)
  await waitUntil('the no-target Actions page opens', () => props(pane).title === 'Actions')
  assert.deepEqual(items(pane).map((item) => item.id), ['action:view', 'action:add-directory'],
    'the Only known-empty Actions page offers no hidden Folder target')
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to the Only empty Browse', () => props(pane).title === 'Sessions')

  // A real empty roster is the SAME known Only-empty state.
  m.publishSnapshot({
    listState: 'empty',
    rows: [],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 6,
    archiveFilter: 'only',
    workspace: { ...treeWorkspace, revision: 6, facts: [{ ...treeWorkspace.facts[0]!, sessionIds: [] }] },
  })
  await waitUntil('a real empty roster also states No archived sessions',
    () => props(pane).empty === 'No archived sessions')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'an empty roster still withholds every hidden Folder target')
  assert.ok(pickerActionByBase(pane, 'actions', BROWSER))

  // An UNKNOWN archive view is not an empty archived result.
  m.publishSnapshot({
    listState: 'ready',
    rows: [archiveRows()[0]!, archiveRows()[1]!],
    query: 'needle',
    resumePending: false,
    searchState: 'ready', searchComplete: true,
    searchResults: [],
    hasMore: false,
    listRevision: 3,
    archiveFilter: 'only',
    workspace: {
      revision: 3,
      state: 'unavailable',
      facts: [],
      archivedSessionIds: new Set<string>(),
      pinnedSessionIds: [],
      baselineProven: false,
      answerEligibility: undefined,
    },
  })
  await waitUntil('the unknown view publishes', () => props(pane).empty !== 'No archived sessions')
  assert.notEqual(props(pane).empty, 'No archived sessions',
    'an unknown archive view never fakes a no-archived-sessions result')
  assert.equal(m.fatals.length, 0)
})

test('View Options applies Group and Sort through the shared owner and Tree/Flat project the same corpus', async (t) => {
  const view = new SessionBrowserViewOwner()
  const newSessions: string[] = []
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline' as const,
          archivedSessionIds: [],
          pinnedSessionIds: ['session-deep'],
          items: [
            { workspaceId: 'ws-root', path: '/srv/root', title: 'Root', sessionIds: ['session-root'] },
            { workspaceId: 'ws-child', path: '/srv/root/child', title: 'Child', sessionIds: ['session-child'] },
            { workspaceId: 'ws-deep', path: '/srv/root/child/deep', title: 'Deep', sessionIds: ['session-deep'] },
            { workspaceId: 'ws-sibling', path: '/srv/root/sibling', title: 'Sibling', sessionIds: [] },
          ],
        }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const rows = [
    row('session-root', { updatedAt: 300 }),
    row('session-child', { updatedAt: 200 }),
    row('session-deep', { updatedAt: 100 }),
  ]
  const m = await mounted(t, reader({
    list: async () => rows,
    projectionBatch: async (batch) => new Map(batch.map(entry => [entry.id, { title: `${entry.id} title` }])),
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onAddDirectory: () => {},
    onWorkspaceNewSession: (workspaceId) => { newSessions.push(workspaceId) },
    sessionBrowserView: view,
  }, 'session-child')
  const { pane } = m
  await waitUntil('the official Workspace browse is ready',
    () => props(pane).layout === 'tree' && items(pane).some((item) => item.id === 'workspace:ws-root'))
  assert.match(String(props(pane).subtitle), /All workspaces/u)

  pane.key('\x1bOS')
  await waitUntil('View Options opens with eight rows', () => props(pane).title === 'View Options')
  assert.deepEqual(items(pane).map((item) => item.id), [
    'group:workspace', 'group:tree', 'group:flat',
    'sort:activity', 'sort:updated',
    'archive:hide', 'archive:show', 'archive:only',
  ])
  assert.deepEqual(props(pane).current, ['group:workspace', 'sort:activity', 'archive:hide'])
  // The native group headers are never cursor stops: Down moves from Workspace
  // straight to Tree, and Up returns to Workspace.
  pane.key('\x1b[B')
  await waitUntil('Down skips the Group header and reaches Tree', () => props(pane).selected === 'group:tree')
  pane.key('\x1b[A')
  await waitUntil('Up returns to Workspace without a header stop', () => props(pane).selected === 'group:workspace')
  await chooseMenuItem(pane, 'Tree')
  await waitUntil('Tree applies through the ONE view owner', () => view.groupMode() === 'tree')
  await waitUntil('the Tree projection paints the nested registered Folders',
    () => items(pane).some((item) => item.id === 'workspace:ws-child' && item.depth === 1))
  const treeItems = new Map(items(pane).map((item) => [String(item.id), item]))
  assert.deepEqual(
    ['workspace:ws-root', 'workspace:ws-child', 'workspace:ws-deep', 'workspace:ws-sibling']
      .map((id) => [id, treeItems.get(id)?.depth]),
    [
      ['workspace:ws-root', 0],
      ['workspace:ws-child', 1],
      ['workspace:ws-deep', 2],
      ['workspace:ws-sibling', 1],
    ],
    'the client paints each real ancestor level',
  )
  assert.equal(treeItems.get('session:session-deep')?.depth, 3,
    'a session child of the nested Folder keeps its actual depth')
  assert.match(String(props(pane).subtitle), /Tree/u, 'the Browse subtitle names the non-default grouping')

  pane.key('\x1bOS')
  await waitUntil('View Options reopens', () => props(pane).title === 'View Options')
  sendSelect(pane, 'sort:updated', picker(pane)!.id)
  await waitUntil('the native select only highlights the Sort row',
    () => props(pane).selected === 'sort:updated' && view.sortMode() === 'activity')
  await activateMenuItem(pane, 'Updated')
  await waitUntil('the native Activate applies exactly that one row through the shared owner',
    () => view.sortMode() === 'updated')
  await waitUntil('the Browse subtitle names the non-default order',
    () => String(props(pane).subtitle).includes('Updated'))
  pane.key('\x1bOS')
  await waitUntil('View Options reopens after Sort', () => props(pane).title === 'View Options')
  assert.deepEqual(props(pane).current, ['group:tree', 'sort:updated', 'archive:hide'],
    'the three current values follow the same owner')
  pane.key('\x1b')
  await waitUntil('View closes before the Folder test', () => props(pane).title === 'Sessions')

  // A real Folder selection is actionable while its item is painted. Capture
  // its New token, then withdraw the Folder by switching Flat: the stale item,
  // action token and activate route must all be inert.
  sendSelect(pane, 'workspace:ws-root', picker(pane)!.id)
  await waitUntil('the real Folder is selected', () => props(pane).selected === 'workspace:ws-root')
  const staleNew = pickerActionByBase(pane, 'new-session', BROWSER)
  assert.ok(staleNew, 'the painted official Folder offers its real New session action')
  pane.key('\x1bOS')
  await waitUntil('View Options opens with the Folder selected', () => props(pane).title === 'View Options')
  await chooseMenuItem(pane, 'Flat')
  await waitUntil('Flat applies through the ONE view owner', () => view.groupMode() === 'flat')
  await waitUntil('Flat repaints the same corpus without Folders',
    () => props(pane).layout === 'tree' && !items(pane).some((item) => String(item.id).startsWith('workspace:')))
  assert.deepEqual(items(pane).map((item) => String(item.id)), [
    'session:session-deep',
    'session:session-root',
    'session:session-child',
  ], 'the proven pin leads the whole corpus, then the shared updatedAt order')
  assert.ok(items(pane).every((item) => item.depth === 0), 'Flat rows are root rows, not tree children')
  assert.match(String(props(pane).subtitle), /Flat · Updated/u)
  assert.ok(!String(props(pane).selected ?? '').startsWith('workspace:'),
    'the withdrawn Folder is reconciled out of the typed selection')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'Flat paints no Folder New action')
  sendSelect(pane, 'workspace:ws-root', picker(pane)!.id)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(!String(props(pane).selected ?? '').startsWith('workspace:'),
    'a stale native select for the withdrawn Folder is inert')
  sendActivate(pane, 'workspace:ws-root', picker(pane)!.id)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(!String(props(pane).selected ?? '').startsWith('workspace:'),
    'a stale native activate for the withdrawn Folder is inert')
  sendAction(pane, String(staleNew.id), undefined, picker(pane)!.id)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(newSessions, [], 'a stale Folder action token creates no Session')

  // Restore the real Folder and prove its New action uses the exact id.
  pane.key('\x1bOS')
  await waitUntil('View Options reopens from the reconciled Flat selection',
    () => props(pane).title === 'View Options')
  await chooseMenuItem(pane, 'Tree')
  await waitUntil('Tree restores the real Folder item', () => view.groupMode() === 'tree'
    && items(pane).some(item => item.id === 'workspace:ws-root'))
  sendSelect(pane, 'workspace:ws-root', picker(pane)!.id)
  await waitUntil('the restored Folder is selected', () => props(pane).selected === 'workspace:ws-root')
  sendPickerAction(pane, 'new-session', BROWSER)
  await waitUntil('the restored Folder creates through its exact id', () => newSessions.length === 1)
  assert.deepEqual(newSessions, ['ws-root'])
  assert.equal(m.fatals.length, 0)
})

test('an open Folder Actions page retires when Only turns known-empty', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const newSessions: string[] = []
  const usedDirectories: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onUseDirectory: (workspaceId) => { usedDirectories.push(workspaceId) },
      onWorkspaceNewSession: (workspaceId) => { newSessions.push(workspaceId) },
      sessionBrowserView: view,
    }, null)
  const { pane } = m
  const workspace = {
    revision: 2,
    state: 'ready' as const,
    facts: [{
      workspaceId: ARCHIVE_WORKSPACE,
      path: '/srv/archive',
      title: 'Archive',
      sessionIds: ['session-archived'],
    }],
    archivedSessionIds: new Set(['session-archived']),
    pinnedSessionIds: [],
    baselineProven: true,
    answerEligibility: undefined,
  }
  m.publishSnapshot({
    listState: 'ready',
    rows: [{ ...row('session-archived'), archive: 'archived' as const }],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 2,
    archiveFilter: 'only',
    workspace,
  })
  await waitUntil('the sessionless Only tree lists the real Folder',
    () => items(pane).some((item) => item.id === `workspace:${ARCHIVE_WORKSPACE}`))
  sendSelect(pane, `workspace:${ARCHIVE_WORKSPACE}`, picker(pane)!.id)
  await waitUntil('the legal Folder New primary is painted',
    () => pickerActionByBase(pane, 'new-session', BROWSER) !== undefined)
  sendPickerAction(pane, 'actions', BROWSER)
  await waitUntil('the Folder Actions page opens', () => props(pane).title === 'Folder Actions')
  assert.ok(items(pane).some((item) => item.id === 'action:use-directory'),
    'the captured sessionless Folder offers its legal Use directory secondary')

  // The last archived row disappears from the SAME root facts (external
  // Unarchive): Only becomes known-empty. The already-open Folder page must
  // retire to Browse and the captured target must never dispatch.
  m.publishSnapshot({
    listState: 'ready',
    rows: [{ ...row('session-archived'), archive: 'current' as const }],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 3,
    archiveFilter: 'only',
    workspace: { ...workspace, revision: 3, archivedSessionIds: new Set<string>() },
  })
  await waitUntil('the stale Folder Actions page retires to Browse',
    () => props(pane).title === 'Sessions')
  assert.deepEqual(items(pane), [], 'the Only known-empty Browse exposes no hidden target')
  assert.equal(pickerActionByBase(pane, 'new-session', BROWSER), undefined,
    'the retired Folder page exposes no New target')
  assert.equal(pickerActionByBase(pane, 'use-directory', BROWSER), undefined,
    'the retired Folder page exposes no Use directory target')
  assert.ok(pickerActionByBase(pane, 'actions', BROWSER),
    'the legal no-target Actions entry stays reachable')
  assert.deepEqual(newSessions, [], 'no captured New target dispatched after the transition')
  assert.deepEqual(usedDirectories, [], 'no captured Use directory target dispatched after the transition')
  assert.equal(m.fatals.length, 0)
})

test('an open Session Actions page retires when its captured Session leaves the visible set', async (t) => {
  const m = await mounted(t)
  const { pane } = m
  await waitUntil('the Session rows are listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the non-current Session is selected', () => props(pane).selected === 'session:session-other')
  await openActions(pane)
  assert.equal(props(pane).title, 'Session Actions')

  // The captured A disappears from the accepted roster; the ordinary Browse
  // selection re-anchors on the surviving current Session.
  m.publishSnapshot({
    listState: 'ready',
    rows: [row('session-current', { live: true })],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 2,
  })
  await waitUntil('the captured Session page retires to Browse', () => props(pane).title === 'Sessions')
  assert.equal(props(pane).selected, 'session:session-current', 'Browse re-anchors on the survivor')

  // A returns later. The stale page must not come back and open Details for
  // the replacement selection B.
  m.publishSnapshot({
    listState: 'ready',
    rows: [row('session-current', { live: true }), row('session-other')],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 3,
  })
  await waitUntil('the restored A is listed again', () => items(pane).some((item) => item.id === 'session:session-other'))
  assert.equal(props(pane).title, 'Sessions', 'the retired page never reopens on A reappearance')
  assert.equal(props(pane).selected, 'session:session-current', 'the replacement selection B stayed selected')
  assert.equal(details(pane), undefined, 'no implicit Details reading of B was opened')
})

test('a pending Unarchive refuses the menu re-entry and releases only at settlement', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const calls: string[] = []
  const pending: Array<(outcome: import('../../src/app/command/session-archive-action.ts').SessionArchiveActionOutcome) => void> = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onUnarchiveSession: (sessionId) => {
        calls.push(sessionId)
        return new Promise(resolve => { pending.push(resolve) })
      },
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the archived row is visible under Only', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  sendSelect(pane, 'session:session-archived', picker(pane)!.id)
  await waitUntil('the archived row is selected', () => props(pane).selected === 'session:session-archived')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'unarchive'])
  // Walk the real footer ring to Unarchive and activate it by keyboard.
  pane.key('\t')
  pane.key('\u001b[C')
  pane.key('\u001b[C')
  pane.key('\r')
  await waitUntil('the primary Unarchive is the ONE dispatch', () => calls.length === 1
    && pickerActionByBase(pane, 'unarchive', BROWSER) === undefined)

  await openActions(pane)
  await chooseMenuItem(pane, 'Unarchive')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1, 'the menu cannot dispatch while the primary is pending')
  assert.equal(props(pane).title, 'Session Actions', 'the pending operation keeps its page')

  pending[0]!({ kind: 'unarchived', notice: 'Session unarchived' })
  await waitUntil('the settlement is stated truthfully', () => sheetText(pane, 'dock').includes('Session unarchived'))
  pane.key('\x1b')
  await waitUntil('the settled page closes normally', () => props(pane).title === 'Sessions')
  await waitUntil('the settled primary is legal again', () => pickerActionByBase(pane, 'unarchive', BROWSER) !== undefined)

  await openActions(pane)
  await chooseMenuItem(pane, 'Unarchive')
  await waitUntil('the legal follow-up dispatches once', () => calls.length === 2)
  pane.key('\x1b')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(props(pane).title, 'Session Actions', 'Back/Esc cannot clear a busy page')
  pending[1]!({ kind: 'unarchived', notice: 'Session unarchived' })
  await waitUntil('the second settlement closes the page', () => props(pane).title === 'Sessions')
})

test('a retired Actions page still delivers the in-flight archive terminal notice once', async (t) => {
  const pending: Array<(outcome: import('../../src/app/command/session-archive-action.ts').SessionArchiveActionOutcome) => void> = []
  const m = await mounted(t, undefined, false, 'ready', {}, { sessionBrowser: true }, undefined, {
    onArchiveSession: async () => new Promise(resolve => { pending.push(resolve) }),
  })
  const { pane } = m
  const selectOther = async (): Promise<void> => {
    await waitUntil('the sibling Session is listed', () => items(pane).some(item => item.id === 'session:session-other'))
    sendSelect(pane, 'session:session-other', picker(pane)!.id)
    await waitUntil('the sibling Session is selected', () => props(pane).selected === 'session:session-other')
  }
  const openArchive = async (): Promise<void> => {
    const expected = pending.length + 1
    await openActions(pane)
    await chooseMenuItem(pane, 'Archive session')
    await waitUntil('the archive is in flight', () => pending.length === expected)
  }
  const removeOther = async (listRevision: number): Promise<void> => {
    m.publishSnapshot({
      listState: 'ready',
      rows: [row('session-current', { live: true })],
      query: '',
      resumePending: false,
      searchState: 'idle',
      searchResults: [],
      hasMore: false,
      listRevision,
    })
    await waitUntil('the captured page retires and Browse re-anchors', () =>
      props(pane).title === 'Sessions' && props(pane).selected === 'session:session-current')
  }

  await selectOther()
  await openArchive()
  await removeOther(2)
  pending[0]!({ kind: 'archived', stopRequested: false, notice: 'Session archived' })
  await waitUntil('the terminal success result is still stated', () => sheetText(pane, 'dock').includes('Session archived'))
  assert.equal(props(pane).title, 'Sessions', 'the terminal notice never reopens the retired page')
  assert.equal(props(pane).selected, 'session:session-current', 'the successor selection stays untouched')

  // A typed active refusal after the page retired must not reopen the danger
  // confirmation for the gone target.
  m.publishSnapshot({
    listState: 'ready',
    rows: [row('session-current', { live: true }), row('session-other')],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 3,
  })
  await selectOther()
  await openArchive()
  await removeOther(4)
  const stopNoticeBefore = sheetText(pane, 'dock')
  pending[1]!({ kind: 'needs-confirmation', activity: [{ kind: 'turn' }] })
  await waitUntil('the terminal refusal is stated once', () =>
    sheetText(pane, 'dock').includes('Not archived · Session is still active'))
  assert.equal(confirmOverlay(pane), undefined, 'a retired page never reopens the danger confirmation')
  assert.equal(props(pane).title, 'Sessions')
  assert.notEqual(sheetText(pane, 'dock'), stopNoticeBefore)
})

test('an archived actual-current TSP row keeps Unarchive and never closes as Return', async (t) => {
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onUnarchiveSession: async () => ({ kind: 'stale' }),
    })
  const { pane } = m
  m.publishSnapshot({
    listState: 'ready',
    rows: [{ ...row('session-current'), archive: 'archived' as const }],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 2,
    archiveFilter: 'only',
    workspace: {
      revision: 2,
      state: 'ready',
      facts: [{ workspaceId: ARCHIVE_WORKSPACE, path: '/srv/archive', title: 'Archive', sessionIds: ['session-current'] }],
      archivedSessionIds: new Set(['session-current']),
      pinnedSessionIds: [],
      baselineProven: true,
      answerEligibility: undefined,
    },
  })
  await waitUntil('the archived current row is listed', () =>
    items(pane).some((item) => item.id === 'session:session-current'))
  sendSelect(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('the archived current row is selected', () => props(pane).selected === 'session:session-current')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'unarchive'],
    'the archived current row keeps the existing Unarchive primary, never a Return primary')
  sendActivate(pane, 'session:session-current', picker(pane)!.id)
  await waitUntil('the archived current activation states the archive refusal', () =>
    sheetText(pane, 'dock').includes('Session archived — resolve or unarchive'))
  assert.ok(picker(pane) !== undefined, 'the Browser stays open; it never closes as a current Return')
  assert.deepEqual(m.resumeIntents, [], 'no Resume intent is emitted for the archived current row')
})

test('an archived row keeps the Archived prefix and offers no Resume/Archive', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('show')
  const archiveCalls: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onCopySessionId: async () => true,
      onArchiveSession: async (sessionId) => { archiveCalls.push(sessionId); return { kind: 'stale' } },
      onUnarchiveSession: async () => ({ kind: 'stale' }),
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the archived row is visible under Show', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  const archivedRow = items(pane).find((item) => item.id === 'session:session-archived')!
  assert.ok(String(archivedRow.label).startsWith('Archived · '),
    `the archived identity is the existing label prefix: ${String(archivedRow.label)}`)
  assert.ok(!String(archivedRow.label).includes('[Archived]'), 'no new badge capability is used')
  sendSelect(pane, 'session:session-archived', picker(pane)!.id)
  await waitUntil('the archived row is selected', () => props(pane).selected === 'session:session-archived')
  assert.deepEqual(footerBases(pane), ['close', 'actions', 'unarchive'],
    'the ONE primary is Unarchive; no disabled Resume placeholder exists')
  await openActions(pane)
  assert.equal(items(pane).some((item) => item.id === 'action:archive'), false)
  assert.ok(items(pane).some((item) => item.id === 'action:unarchive'))
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to the archived row', () => props(pane).selected === 'session:session-archived')
  const frames = pane.frameCount()
  pane.key('\r')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(m.resumeIntents, [], 'Enter on an archived row never emits a Resume intent')
  assert.deepEqual(archiveCalls, [], 'Enter on an archived row dispatches no archive')
  assert.ok(pane.frameCount() >= frames)
  await waitUntil('the refusal is stated truthfully', () => sheetText(pane, 'dock').includes('Session archived'))
})

function unknownArchiveFacts(): SessionWorkspaceFactsPort {
  return {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
}

test('an unprovable archive view never offers or dispatches Resume', async (t) => {
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    unknownArchiveFacts(), { onAddDirectory: () => {} })
  const { pane } = m
  await waitUntil('the rows are listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the Session row is selected', () => props(pane).selected === 'session:session-other')
  assert.deepEqual(footerBases(pane), ['close', 'actions'],
    'no Resume primary is painted when the archive fact is unknown')
  pane.key('\r')
  await waitUntil('the unknown admission is stated truthfully',
    () => sheetText(pane, 'dock').includes('Archive unavailable — Session archive state is unknown'))
  assert.deepEqual(m.resumeIntents, [], 'Enter dispatches no Resume intent under an unknown archive view')
})

test('the danger confirmation defaults to Cancel, dispatches ONE stop and withholds an unpaintable commit', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('show')
  const archiveCalls: Array<{ readonly sessionId: string; readonly viewRevision: number }> = []
  const stopCalls: Array<{ readonly sessionId: string; readonly viewRevision: number }> = []
  let roster = archiveRows()
  const m = await mounted(t, reader({
    list: async () => roster,
    projectionBatch: async (rows) => new Map(rows.map((entry) => [entry.id, {
      title: `${entry.id} title`,
      preset: 'reviewer',
    }])),
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  }), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onCopySessionId: async () => true,
      onArchiveSession: async (sessionId, viewRevision) => {
        archiveCalls.push({ sessionId, viewRevision })
        return {
          kind: 'needs-confirmation',
          activity: [
            { kind: 'turn' },
            { kind: 'subagent', items: [{ id: 'child-a' }, { id: 'child-b' }] },
            { kind: 'job', items: [{ id: 'job-a' }] },
          ] as const,
        }
      },
      onConfirmArchiveStop: async (sessionId, viewRevision) => {
        stopCalls.push({ sessionId, viewRevision })
        return { kind: 'archived', stopRequested: true, notice: 'Archived · Stop requested' }
      },
      onUnarchiveSession: async () => ({ kind: 'stale' }),
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the ordinary row is listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the Session row is selected', () => props(pane).selected === 'session:session-other')

  const openConfirm = async (): Promise<void> => {
    await openActions(pane)
    await chooseMenuItem(pane, 'Archive session')
    await waitUntil('the typed active refusal opens the danger page', () => confirmOverlay(pane) !== undefined)
  }
  await openConfirm()
  assert.deepEqual(archiveCalls, [{ sessionId: 'session-other', viewRevision: 1 }],
    'the archive gesture carries the painted target and view revision exactly once')
  const text = confirmPageText(pane)
  assert.match(text, /Target: session-other title · session-other/u, 'the exact target is readable')
  assert.match(text, /Host reports: Running turn · 2 active subagents · Running job/u,
    'the real Host activity families are readable together')
  assert.match(text, /Queued input may be discarded/u, 'the queued-input risk is readable')
  assert.match(text, /Session history will be retained/u, 'the retained-history fact is readable')
  assert.ok(confirmCancelNode(pane) !== undefined && confirmStopNode(pane) !== undefined,
    'both decisions are real painted controls')
  assert.match(sheetText(pane, BROWSER), /Cancel \[Enter\]/u, 'Cancel is the default focus')

  // Default Enter = Cancel, zero stop dispatch.
  pane.key('\r')
  await waitUntil('default Cancel returns to the Actions page with zero stop',
    () => stopCalls.length === 0 && props(pane).title === 'Session Actions')
  // Escape/Back from the danger page dispatches nothing either.
  await chooseMenuItem(pane, 'Archive session')
  await waitUntil('the danger page opens again', () => confirmOverlay(pane) !== undefined)
  pane.key('\x1b')
  await waitUntil('Escape returns to the Actions page with zero stop',
    () => stopCalls.length === 0 && props(pane).title === 'Session Actions')
  pane.key('\x1b')
  await waitUntil('the Actions page Back returns to Browse', () => props(pane).title === 'Sessions')

  // The explicit Stop & Archive is ONE `stopActivity` dispatch for the SAME target.
  await openConfirm()
  pane.key('\t')
  await waitUntil('Tab focuses Stop & Archive', () => sheetText(pane, BROWSER).includes('Stop & Archive [Enter]'))
  pane.key('\r')
  await waitUntil('explicit Stop dispatches exactly one stop', () => stopCalls.length === 1)
  assert.deepEqual(stopCalls[0], { sessionId: 'session-other', viewRevision: 1 })
  await waitUntil('the stop outcome returns to Browse', () => props(pane).title === 'Sessions')
  await waitUntil('the stop notice is truthful', () => sheetText(pane, 'dock').includes('Archived · Stop requested'))
  assert.equal(stopCalls.length, 1, 'no second stop is dispatched after the page closed')

  // The commit is withheld when the exact decision can no longer be painted:
  // the AUTHORITATIVE roster drops the target while the danger page is open.
  await openConfirm()
  const stopNode = confirmStopNode(pane)
  assert.ok(stopNode !== undefined)
  roster = [archiveRows()[0]!]
  m.owner.refresh()
  await waitUntil('the authoritative roster drops the target and the commit control',
    () => confirmStopNode(pane) === undefined
      && confirmPageText(pane).includes('no longer in this view'))
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: stopNode!.id, act: 'session-browser-confirm-stop' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(stopCalls.length, 1, 'an unpainted commit control can never dispatch')

  // A returns before Cancel through the SAME accepted snapshot input. The
  // parent Actions target was retired when A left; A's reappearance must not
  // revive the old Stop or Actions page.
  m.publishSnapshot({
    listState: 'ready',
    rows: archiveRows(),
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 3,
    archiveFilter: 'show',
    workspace: {
      revision: 1, state: 'ready',
      facts: [{ workspaceId: ARCHIVE_WORKSPACE, path: '/srv/archive', title: 'Archive', sessionIds: ['session-current', 'session-other', 'session-archived'] }],
      archivedSessionIds: new Set(['session-archived']), pinnedSessionIds: [], baselineProven: true, answerEligibility: undefined,
    },
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(confirmStopNode(pane), undefined, 'the old Stop never reappears after A returns')
  pane.event({ ev: 'action', sf: pane.frames().at(-1)!.sf, id: stopNode!.id, act: 'session-browser-confirm-stop' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(stopCalls.length, 1, 'the stale Stop click stays inert after A returns')
  pane.key('\x1b')
  await waitUntil('Cancel leaves the retired parent absent and returns to Browse',
    () => props(pane).title === 'Sessions')
  assert.equal(props(pane).selected, 'session:session-current', 'the replacement selection B is unchanged')
  assert.ok(items(pane).some((item) => item.id === 'session:session-other'), 'A is listed again in Browse')
  assert.equal(details(pane), undefined, 'the old Actions page cannot open Details for B')
  assert.equal(m.fatals.length, 0)
})

test('a stale archive result and a stale footer token dispatch nothing and report truthfully', async (t) => {
  const view = new SessionBrowserViewOwner()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      onArchiveSession: async () => ({ kind: 'stale' }),
      onUnarchiveSession: async () => ({ kind: 'stale' }),
      onCopySessionId: async () => true,
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('the ordinary rows are listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the Session row is selected', () => props(pane).selected === 'session:session-other')

  // A stale painted footer token belongs to an older frame: zero dispatch.
  const resumeToken = String(pickerActionByBase(pane, 'resume', BROWSER)!.id)
  m.publishSnapshot({
    listState: 'ready',
    rows: archiveRows(),
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 2,
    archiveFilter: 'hide',
    workspace: {
      revision: 1, state: 'ready',
      facts: [{ workspaceId: ARCHIVE_WORKSPACE, path: '/srv/archive', title: 'Archive', sessionIds: ['session-current', 'session-other', 'session-archived'] }],
      archivedSessionIds: new Set(['session-archived']), pinnedSessionIds: [], baselineProven: true, answerEligibility: undefined,
    },
  })
  await waitUntil('the newer frame repaints the same selection', () => props(pane).selected === 'session:session-other')
  const surface = pane.frames().at(-1)!.sf
  pane.event({ ev: 'action', sf: surface, id: picker(pane)!.id, act: resumeToken })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(m.resumeIntents, [], 'a stale resume#revision token dispatches nothing')
  const freshToken = String(pickerActionByBase(pane, 'resume', BROWSER)!.id)
  assert.notEqual(freshToken, resumeToken)
  sendAction(pane, freshToken, undefined, picker(pane)!.id)
  await waitUntil('the current painted token dispatches once', () => m.resumeIntents.length === 1)

  // A stale Actions page visit can never commit into the newer visit.
  await openActions(pane)
  const oldMenuPicker = picker(pane)!.id
  pane.key('\x1b')
  await waitUntil('the first Actions visit closes', () => props(pane).title === 'Sessions')
  await openActions(pane)
  const before = pane.frameCount()
  pane.event({ ev: 'activate', sf: surface, id: oldMenuPicker, item: 'action:archive' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(pane.frameCount() >= before)
  assert.equal(props(pane).title, 'Session Actions', 'a retired menu identity cannot leave the new visit')
  assert.equal(pickerProps(pane, BROWSER).selected, 'action:details',
    'a retired menu identity cannot change the new visit highlight')

  // A stale archive result reports truthfully and dispatches no second write.
  await chooseMenuItem(pane, 'Archive session')
  await waitUntil('the stale archive result returns to Browse', () => props(pane).title === 'Sessions')
  await waitUntil('the stale result is reported truthfully',
    () => sheetText(pane, 'dock').includes('Archive unavailable — view changed'))
  assert.equal(m.fatals.length, 0)
})

test('Only keeps a real archived row instead of forcing the empty corpus over it', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    archiveWorkspaceFacts(), {
      onAddDirectory: () => {},
      sessionBrowserView: view,
    })
  const { pane } = m
  await waitUntil('Only lists the real archived Session', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  assert.equal(props(pane).layout, 'tree')
  assert.ok(items(pane).some((item) => String(item.label).startsWith('Archived · ')),
    'the archived row keeps its shared marker')
  assert.ok(items(pane).length > 0, 'a non-empty archived corpus is never replaced by the empty text')
})

test('Only keeps a folded non-empty archived Workspace expandable instead of claiming an empty corpus', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'baseline',
          archivedSessionIds: ['session-archived'],
          pinnedSessionIds: [] as const,
          items: [
            { workspaceId: 'ws-current', path: '/srv/current', title: 'Current Project', sessionIds: ['session-current', 'session-other'] },
            { workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['session-archived'] },
          ],
        }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onAddDirectory: () => {},
    sessionBrowserView: view,
  })
  const { pane } = m
  await waitUntil('Only paints both official Folders', () =>
    items(pane).some((item) => item.id === 'workspace:ws-other'))
  // The Picker's `empty` prop is a fallback label, not a rendered fact: the
  // painted sheet must not claim the archive corpus is empty while the Folder
  // items really exist.
  assert.ok(!sheetText(pane, BROWSER).includes('No archived sessions'))
  assert.ok(items(pane).length > 0, 'the real Folder corpus is never replaced by an empty state')
  assert.ok(!items(pane).some((item) => item.id === 'session:session-archived'),
    'the archived row starts folded')
  sendSelect(pane, 'workspace:ws-other', picker(pane)!.id)
  await waitUntil('the folded Folder is selected', () => props(pane).selected === 'workspace:ws-other')
  pane.key('\x1b[C')
  await waitUntil('Right expands the folded Folder', () =>
    items(pane).some((item) => item.id === 'session:session-archived'))
  assert.ok(items(pane).some((item) => String(item.label).startsWith('Archived · ')),
    'the revealed row keeps the archived marker')
})

test('the native Rename editor edits the exact title and Save dispatches one typed title write', async (t) => {
  const calls: Array<{ readonly target: import('../../src/app/command/session-archive-action.ts').SessionRenameTarget; readonly title: string }> = []
  let admittedTarget: import('../../src/app/command/session-archive-action.ts').SessionRenameTarget | undefined
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-rename', path: '/srv/rename', title: 'Rename', sessionIds: ['session-current', 'session-rename'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
    openInspector: (sessionId) => ({
      read: async () => ({
        kind: 'ready',
        data: {
          sessionId,
          asOfSeq: 0,
          titleKnown: true,
          title: sessionId === 'session-rename' ? 'Other title' : 'Current title',
        },
      }),
      dispose: () => {},
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [
      row('session-current', { live: true, title: 'Current title', formatStatus: 'current' }),
      row('session-rename', { title: 'Other title', formatStatus: 'current' }),
    ],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onCopySessionId: async () => true,
    onRenameSession: async (_intent, title) => {
      assert.ok(admittedTarget)
      calls.push({ target: admittedTarget, title })
      return { kind: 'renamed', title, notice: 'Session renamed' }
    },
    onRenameAdmission: target => {
      admittedTarget = target
      return { kind: 'editable', intent: { kind: 'selected-session-rename-intent' } }
    },
  })
  const { pane } = m
  await waitUntil('the rename row is listed', () => items(pane).some(item => item.id === 'session:session-rename'))
  sendSelect(pane, 'session:session-rename', picker(pane)!.id)
  await waitUntil('the rename row is selected', () => props(pane).selected === 'session:session-rename')
  await waitUntil('the exact title is proved before Rename', () => m.latestInspector()?.state === 'ready')
  await openActions(pane)
  assert.ok(items(pane).some(item => item.label === 'Rename session [R]'), JSON.stringify(items(pane).map(item => item.label)))
  await chooseMenuItem(pane, 'Rename session [R]')
  await waitUntil('the native Rename editor is painted', () => renameInput(pane) !== undefined)
  assert.equal(renameValue(pane), 'Other title', 'the raw durable title is prefilled in the native field')
  const attached = renameInput(pane)!.p.buttons as Array<{ act: string; text: string }>
  assert.deepEqual(attached.map(button => button.text), ['Cancel', 'Save'],
    'the field carries its own explicit Cancel/Save buttons')
  assert.match(String(attached[1]!.act), /^rename-save#\d+$/u, 'Save carries the page revision token')
  // The client's real native edit: append at the caret.
  sendRenameEdit(pane, 'Other title'.length, 'Other title'.length, ' updated')
  await waitUntil('the native edit updates the same raw buffer', () => renameValue(pane) === 'Other title updated')
  // The editor has NO footer: an application-delivered Tab must not move the
  // edit seat into a nonexistent footer (where key edits would vanish). The
  // observation is BETWEEN the two gestures: a Tab followed by a real key edit
  // must land in the same raw buffer — on the retired footer route the first
  // Tab entered the dead footer and this edit would never arrive. Only then
  // does Shift+Tab and Enter prove the surviving edit/commit path.
  pane.key('\t')
  pane.input.type('!')
  await waitUntil('a key edit right after Tab lands in the same raw buffer', () =>
    renameInput(pane) !== undefined && renameValue(pane) === 'Other title updated!')
  pane.key('\x1b[Z')
  pane.key('\r')
  await waitUntil('Enter after Shift+Tab commits through the same Save route', () =>
    renameInput(pane) === undefined && picker(pane) !== undefined)
  assert.deepEqual(calls, [{
    target: { sessionId: 'session-rename', viewRevision: 1, formatStatus: 'current', origin: 'list' },
    title: 'Other title updated!',
  }], 'Save dispatches one exact-target title write')
  assert.equal(String(items(pane).find(item => item.id === 'session:session-rename')?.label), 'Other title',
    'the row title is not optimistically rewritten; the authoritative refresh owns it')
})

test('a modal seat taken during the Rename busy repaint suppresses the TSP Save', async (t) => {
  let mountedResult: Awaited<ReturnType<typeof mounted>> | undefined
  let liveSeatAtDispatch: boolean | undefined
  let approval: Promise<unknown> | undefined
  const calls: string[] = []
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-seat', path: '/srv/seat', title: 'Seat', sessionIds: ['session-current', 'session-seat'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
    openInspector: (sessionId) => ({
      read: async () => ({
        kind: 'ready',
        data: {
          sessionId,
          asOfSeq: 0,
          titleKnown: true,
          title: sessionId === 'session-seat' ? 'Seat title' : 'Current',
        },
      }),
      dispose: () => {},
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [
      row('session-current', { live: true, title: 'Current', formatStatus: 'current' }),
      row('session-seat', { title: 'Seat title', formatStatus: 'current' }),
    ],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onRenameSession: async (_intent, title, liveSeat) => {
      approval = mountedResult!.renderer.interaction.showApprovalPrompt({ toolName: 'bash' }, true)
      liveSeatAtDispatch = liveSeat?.()
      calls.push(title)
      return liveSeatAtDispatch === true
        ? { kind: 'renamed', title, notice: 'Session renamed' }
        : { kind: 'stale' }
    },
    onRenameAdmission: () => ({ kind: 'editable', intent: { kind: 'selected-session-rename-intent' } }),
  })
  mountedResult = m
  const { pane } = m
  await waitUntil('the Rename row is listed', () => items(pane).some(item => item.id === 'session:session-seat'))
  sendSelect(pane, 'session:session-seat', picker(pane)!.id)
  await waitUntil('the Rename row is selected', () => props(pane).selected === 'session:session-seat')
  await waitUntil('the exact title is proved before Rename', () => m.latestInspector()?.state === 'ready')
  await openActions(pane)
  await chooseMenuItem(pane, 'Rename session [R]')
  await waitUntil('the Rename editor opens', () => renameInput(pane) !== undefined)
  sendRenameEdit(pane, 'Seat title'.length, 'Seat title'.length, ' updated')
  await waitUntil('the raw Rename edit is painted', () => renameValue(pane) === 'Seat title updated')
  // The keyboard Enter commits the SAME Save route as the attached button.
  pane.key('\r')
  await waitUntil('the modal takes the seat during the busy repaint', () => approval !== undefined)
  await waitUntil('the modal overlay is painted', () => layerNodes(pane, 'modal-').some(node => node.k === 'overlay'))
  assert.equal(liveSeatAtDispatch, false, 'the TSP live seat is already gone at the callback cut')
  pane.key('y')
  await approval
  await waitUntil('the Browser returns after the modal', () => picker(pane) !== undefined)
  assert.deepEqual(calls, ['Seat title updated'], 'the raw Save reached the callback once')
  assert.equal(String(items(pane).find(item => item.id === 'session:session-seat')?.label), 'Seat title',
    'the suppressed Save never optimistically rewrites the row')
})
test('the native Rename entry on a cold target stays an Open-required notice with no editor', async (t) => {
  let dispatched = 0
  const facts: SessionWorkspaceFactsPort = {
    observeActivity: () => inertActivityObservation(),
    readActivity: async () => [],
    followWorkspaces: (signal) => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() {
        yield { type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [] as const, items: [
          { workspaceId: 'ws-cold', path: '/srv/cold', title: 'Cold', sessionIds: ['session-current', 'session-cold'] },
        ] }
        if (signal?.aborted === true) return
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }),
  }
  const m = await mounted(t, reader({
    list: async () => [
      row('session-current', { live: true, title: 'Current', formatStatus: 'current' }),
      row('session-cold', { title: 'Cold', formatStatus: 'current' }),
    ],
  }), false, 'ready', {}, { sessionBrowser: true }, facts, {
    onRenameSession: async () => { dispatched += 1; return { kind: 'renamed', title: 'x', notice: 'Session renamed' } },
    onRenameAdmission: () => ({ kind: 'open-required', notice: 'Open this session before renaming (Direct mode)' }),
  })
  const { pane } = m
  await waitUntil('the cold row is listed', () => items(pane).some(item => item.id === 'session:session-cold'))
  sendSelect(pane, 'session:session-cold', picker(pane)!.id)
  await waitUntil('the cold row is selected', () => props(pane).selected === 'session:session-cold')
  await openActions(pane)
  await chooseMenuItem(pane, 'Rename session [R]')
  await waitUntil('the editor is not painted', () => String(props(pane).title) !== 'Rename session')
  assert.equal(dispatched, 0, 'the cold entry dispatches no title write')
})

test('the native Actions page commits Fork through Select/f/Enter and preserves the Browse context', async (t) => {
  const forks: Array<{ readonly target: SessionForkTarget; readonly live: boolean }> = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, archiveWorkspaceFacts(), {
    onAddDirectory: () => {},
    onCopySessionId: async () => true,
    onArchiveSession: async () => ({ kind: 'stale' }),
    sessionBrowserView: new SessionBrowserViewOwner(),
    onForkSession: async (target, liveAdmission) => {
      forks.push({ target, live: liveAdmission?.() === true })
      return { kind: 'forked', sessionId: 'session-fork-child', notice: 'Forked · session-fork-child' }
    },
  })
  const { pane } = m
  await waitUntil('the ordinary row is listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the ordinary row is selected', () => props(pane).selected === 'session:session-other')
  await openActions(pane)
  const forkItem = items(pane).find((item) => item.label === 'Fork session [F]')
  assert.ok(forkItem, JSON.stringify(items(pane).map((item) => item.label)))

  // `select` only highlights; it is never the business commit.
  const highlightedAt = pane.frameCount()
  sendSelect(pane, String(forkItem!.id), picker(pane)!.id)
  await waitUntil('the Fork item is highlighted', () =>
    pane.frameCount() > highlightedAt && props(pane).selected === String(forkItem!.id))
  assert.equal(forks.length, 0, 'select dispatches nothing')

  // The page-local `f` shortcut commits the SAME painted target once.
  pane.key('f')
  await waitUntil('f commits exactly one Fork', () => forks.length === 1)
  assert.deepEqual(forks[0]!.target, { sessionId: 'session-other', viewRevision: 1, origin: 'list' })
  assert.equal(forks[0]!.live, true)
  await waitUntil('the Fork outcome returns to Browse', () => props(pane).title === 'Sessions')
  await waitUntil('the canonical child id is visible', () => sheetText(pane, 'dock').includes('Forked · session-fork-child'))
  assert.equal(props(pane).selected, 'session:session-other', 'the original typed selection is preserved')

  // The explicit Select path is the same semantic commit (Enter/Select parity).
  await openActions(pane)
  await chooseMenuItem(pane, 'Fork session [F]')
  await waitUntil('explicit Select commits the same Fork action', () => forks.length === 2)
  assert.deepEqual(forks[1]!.target, { sessionId: 'session-other', viewRevision: 1, origin: 'list' })

  // Back dispatches nothing and restores the same Browse selection.
  await openActions(pane)
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to Browse', () => props(pane).title === 'Sessions')
  assert.equal(forks.length, 2, 'Back dispatches no child publication')
  assert.equal(props(pane).selected, 'session:session-other')
})

test('a TSP Fork rejection after its page is retired does not notify the successor', async (t) => {
  let rejectFork!: (error: Error) => void
  let starts = 0
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, archiveWorkspaceFacts(), {
    onAddDirectory: () => {},
    onCopySessionId: async () => true,
    onArchiveSession: async () => ({ kind: 'stale' }),
    sessionBrowserView: new SessionBrowserViewOwner(),
    onForkSession: () => {
      starts += 1
      return new Promise((_, reject) => { rejectFork = reject })
    },
  })
  const { pane } = m
  await waitUntil('the ordinary row is listed', () => items(pane).some((item) => item.id === 'session:session-other'))
  sendSelect(pane, 'session:session-other', picker(pane)!.id)
  await waitUntil('the ordinary row is selected', () => props(pane).selected === 'session:session-other')
  await openActions(pane)
  await chooseMenuItem(pane, 'Fork session [F]')
  await waitUntil('the Fork sink is pending', () => starts === 1)
  assert.ok(!sheetText(pane, 'dock').includes('Forked'), 'the pending Fork has no result notice yet')

  // The target disappears while the Host sink is still pending: the presenter
  // retires the old page first, then that old promise rejects.
  m.publishSnapshot({
    listState: 'ready',
    rows: [row('session-current', { live: true })],
    query: '',
    resumePending: false,
    searchState: 'idle',
    searchResults: [],
    hasMore: false,
    listRevision: 2,
    workspace: {
      revision: 2,
      state: 'ready',
      facts: [{
        workspaceId: ARCHIVE_WORKSPACE,
        path: '/srv/archive',
        title: 'Archive',
        sessionIds: ['session-current'],
      }],
      archivedSessionIds: new Set(['session-archived']),
      pinnedSessionIds: [],
      baselineProven: true,
      answerEligibility: undefined,
    },
  })
  await waitUntil('the old Actions page retires', () => props(pane).title === 'Sessions')
  const frames = pane.frameCount()
  rejectFork(new Error('cold selected TSP preflight failed'))
  // One event-loop turn flushes the wrapper's rejection and the presenter's
  // terminal handler. The NEW handler performs no successor repaint.
  await new Promise(resolve => setTimeout(resolve, 0))
  const dock = sheetText(pane, 'dock')
  assert.ok(!dock.includes('cold selected TSP preflight failed'),
    'the old Fork rejection never enters the successor Dock notice')
  assert.ok(!dock.includes('Fork unavailable'),
    'the old rejection is not misreported as a new stale attempt')
  assert.equal(pane.frameCount(), frames, 'the old Fork rejection does not repaint the successor')
  assert.equal(m.fatals.length, 0)
})

// ── SB-5: the native Folder Actions page, Rename, Remove and repeat Move ────

/** The shared owner's raw-order anchor rule, reproduced ONLY as this harness's
 *  `workspaceMoveAnchor` probe over the case's live order. */
/** Both raw-order probes of the real owner, derived from ONE order. */
function folderProbes(order: readonly string[]) {
  const anchor = folderAnchorProbe(order)
  return {
    workspaceMoveAnchor: anchor,
    workspaceOrderPosition: (target: { readonly workspaceId: string }) => anchor.position(target),
  }
}

function folderAnchorProbe(order: readonly string[]) {
  const probe = (target: { readonly workspaceId: string }, direction: 'up' | 'down') => {
    const index = order.indexOf(target.workspaceId)
    if (index < 0) return undefined
    if (direction === 'up') {
      if (index === 0) return undefined
      return { beforeWorkspaceId: order[index - 1]!, crossesWorkspaceId: order[index - 1]!, hostPosition: index + 1, hostCount: order.length }
    }
    if (index === order.length - 1) return undefined
    return { beforeWorkspaceId: order[index + 2], crossesWorkspaceId: order[index + 1]!, hostPosition: index + 1, hostCount: order.length }
  }
  probe.position = (target: { readonly workspaceId: string }) => {
    const index = order.indexOf(target.workspaceId)
    return index < 0 ? undefined : { hostPosition: index + 1, hostCount: order.length }
  }
  return probe
}

const confirmRemoveNode = (pane: TspPane): WireNode | undefined => layerNodes(pane, BROWSER)
  .find((node) => node.k === 'button' && node.id.includes('session-browser-confirm-remove-'))
const ARCHIVE_FOLDER = 'workspace:ws-archive-test'

async function openFolderActions(pane: TspPane): Promise<void> {
  sendSelect(pane, ARCHIVE_FOLDER, picker(pane)!.id)
  await waitUntil('the Archive Folder is selected', () => props(pane).selected === ARCHIVE_FOLDER)
  // The pane's frames land asynchronously and the read owner may publish one
  // more frame after the selection (inspector/roster). Acting on a frame whose
  // footer token is older than the live revision would be refused, so wait for
  // the stream to settle on two consecutive identical samples.
  let last = ''
  let stable = 0
  await waitUntil('the selection frames have settled', () => {
    const sample = `${pane.frameCount()}:${String(pickerActionByBase(pane, 'actions', BROWSER)?.id ?? '')}`
    stable = sample === last && sample !== ':' ? stable + 1 : 0
    last = sample
    return stable >= 2
  }, 5_000)
  await openActions(pane)
}

test('a Folder owns a native Actions page: select only highlights, activate never writes, the explicit Select opens the Rename editor', async (t) => {
  const renames: Array<{ readonly workspaceId: string; readonly title: string }> = []
  const source = pinWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onRenameWorkspace: async (target, rawTitle) => {
      renames.push({ workspaceId: target.workspaceId, title: rawTitle })
      return { kind: 'renamed', workspaceId: target.workspaceId, title: rawTitle.trim(), notice: 'Workspace renamed' }
    },
    workspaceMoveAnchor: () => undefined,
    // A single registration states its real 1 / 1 position with no Move.
    workspaceOrderPosition: () => ({ hostPosition: 1, hostCount: 1 }),
  })
  const { pane } = m
  await waitUntil('the Archive Folder is listed', () => items(pane).some((item) => item.id === ARCHIVE_FOLDER))
  await openFolderActions(pane)
  assert.equal(String(props(pane).title), 'Folder Actions', 'an official Folder owns a Folder Actions page, never a Session one')
  const labels = items(pane).map((item) => String(item.label))
  assert.ok(labels.includes('Rename workspace [R]'), `the installed Rename verb is painted: ${JSON.stringify(labels)}`)
  assert.ok(!labels.includes('Remove workspace [X]') && !labels.includes('Move up [U]'),
    'a composition without the Remove owner paints no Remove, and an edge Folder paints no Move')
  // Pointer-style select only highlights; activate is navigation-only.
  sendSelect(pane, 'action:rename-workspace', picker(pane)!.id)
  await waitUntil('Rename is highlighted', () => props(pane).selected === 'action:rename-workspace')
  assert.equal(renameInput(pane), undefined, 'highlighting does not open the editor')
  sendActivate(pane, 'action:rename-workspace', picker(pane)!.id)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(renameInput(pane), undefined, 'a native row activation never opens a mutation editor')
  assert.deepEqual(renames, [], 'select/activate wrote nothing')
  // The explicit native Select opens the same-layer editor with the RAW title.
  sendPickerAction(pane, 'select', BROWSER)
  await waitUntil('the Folder Rename editor is painted', () => renameInput(pane) !== undefined)
  assert.equal(renameValue(pane), 'Pin', 'the raw official title is prefilled')
  const attached = renameInput(pane)!.p.buttons as Array<{ act: string; text: string }>
  assert.deepEqual(attached.map((button) => button.text), ['Cancel', 'Save'], 'the field carries its own Cancel/Save buttons')
  sendRenameEdit(pane, 'Pin'.length, 'Pin'.length, ' Two')
  await waitUntil('the native edit updates the same raw buffer', () => renameValue(pane) === 'Pin Two')
  pane.key('\r')
  await waitUntil('Enter commits through the same Save route', () => renameInput(pane) === undefined)
  assert.deepEqual(renames, [{ workspaceId: 'ws-archive-test', title: 'Pin Two' }], 'the raw edited value reached the typed Folder target')
  await waitUntil('a settled Rename returns to Browse', () => renameInput(pane) === undefined && confirmOverlay(pane) === undefined)
  assert.equal(renames.length, 1, 'settling the Rename wrote exactly once')
  // The settled Browse is live again: a fresh Folder Actions visit opens and
  // Back returns without a second write.
  await openFolderActions(pane)
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to Browse', () => confirmOverlay(pane) === undefined && items(pane).some((item) => item.id === ARCHIVE_FOLDER))
  assert.equal(renames.length, 1, 'Back wrote nothing')
  assert.equal(m.fatals.length, 0)
})

test('a Folder Remove confirmation defaults to Cancel, shows both risks, and commits only through the explicit Remove button', async (t) => {
  const removes: Array<{ readonly workspaceId: string; readonly revision: number }> = []
  const source = pinWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onRemoveWorkspace: async (target) => {
      removes.push({ workspaceId: target.workspaceId, revision: target.viewRevision })
      return { kind: 'removed', workspaceId: target.workspaceId, notice: 'Workspace registration removed — files and sessions kept' }
    },
  })
  const { pane } = m
  await waitUntil('the Archive Folder is listed', () => items(pane).some((item) => item.id === ARCHIVE_FOLDER))
  await openFolderActions(pane)
  await chooseMenuItem(pane, 'Remove workspace [X]')
  await waitUntil('the Remove confirmation is painted', () => confirmOverlay(pane) !== undefined)
  const body = confirmPageText(pane)
  assert.ok(body.includes('Target: Pin · /srv/pin'), `the exact target is readable in the body:\n${body}`)
  assert.ok(body.includes('Removes the registration, not files or sessions.') && body.includes('Does not stop running tasks.'),
    'both risk lines are in the body, never only in a preview')
  const cancel = confirmCancelNode(pane)
  const remove = confirmRemoveNode(pane)
  assert.ok(cancel && remove, 'both native buttons are painted')
  assert.ok(String(cancel.p.text).includes('[Enter]') && !String(remove.p.text).includes('[Enter]'), 'Cancel carries the initial Enter')
  pane.event({ ev: 'action', sf: sf(pane), id: cancel.id, act: 'session-browser-confirm-cancel' })
  await waitUntil('Cancel returns to the Folder Actions page', () => confirmOverlay(pane) === undefined && String(props(pane).title) === 'Folder Actions')
  assert.deepEqual(removes, [], 'Cancel dispatched nothing')
  // The explicit Remove button is the ONE commit.
  await chooseMenuItem(pane, 'Remove workspace [X]')
  await waitUntil('the Remove confirmation is painted', () => confirmRemoveNode(pane) !== undefined)
  pane.event({ ev: 'action', sf: sf(pane), id: confirmRemoveNode(pane)!.id, act: 'session-browser-confirm-remove' })
  await waitUntil('the removal reached the shared owner', () => removes.length === 1)
  assert.deepEqual(removes, [{ workspaceId: 'ws-archive-test', revision: 1 }], 'the typed Folder id and its painted revision are the target')
  await waitUntil('the settled Remove returns to Browse', () => String(props(pane).title) === 'Sessions')
  assert.equal(m.fatals.length, 0)
})

test('a Folder Archive all sessions action opens the archive confirmation with a shortcut, default Cancel, and refused-count notice', async (t) => {
  const calls: Array<{ readonly workspaceId: string; readonly revision: number }> = []
  const source = pinWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onArchiveAllWorkspaceSessions: async (target) => {
      calls.push({ workspaceId: target.workspaceId, revision: target.viewRevision })
      return { kind: 'refused', notice: 'Not archived · 2 active sessions in this workspace' }
    },
  })
  const { pane } = m
  await waitUntil('the Archive Folder is listed', () => items(pane).some((item) => item.id === ARCHIVE_FOLDER))
  await openFolderActions(pane)
  const labels = items(pane).map((item) => String(item.label))
  assert.ok(labels.includes('Archive all sessions [A]'), `the Folder menu offers Archive all sessions: ${JSON.stringify(labels)}`)
  pane.key('a')
  await waitUntil('the Archive all sessions confirmation is painted', () => confirmOverlay(pane) !== undefined)
  const body = confirmPageText(pane)
  assert.ok(body.includes('Target: Pin · /srv/pin'), `the exact Folder target is readable:\n${body}`)
  assert.ok(body.includes('Archives all unarchived sessions in this workspace and removes their pins.'), 'the archive risk is painted')
  assert.ok(body.includes('Active sessions block this action; files on disk are never modified.'), 'the no-disk-write risk is painted')
  const cancel = confirmCancelNode(pane)
  const confirm = confirmRemoveNode(pane)
  assert.ok(cancel && confirm, 'both native buttons are painted')
  assert.ok(String(cancel.p.text).includes('[Enter]') && !String(confirm.p.text).includes('[Enter]'),
    'Cancel carries the initial Enter')
  assert.ok(String(confirm.p.text).includes('Archive all sessions'), 'the danger button names the archive action')
  pane.key('\r')
  await waitUntil('Enter on the default Cancel returns to Folder Actions', () =>
    confirmOverlay(pane) === undefined && String(props(pane).title) === 'Folder Actions')
  assert.deepEqual(calls, [], 'the default Cancel dispatched nothing')

  pane.key('a')
  await waitUntil('the Archive all sessions confirmation is painted again', () => confirmOverlay(pane) !== undefined)
  pane.key('\x1b[B')
  await waitUntil('Down selects the dangerous Archive all sessions button', () =>
    String(confirmRemoveNode(pane)?.p.text ?? '').includes('[Enter]'))
  pane.key('\r')
  await waitUntil('Enter on the explicit button reaches the shared owner', () => calls.length === 1)
  assert.deepEqual(calls, [{ workspaceId: 'ws-archive-test', revision: 1 }],
    'the typed Folder id and painted revision are the target')
  await waitUntil('the active-session refusal notice is visible', () =>
    sheetText(pane, 'dock').includes('Not archived · 2 active sessions in this workspace'))
  await waitUntil('the refused confirmation returns to Browse', () => String(props(pane).title) === 'Sessions')

  await openFolderActions(pane)
  await chooseMenuItem(pane, 'Archive all sessions [A]')
  await waitUntil('the pointer-path confirmation is painted', () => confirmRemoveNode(pane) !== undefined)
  pane.event({ ev: 'action', sf: sf(pane), id: confirmRemoveNode(pane)!.id, act: 'session-browser-confirm-remove' })
  await waitUntil('the native archive button reaches the shared owner', () => calls.length === 2)
  assert.deepEqual(calls[1], { workspaceId: 'ws-archive-test', revision: 1 })
  await waitUntil('the pointer refusal returns to Browse', () => String(props(pane).title) === 'Sessions')
  assert.equal(m.fatals.length, 0)
})

test('a Folder Move keeps the SAME menu and re-derives the legal directions from the real accepted order', async (t) => {
  const moves: Array<{ readonly workspaceId: string; readonly direction: string; readonly revision: number }> = []
  let order: readonly string[] = ['ws-folder-a', 'ws-folder-b', 'ws-folder-c']
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onMoveWorkspace: async (target, direction) => {
      moves.push({ workspaceId: target.workspaceId, direction, revision: target.viewRevision })
      const index = order.indexOf(target.workspaceId)
      const without = order.filter((id) => id !== target.workspaceId)
      const at = direction === 'up' ? without.indexOf(order[index - 1]!) : without.length
      order = [...without.slice(0, at), target.workspaceId, ...without.slice(at)]
      // The official follow REALLY lands as an `order` frame: asynchronous
      // (after the owner's witness is listening) but BEFORE the ACK settles.
      const published = [...order]
      queueMicrotask(() => source.push({ type: 'order', workspaceIds: published }))
      return { kind: 'moved', workspaceIds: [...order], settled: true, followed: Promise.resolve('order-observed'), notice: 'Workspace moved' }
    },
    workspaceMoveAnchor: (target, direction) => folderAnchorProbe(order)(target, direction),
    workspaceOrderPosition: (target) => folderAnchorProbe(order).position(target),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  assert.ok(String(props(pane).subtitle).includes('Host order: 2 / 3'), `the raw Host order is in the subtitle:\n${String(props(pane).subtitle)}`)
  const before = items(pane).map((item) => String(item.label))
  assert.ok(before.includes('Move up [U]') && before.includes('Move down [D]'), `the middle Folder offers both directions: ${JSON.stringify(before)}`)
  // `activate` on a Move row is highlight-only: nothing is written.
  sendActivate(pane, 'action:move-up', picker(pane)!.id)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(moves, [], 'a native row activation never moves a Folder')
  // Back/Close stays legal and writes nothing.
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to Browse', () => String(props(pane).title) === 'Sessions')
  assert.deepEqual(moves, [], 'Back wrote nothing')
  await openActions(pane)
  await chooseMenuItem(pane, 'Move up [U]')
  await waitUntil('the Move reached the shared owner', () => moves.length === 1)
  assert.deepEqual(moves, [{ workspaceId: 'ws-folder-b', direction: 'up', revision: 1 }])
  await waitUntil('the SAME menu shows the re-derived order', () =>
    String(props(pane).title) === 'Folder Actions' && String(props(pane).subtitle).includes('Host order: 1 / 3'))
  const after = items(pane).map((item) => String(item.label))
  assert.ok(!after.includes('Move up [U]') && after.includes('Move down [D]'), `the now-first Folder offers only Move down: ${JSON.stringify(after)}`)
  assert.equal(m.fatals.length, 0)
})

/** The SB-5 read source: the official baseline of three Folders (the middle
 *  one holds the roster) instead of the single-Folder baseline. */
function folderWorkspaceFacts(): ReturnType<typeof pinWorkspaceFacts> {
  const source = pinWorkspaceFacts()
  const original = source.facts.followWorkspaces
  const facts: SessionWorkspaceFactsPort = {
    ...source.facts,
    followWorkspaces: (signal) => {
      const handle = original(signal)
      return {
        ...handle,
        [Symbol.asyncIterator]: async function* () {
          yield {
            type: 'baseline' as const,
            archivedSessionIds: [] as const,
            pinnedSessionIds: [] as const,
            environments: [{
              environmentId: 'env-a',
              resources: [{ kind: 'dir' as const, path: '/srv/a' }],
            }],
            items: [
              { workspaceId: 'ws-folder-a', path: '/srv/a', title: 'Alpha', sessionIds: [], defaultEnvironmentId: 'env-a' },
              { workspaceId: 'ws-folder-b', path: '/srv/b', title: 'Beta', sessionIds: ['session-current', 'session-other'] },
              { workspaceId: 'ws-folder-c', path: '/srv/c', title: 'Gamma', sessionIds: [] },
            ],
          }
          // The source's own baseline is consumed and discarded; later pushed
          // frames are forwarded through the same official seam.
          for await (const frame of handle) {
            if (frame.type === 'baseline') continue
            yield frame
          }
        },
      }
    },
  }
  return { ...source, facts }
}

test('a Folder Move whose ACK lands before its follow: a second Move waits, the real order re-derives the SAME page, the next Move works, and Back ends a pending wait', async (t) => {
  const moves: string[] = []
  // EACH Move owns its own follow: the second one stays pending until Back.
  const releases: Array<() => void> = []
  let abandoned = 0
  // The Host's real order (written at the ACK) and the order the root has
  // PUBLISHED so far (the follow) differ until the follow lands: the anchor
  // probe reads the published view, exactly like the real observation.
  let order: readonly string[] = ['ws-folder-a', 'ws-folder-b', 'ws-folder-c']
  let published: readonly string[] = [...order]
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onRenameWorkspace: async (target, rawTitle) => ({ kind: 'renamed', workspaceId: target.workspaceId, title: rawTitle, notice: 'Workspace renamed' }),
    onMoveWorkspace: async (target, direction) => {
      moves.push(`${target.workspaceId}:${direction}`)
      // The official write really lands in the Host order; its root publication
      // arrives later (ACK before follow).
      const moved = direction === 'up'
        ? [order[1]!, order[0]!, order[2]!]
        : [order[0]!, order[2]!, order[1]!]
      order = moved
      const followed = new Promise<'order-observed'>((resolve) => { releases.push(() => resolve('order-observed')) })
      return {
        kind: 'moved', workspaceIds: [...moved], settled: false, followed,
        abandon: () => { abandoned += 1 },
        notice: 'Workspace moved',
      }
    },
    workspaceMoveAnchor: (target, direction) => folderAnchorProbe(order)(target, direction),
    workspaceOrderPosition: (target) => folderAnchorProbe(order).position(target),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  await chooseMenuItem(pane, 'Move up [U]')
  await waitUntil('the Move reached the shared owner', () => moves.length === 1)
  // Follow-only: the menu stays, is NOT busy, and advertises a working Back.
  await waitUntil('the follow-only wait keeps the same painted menu and a working Back', () =>
    String(props(pane).title) === 'Folder Actions' && footerLabels(pane).some((label) => label.startsWith('Back')))
  assert.ok(!footerLabels(pane).some((label) => label.includes('Moving')), 'no busy label while only the follow is pending')
  // While the follow is pending the page offers NO next Move (the real order
  // has not landed): there is no Move row to choose, so a second Move cannot
  // even be addressed, and nothing is re-dispatched.
  await waitUntil('no Move row is offered while the follow is pending', () =>
    !items(pane).some((item) => String(item.id).startsWith('action:move-')))
  assert.ok(items(pane).some((item) => String(item.id) === 'action:rename-workspace'), 'the editor-free verbs stay reachable')
  sendPickerAction(pane, 'select', BROWSER)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(moves, ['ws-folder-b:up'], 'the follow-only wait allowed no second dispatch')
  // The REAL accepted order arrives through the official seam: the SAME page
  // (same object) re-derives its position and the wait ends.
  published = [...order]
  source.push({ type: 'order', workspaceIds: [...order] })
  releases[0]!()
  await waitUntil('the arrived follow re-derives the same page from the real order', () =>
    String(props(pane).title) === 'Folder Actions' && String(props(pane).subtitle).includes('Host order: 1 / 3'))
  // The next explicit gesture on the re-derived page succeeds (Move down now
  // crosses ws-folder-a).
  await chooseMenuItem(pane, 'Move down [D]')
  await waitUntil('the next Move reached the shared owner', () => moves.length === 2)
  assert.deepEqual(moves[1], 'ws-folder-b:down', 'the second Move dispatched on the same page after the follow')
  // The second wait is still pending when the proof is LOST: the automatic
  // retirement (normalize) must end that wait together with its page, so the
  // owner's observer is released and the recovered Browser starts clean.
  source.push({ type: 'invalidated', reason: 'reconnecting' })
  await waitUntil('the lost proof retires the Folder page to Browse', () => String(props(pane).title) === 'Sessions')
  assert.equal(abandoned, 1, 'the automatic retirement released the pending follow-only wait')
  // The root recovers with the REAL order; the SAME Browser opens a fresh
  // Actions page and its explicit Move is legitimate (no stale pending wait).
  published = [...order]
  // (The Folder facts source forwards every non-baseline frame; a complete
  // `replace` carries the recovered membership the same way.)
  source.push({ type: 'replace', archivedSessionIds: [], pinnedSessionIds: [], items: [
    { workspaceId: 'ws-folder-b', path: '/srv/b', title: 'Beta', sessionIds: [] },
    { workspaceId: 'ws-folder-a', path: '/srv/a', title: 'Alpha', sessionIds: [] },
    { workspaceId: 'ws-folder-c', path: '/srv/c', title: 'Gamma', sessionIds: [] },
  ] })
  await waitUntil('the recovered Browse lists the Folders again', () =>
    items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the Folder is selected again', () => props(pane).selected === 'workspace:ws-folder-b')
  // A settled frame is required so the footer's Actions entry addresses the
  // page the user really sees (the revision-tokened footer contract).
  let last = -1
  let stable = 0
  await waitUntil('the recovered frames settle', () => { stable = pane.frameCount() === last ? stable + 1 : 0; last = pane.frameCount(); return stable >= 2 })
  await openActions(pane)
  await waitUntil('the fresh page states the real recovered position', () =>
    String(props(pane).title) === 'Folder Actions' && String(props(pane).subtitle).includes('Host order: 1 / 3'))
  await chooseMenuItem(pane, 'Move down [D]')
  await waitUntil('the Move on the FRESH page reached the shared owner', () => moves.length === 3)
  assert.deepEqual(moves[2], 'ws-folder-b:down', 'the fresh page is not blocked by the retired page\'s wait')
  // Back is legal during this follow-only wait and ends it without touching the
  // ACKed write; the late follow never revives the retired page.
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to Browse', () => String(props(pane).title) === 'Sessions')
  assert.equal(abandoned, 2, 'leaving the fresh page ended exactly its own pending wait')
  assert.equal(m.fatals.length, 0)
})

test('Add directory after a follow-only Move ends the wait and the late follow leaves the path editor intact', async (t) => {
  let abandoned = 0
  let releaseFollow!: () => void
  const moves: string[] = []
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onAddDirectory: () => {},
    onMoveWorkspace: async (target, direction) => {
      moves.push(`${target.workspaceId}:${direction}`)
      const followed = new Promise<'order-observed'>((resolve) => { releaseFollow = () => resolve('order-observed') })
      return {
        kind: 'moved', workspaceIds: ['ws-folder-a', 'ws-folder-b', 'ws-folder-c'], settled: false,
        followed, abandon: () => { abandoned += 1 }, notice: 'Workspace moved',
      }
    },
    ...folderProbes(['ws-folder-a', 'ws-folder-b', 'ws-folder-c']),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  await chooseMenuItem(pane, 'Move up [U]')
  await waitUntil('the Move reached the shared owner', () => moves.length === 1)
  await waitUntil('the follow-only wait withdrew the Move rows', () =>
    String(props(pane).title) === 'Folder Actions'
    && !items(pane).some((item) => String(item.id).startsWith('action:move-')))

  await chooseMenuItem(pane, 'Add directory')
  await waitUntil('the path editor is open', () => String(props(pane).title) === 'Add directory')
  assert.equal(abandoned, 1, 'leaving the Actions page released the pending follow wait')
  const noticesBefore = (sheetText(pane, 'dock').match(/Workspace unavailable/g) ?? []).length
  releaseFollow()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(String(props(pane).title), 'Add directory',
    'the late follow never changes the Add directory page')
  assert.equal((sheetText(pane, 'dock').match(/Workspace unavailable/g) ?? []).length, noticesBefore,
    'the late follow shows no misleading Workspace unavailable notice')
  pane.key('/srv/new')
  await waitUntil('the path editor still accepts input', () =>
    String(props(pane).title) === 'Add directory' && props(pane).query === '/srv/new')
  assert.equal(m.fatals.length, 0)
})

test('View Options after a follow-only Move ends the wait and the late follow cannot repaint the view', async (t) => {
  const view = new SessionBrowserViewOwner()
  let abandoned = 0
  let releaseFollow!: () => void
  const moves: string[] = []
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onAddDirectory: () => {},
    sessionBrowserView: view,
    onMoveWorkspace: async (target, direction) => {
      moves.push(`${target.workspaceId}:${direction}`)
      const followed = new Promise<'order-observed'>((resolve) => { releaseFollow = () => resolve('order-observed') })
      return {
        kind: 'moved', workspaceIds: ['ws-folder-a', 'ws-folder-b', 'ws-folder-c'], settled: false,
        followed, abandon: () => { abandoned += 1 }, notice: 'Workspace moved',
      }
    },
    ...folderProbes(['ws-folder-a', 'ws-folder-b', 'ws-folder-c']),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  await chooseMenuItem(pane, 'Move up [U]')
  await waitUntil('the Move reached the shared owner', () => moves.length === 1)
  await waitUntil('the follow-only wait withdrew the Move rows', () =>
    String(props(pane).title) === 'Folder Actions'
    && !items(pane).some((item) => String(item.id).startsWith('action:move-')))

  await chooseMenuItem(pane, 'View Options [F4]')
  await waitUntil('View Options opened from the pending Menu', () => String(props(pane).title) === 'View Options')
  assert.equal(abandoned, 1, 'opening the view page released the pending follow wait')
  await chooseMenuItem(pane, 'Flat')
  await waitUntil('Flat repaints the corpus without Folders', () =>
    view.groupMode() === 'flat' && String(props(pane).title) === 'Sessions'
    && !items(pane).some((item) => String(item.id).startsWith('workspace:')))
  const noticesBefore = (sheetText(pane, 'dock').match(/Workspace unavailable/g) ?? []).length
  releaseFollow()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(String(props(pane).title), 'Sessions', 'the late follow does not kick the view back to Browse')
  assert.equal((sheetText(pane, 'dock').match(/Workspace unavailable/g) ?? []).length, noticesBefore,
    'the late follow shows no misleading Workspace unavailable notice')
  assert.equal(items(pane).some((item) => String(item.id).startsWith('workspace:')), false,
    'the Flat projection remains the current view')
  assert.equal(m.fatals.length, 0)
})

test('an external accepted order re-projects the open Folder Actions page: the real position, the legal verbs and the fresh gesture\'s decision', async (t) => {
  const moves: string[] = []
  // The Host order and the order the root PUBLISHED differ until a frame lands.
  let order: readonly string[] = ['ws-folder-a', 'ws-folder-b', 'ws-folder-c']
  let published: readonly string[] = [...order]
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onMoveWorkspace: async (target, direction) => {
      const before = target.expectedAnchor?.beforeWorkspaceId ?? 'end'
      const crosses = target.expectedAnchor?.crossesWorkspaceId ?? '?'
      moves.push(`${target.workspaceId}:${direction}:before=${before}:crosses=${crosses}`)
      // The real owner admission: the painted relation must still hold.
      const now = folderAnchorProbe(published)(target, direction)
      if (now === undefined || now.beforeWorkspaceId !== before || now.crossesWorkspaceId !== crosses) return { kind: 'stale' }
      return { kind: 'moved', workspaceIds: [...published], settled: true, followed: Promise.resolve('order-observed'), notice: 'Workspace moved' }
    },
    workspaceMoveAnchor: (target, direction) => folderAnchorProbe(published)(target, direction),
    workspaceOrderPosition: (target) => folderAnchorProbe(published).position(target),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  await waitUntil('the page states the real second position with both directions', () =>
    String(props(pane).subtitle).includes('Host order: 2 / 3')
    && items(pane).some((item) => item.label === 'Move up [U]') && items(pane).some((item) => item.label === 'Move down [D]'))
  // An EXTERNAL accepted order puts B first: the SAME open page is re-projected
  // from that order — the real position, the verb that is still legal, and the
  // decision a fresh gesture commits (never the ones cached at open).
  const noticesBefore = (sheetText(pane, 'dock').match(/Workspace moved/g) ?? []).length
  published = ['ws-folder-b', 'ws-folder-a', 'ws-folder-c']
  source.push({ type: 'order', workspaceIds: [...published] })
  await waitUntil('the open page re-projects to the real first position', () =>
    String(props(pane).subtitle).includes('Host order: 1 / 3')
    && !items(pane).some((item) => item.label === 'Move up [U]') && items(pane).some((item) => item.label === 'Move down [D]'))
  assert.equal((sheetText(pane, 'dock').match(/Workspace moved/g) ?? []).length, noticesBefore,
    'an external accepted order with NO local write repaints the page and states no success')
  // The fresh gesture carries the re-projected decision (crossing Alpha).
  await chooseMenuItem(pane, 'Move down [D]')
  await waitUntil('the fresh gesture reached the shared owner', () => moves.length === 1)
  // [B, A, C]: Move down crosses A and inserts before C (the Folder after A).
  assert.deepEqual(moves, ['ws-folder-b:down:before=ws-folder-c:crosses=ws-folder-a'],
    'the gesture on the re-projected page committed the re-projected decision')
  assert.equal(m.fatals.length, 0)
})

test('a Folder Actions page states success only for its OWN Move outcome: the ACK states once, no next Move is offered until the follow lands, and the follow only re-projects', async (t) => {
  // Every notification is observed through the shared Dock the user actually sees.
  const dockNotices = (pane: TspPane): number => (sheetText(pane, 'dock').match(/Workspace moved/g) ?? []).length
  const moves: string[] = []
  const renames: string[] = []
  let releaseFollow!: () => void
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    // The editor-free verbs of a real composition: with the Move verbs withdrawn
    // for the wait, these are what the user can still see and navigate.
    onRenameWorkspace: async (target, rawTitle) => {
      renames.push(`${target.workspaceId}:${rawTitle}`)
      return { kind: 'renamed', workspaceId: target.workspaceId, title: rawTitle, notice: 'Workspace renamed' }
    },
    onRemoveWorkspace: async (target) => ({ kind: 'removed', workspaceId: target.workspaceId, notice: 'Workspace registration removed — files and sessions kept' }),
    onMoveWorkspace: async (target, direction) => {
      moves.push(`${target.workspaceId}:${direction}`)
      const followed = new Promise<'order-observed'>((resolve) => { releaseFollow = () => resolve('order-observed') })
      // The official write lands in the Host, but the ACK comes BEFORE the root
      // publishes the new order (the follow is still pending).
      return { kind: 'moved', workspaceIds: ['ws-folder-a', 'ws-folder-b', 'ws-folder-c'], settled: false, followed, notice: 'Workspace moved' }
    },
    ...folderProbes(['ws-folder-a', 'ws-folder-b', 'ws-folder-c']),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  await waitUntil('the page offers both directions before any write', () =>
    items(pane).some((item) => item.label === 'Move up [U]') && items(pane).some((item) => item.label === 'Move down [D]'))
  const baseline = dockNotices(pane)
  assert.equal(baseline, 0, 'nothing has stated success before any local write')
  // The ONE local Move: its ACK states success exactly once and, while its
  // follow is still pending, the page offers NO next Move.
  await chooseMenuItem(pane, 'Move up [U]')
  await waitUntil('the Move reached the shared owner', () => moves.length === 1)
  await waitUntil('the ACK stated the outcome once', () => dockNotices(pane) === baseline + 1)
  await waitUntil('no next Move is offered while the follow is pending', () =>
    !items(pane).some((item) => item.label === 'Move up [U]') && !items(pane).some((item) => item.label === 'Move down [D]'))
  // The frame, the highlight and the arrows are ONE projection: the wait shows
  // exactly the editor-free verbs, and Down walks to the verb that is really
  // painted next — never to a Move this wait withdrew.
  assert.deepEqual(items(pane).map((item) => item.id), ['action:rename-workspace', 'action:remove-workspace'],
    'the painted projection is exactly the verbs still on offer')
  sendSelect(pane, 'action:rename-workspace', picker(pane)!.id)
  await waitUntil('the painted Rename verb is highlighted', () => props(pane).selected === 'action:rename-workspace')
  pane.key('\u001b[B')
  await waitUntil('Down selects the NEXT PAINTED verb, not a withdrawn Move', () => props(pane).selected === 'action:remove-workspace')
  pane.key('\u001b[A')
  await waitUntil('Up returns to the painted Rename verb', () => props(pane).selected === 'action:rename-workspace')
  // The explicit Select commits that same identity: the Rename editor opens and
  // writes nothing until its Save.
  sendPickerAction(pane, 'select', BROWSER)
  await waitUntil('Select opens the editor of the verb it named', () => renameInput(pane) !== undefined)
  assert.deepEqual(renames, [], 'opening the editor wrote nothing')
  pane.key('\u001b')
  await waitUntil('Esc cancels back to the same Folder page', () => renameInput(pane) === undefined && String(props(pane).title) === 'Folder Actions')
  assert.deepEqual(renames, [], 'cancelling wrote nothing')
  // A second Move during the wait has no row to address: the Move shortcut is
  // inert (it names a verb the projection withdrew).
  pane.key('u')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(moves, ['ws-folder-b:up'], 'no second Move was dispatched while the follow was pending')
  assert.equal(renameInput(pane), undefined, 'the inert Move shortcut did not divert into another verb')
  // The REAL follow lands: the page re-projects and offers the legal verbs
  // again — and states nothing more (the ACK already did).
  releaseFollow()
  await waitUntil('the arrived follow re-projects the page with its legal verbs', () =>
    items(pane).some((item) => item.label === 'Move up [U]') && items(pane).some((item) => item.label === 'Move down [D]'))
  assert.equal(dockNotices(pane), baseline + 1, 'the follow only updated the projection: it did not state success again')
  assert.equal(m.fatals.length, 0)
})

test('a natively selected Move whose verb the next frame no longer offers commits nothing — the highlight is never remapped onto the verb that took its row', async (t) => {
  const moves: string[] = []
  let published: readonly string[] = ['ws-folder-a', 'ws-folder-b', 'ws-folder-c']
  const source = folderWorkspaceFacts()
  const renames: string[] = []
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onRenameWorkspace: async (target, rawTitle) => { renames.push(`${target.workspaceId}:${rawTitle}`); return { kind: 'renamed', workspaceId: target.workspaceId, title: rawTitle, notice: 'Workspace renamed' } },
    onMoveWorkspace: async (target, direction) => {
      moves.push(`${target.workspaceId}:${direction}`)
      return { kind: 'moved', workspaceIds: [...published], settled: true, followed: Promise.resolve('order-observed'), notice: 'Workspace moved' }
    },
    workspaceMoveAnchor: (target, direction) => folderAnchorProbe(published)(target, direction),
    workspaceOrderPosition: (target) => folderAnchorProbe(published).position(target),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  // The user natively selects Move UP: the highlight is that verb.
  sendSelect(pane, 'action:move-up', picker(pane)!.id)
  await waitUntil('Move up is the natively highlighted row', () => props(pane).selected === 'action:move-up')
  // An EXTERNAL accepted order puts B first: the SAME page re-projects — Move
  // up is gone and Move down now sits at Move up's old row.
  published = ['ws-folder-b', 'ws-folder-a', 'ws-folder-c']
  source.push({ type: 'order', workspaceIds: [...published] })
  await waitUntil('the page re-projects with Move up gone', () =>
    String(props(pane).subtitle).includes('Host order: 1 / 3') && !items(pane).some((item) => item.id === 'action:move-up'))
  assert.notEqual(props(pane).selected, 'action:move-down', 'the withdrawn selection is NOT remapped onto Move down')
  // BOTH commit routes — the list's own Enter and the footer Select — commit the
  // SELECTED verb, which was withdrawn: nothing is dispatched (never the
  // opposite move that took the row, and never the first row either).
  pane.key('\r')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(moves, [], 'the list Enter committed nothing for a withdrawn selection')
  sendPickerAction(pane, 'select', BROWSER)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(moves, [], 'the footer Select committed nothing for a withdrawn selection')
  assert.equal(renames.length, 0, 'the first row (rename) was not committed in its place')
  // The arrows re-enter the list from "nowhere": Down selects the first verb.
  pane.key('\u001b[B')
  await waitUntil('Down re-enters the list at its first verb', () => props(pane).selected === 'action:rename-workspace')
  // A fresh explicit gesture on the re-projected page is legitimate.
  await chooseMenuItem(pane, 'Move down [D]')
  await waitUntil('the fresh gesture reached the shared owner', () => moves.length === 1)
  assert.deepEqual(moves, ['ws-folder-b:down'], 'the fresh gesture commits the verb it names')
  assert.equal(m.fatals.length, 0)
})

test('an action token from a retired Folder page visit is inert', async (t) => {
  const renames: string[] = []
  const source = pinWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onRenameWorkspace: async (target, rawTitle) => {
      renames.push(`${target.workspaceId}:${rawTitle}`)
      return { kind: 'renamed', workspaceId: target.workspaceId, title: rawTitle, notice: 'Workspace renamed' }
    },
    workspaceMoveAnchor: () => undefined,
    // A single registration states its real 1 / 1 position with no Move.
    workspaceOrderPosition: () => ({ hostPosition: 1, hostCount: 1 }),
  })
  const { pane } = m
  await waitUntil('the Archive Folder is listed', () => items(pane).some((item) => item.id === ARCHIVE_FOLDER))
  await openFolderActions(pane)
  const staleSelect = String(footerActions(pane).find((action) => String(action.id).startsWith('select'))?.id)
  assert.match(staleSelect, /^select#\d+$/u)
  sendPickerAction(pane, 'back', BROWSER)
  await waitUntil('Back returns to Browse', () => String(props(pane).title) === 'Sessions')
  await openActions(pane)
  const frames = pane.frameCount()
  pane.event({ ev: 'action', sf: sf(pane), id: picker(pane)!.id, act: staleSelect })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(pane.frameCount(), frames, 'an action token from the retired visit repaints nothing')
  assert.deepEqual(renames, [], 'and dispatches nothing')
  assert.equal(m.fatals.length, 0)
})

test('incomplete search coverage paints Index incomplete and never claims a complete empty', async (t) => {
  const withHit = await mounted(t, reader({
    list: async () => archiveRows(),
    projectionBatch: async (rows) => new Map(rows.map(entry => [entry.id, { title: `${entry.id} title`, preset: 'reviewer' }])),
    searchStream: async function* () { yield* searchPages({
      items: [{ sessionId: 'session-other', snippet: 'other hit' }],
      hasMore: true,
      complete: false,
    }) },
  }), false, 'ready', {}, { sessionBrowser: true }, archiveWorkspaceFacts(), { onAddDirectory: () => {} })
  withHit.pane.key('needle')
  await waitUntil('the incomplete search card is ready', () =>
    props(withHit.pane).layout === 'cards' && props(withHit.pane).state === 'ready')
  assert.match(String(props(withHit.pane).message), /Index incomplete/u)
  assert.match(String(props(withHit.pane).message), /refine the query/u)

  const empty = await mounted(t, reader({
    list: async () => archiveRows(),
    projectionBatch: async (rows) => new Map(rows.map(entry => [entry.id, { title: `${entry.id} title`, preset: 'reviewer' }])),
    searchStream: async function* () { yield* searchPages({ items: [], hasMore: false, complete: false }) },
  }), false, 'ready', {}, { sessionBrowser: true }, archiveWorkspaceFacts(), { onAddDirectory: () => {} })
  empty.pane.key('needle')
  await waitUntil('the incomplete empty card is ready', () =>
    props(empty.pane).layout === 'cards' && props(empty.pane).state === 'ready')
  assert.equal(props(empty.pane).empty, 'No matches in indexed content yet')
  assert.match(String(props(empty.pane).message), /Index incomplete/u)
})

test('an unknown local archive membership states unknown in a completed empty Only search', async (t) => {
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true },
    unknownArchiveFacts(), { onAddDirectory: () => {}, sessionBrowserView: view })
  const { pane } = m
  pane.key('needle')
  await waitUntil('the completed Only search has no locally eligible rows', () =>
    props(pane).layout === 'cards' && props(pane).state === 'ready'
    && props(pane).empty === 'Archive unavailable — Session archive state is unknown')
})

test('the shared TSP Browser consumes environment frames without disturbing its Folder list', async (t) => {
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts)
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  const updated = {
    environmentId: 'env-a',
    resources: [{ kind: 'dir' as const, path: '/srv/a' }, { kind: 'dir' as const, path: '/srv/a-extra' }],
  }
  source.push({ type: 'environment', environment: updated })
  await waitUntil('the accepted environment increment reaches the shared snapshot', () =>
    m.latestSnapshot()?.workspace?.environments?.[0]?.resources.length === 2)
  assert.deepEqual(m.latestSnapshot()?.workspace?.environments, [updated])
  assert.ok(items(pane).some((item) => item.id === 'workspace:ws-folder-a'),
    'the Folder list remains intact after an environment increment')
  source.push({ type: 'environmentRemoved', environmentId: 'env-a' })
  await waitUntil('the environment removal reaches the shared snapshot', () =>
    m.latestSnapshot()?.workspace?.environments?.length === 0)
  assert.ok(items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  assert.equal(m.fatals.length, 0)
})

test('a Folder outcome of environment-updated is reported as an informational notice', async (t) => {
  const source = folderWorkspaceFacts()
  const m = await mounted(t, archiveReader(), false, 'ready', {}, { sessionBrowser: true }, source.facts, {
    onRenameWorkspace: async (target) => ({
      kind: 'environment-updated',
      workspaceId: target.workspaceId,
      environment: { environmentId: 'env-a', resources: [{ kind: 'dir', path: '/srv/a' }] },
      notice: 'Workspace folders updated',
    }),
    workspaceMoveAnchor: () => undefined,
    workspaceOrderPosition: () => ({ hostPosition: 1, hostCount: 1 }),
  })
  const { pane } = m
  await waitUntil('the Folders are listed', () => items(pane).some((item) => item.id === 'workspace:ws-folder-b'))
  sendSelect(pane, 'workspace:ws-folder-b', picker(pane)!.id)
  await waitUntil('the middle Folder is selected', () => props(pane).selected === 'workspace:ws-folder-b')
  await openActions(pane)
  await chooseMenuItem(pane, 'Rename workspace [R]')
  await waitUntil('the Folder Rename editor is painted', () => renameInput(pane) !== undefined)
  pane.key('\r')
  await waitUntil('the environment-updated outcome is notified', () =>
    sheetText(pane, 'dock').includes('Workspace folders updated'))
  assert.ok(!sheetText(pane, 'dock').includes('! Workspace folders updated'),
    'environment-updated is a success outcome, never an error notice')
  assert.equal(m.fatals.length, 0)
})

test('native Session Browser consumes streamed results and exposes loading-more, indexing and load-more failure facts', async (t) => {
  const gate = deferred<void>()
  const m = await mounted(t, reader({
    list: async () => [row('session-a'), row('session-b')],
    projectionBatch: async (rows) => new Map(rows.map(entry => [entry.id, {
      title: entry.id === 'session-a' ? 'Alpha native' : 'Beta native',
    }])),
    searchStream: () => (async function* () {
      yield {
        type: 'matches',
        items: [{
          sessionId: 'session-a',
          snippet: 'needle a',
          field: 'prompt',
          highlights: [{ start: 0, end: 6 }],
        }],
      } as const
      await gate.promise
      yield {
        type: 'matches',
        items: [{
          sessionId: 'session-b',
          snippet: 'needle b',
          field: 'response',
          highlights: [{ start: 0, end: 6 }],
        }],
      } as const
      yield { type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing' } as const
    })(),
  }), false)
  const { pane } = m
  pane.key('needle')
  await waitUntil('the first streamed hit paints while the search is loading', () =>
    props(pane).layout === 'cards'
    && props(pane).state === 'loading'
    && items(pane).some(item => item.id === 'session:session-a'))
  gate.resolve()
  await waitUntil('the indexing page paints both streamed hits', () =>
    props(pane).layout === 'cards'
    && props(pane).state === 'ready'
    && items(pane).some(item => item.id === 'session:session-a')
    && items(pane).some(item => item.id === 'session:session-b'))
  assert.match(String(props(pane).message), /Index building…/u)
  assert.match(String(props(pane).message), /More matches are available/u)

  const base = m.latestSnapshot()!
  m.publishSnapshot({ ...base, searchLoadingMore: true })
  await waitUntil('loading more matches status appears', () =>
    String(props(pane).message).includes('Loading more matches…'))
  assert.ok(items(pane).some(item => item.id === 'session:session-a'))
  assert.ok(items(pane).some(item => item.id === 'session:session-b'))

  m.publishSnapshot({ ...base, searchError: 'page failed' })
  await waitUntil('the load-more failure status appears', () =>
    String(props(pane).message).includes('Failed to load more matches: page failed'))
  assert.ok(items(pane).some(item => item.id === 'session:session-a'),
    'a follow-up failure keeps the existing results')
  assert.ok(items(pane).some(item => item.id === 'session:session-b'))
  assert.equal(m.fatals.length, 0)
})
