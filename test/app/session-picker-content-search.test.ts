/**
 * Session Browser content-search integration (plan §8/§9/§10/§11): /sessions,
 * /resume and /search share ONE Session Workspace lifecycle; Host content
 * search is a 250ms-debounced async augmentation of the local metadata
 * filter — hits merge onto already-listed rows, capability-unavailable and
 * provider failures degrade non-fatally, and close/supersede aborts the
 * pending or in-flight search.
 * @module @xmoon76/dsh-pi-tui/session-picker-content-search.test
 */

import assert from 'node:assert/strict'
import { visibleWidth } from '@xmoon76/pi-tui'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { CommandId } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { DirectCatalogPort } from '../../src/runtime/direct/catalog-direct.ts'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'
import { DirectHostFilePort } from '../../src/runtime/direct/host-file-direct.ts'
import type { SessionContentSearchPage, SessionReader } from '../../src/runtime/session-reader-port.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** Poll `predicate` until true or the timeout elapses. */
async function waitUntil(predicate: () => boolean, timeoutMs = 3000, stepMs = 10): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - start > timeoutMs) throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
    await new Promise<void>((resolve) => setTimeout(resolve, stepMs))
  }
}

interface SearchCall {
  query: string
  signal?: AbortSignal
}

interface Harness {
  vt: VirtualTerminal
  app: TuiApp
  runSearch: (rawInput: string) => Promise<unknown>
  runSessions: (rawInput: string) => Promise<unknown>
  runResume: (rawInput: string) => Promise<unknown>
  view: () => string
  switched: string[]
  notices: Array<{ text: string; kind: string }>
  diagnostics: string[]
  searchCalls: SearchCall[]
  rawWrites: string[]
}

interface Row {
  id: string
  updatedAt: number
  cwd?: string
  origin?: 'subagent'
  blank?: boolean
  live?: boolean
}

/** Mount the command surface with an injectable sessionReader. */
function harness(options: {
  rows?: Row[]
  search?: (query: string, signal?: AbortSignal) => Promise<SessionContentSearchPage | undefined>
  list?: (id: string | undefined, signal?: AbortSignal) => Promise<Row[] | undefined>
  projectionBatch?: () => Promise<Map<string, { title?: string; preset?: string }>>
  switchSession?: (id: string) => Promise<string | undefined>
}): Harness {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  // Record every raw terminal write: terminal-injection assertions must
  // check the write stream, not the viewport (an OSC/CSI payload is
  // consumed by the emulator and may never appear in the view).
  const rawWrites: string[] = []
  const diagnostics: string[] = []
  const originalWrite = vt.write.bind(vt)
  vt.write = (data: string) => {
    rawWrites.push(data)
    originalWrite(data)
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { notifyDurationMs: 60_000 })
  app.start()
  startedApps.add(app)
  const notices: Array<{ text: string; kind: string }> = []
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind = 'info') => {
    notices.push({ text, kind })
    originalNotify(text, kind)
  }
  const defs: { name: string; handler?: unknown }[] = []
  const commands = {
    register: (def: { name: string; handler?: unknown }): (() => void) => {
      defs.push(def)
      return () => {}
    },
    list: () => [],
    find: () => undefined,
    execute: async () => undefined,
  }
  ctx.provide('commands', commands as never)
  const state: { agent: Agent | undefined } = { agent: undefined }
  const switched: string[] = []
  const searchCalls: SearchCall[] = []
  const rows = options.rows ?? []
  const search = options.search ?? (async () => ({ items: [], hasMore: false }))
  const rawList = options.list ?? (async () => rows)
  const list: SessionReader['list'] = async (id, signal) => {
    const listed = await rawList(id, signal)
    return listed?.map(row => ({ ...row, live: row.live ?? false }))
  }
  const sessionReader: SessionReader = {
    list,
    search: async (query: string, signal?: AbortSignal) => {
      searchCalls.push({ query, signal })
      return search(query, signal)
    },
    projectionBatch: options.projectionBatch ?? (async () => new Map()),
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  }
  const runner: TuiCommandRunner = {
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    beginClientWrite: () => () => {},
    deliveredFilesSnapshot: () => undefined,
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off', sinks: [{ write: line => diagnostics.push(line) }] }),
    get defaultIntentOutcome() { return undefined },
    ...sessionScopeFacts(() => state.agent, () => 1),
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    policy: unconfiguredPolicyObservation(),
    get currentSessionId() { return state.agent?.session.id },
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    defaultSelection: () => undefined,
    defaultIntent: undefined,
    setDefaultIntent: () => {},
    defaultIntentRecord: undefined,
    settleIntent: () => {},
    tuiSettings: undefined,
    agents: {} as never,
    sessionReader,
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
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
    catalog: new DirectCatalogPort(ctx as never, () => undefined),
    config: new DirectConfigPort(ctx as never, undefined, () => undefined),
    commandRegistry: ctx.get('commands') as never,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: new DirectHostFilePort(() => undefined),
    hostShellCompletion: { pathAuthority: 'client', pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    requestExit: () => {},
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareDraftMessage: async (text) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: new AbortController().signal,
    switchSession: async (id: string): Promise<string | undefined> => {
      switched.push(id)
      return options.switchSession?.(id)
    },
    transitionTo: async <T>(steps: { create: () => Promise<T> }) => ({ ok: true, next: await steps.create() }),
    currentPreset: () => undefined,
    pendingPreset: undefined,
    effectivePresetId: undefined,
    awaitPendingDefaultWrite: async () => {},
    trackDefaultWrite: () => {},
    setModelSelectionPending: () => {},
    reconcileDefaultIntent: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    applyFooterSettings: () => {},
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
    extensions: undefined,
    exit: () => {},
  }
  registerTuiCommandsWithDirectSeams(runner)
  const def = defs.find(entry => entry.name === 'sessions')
  assert.ok(def?.handler !== undefined, 'sessions handler missing')
  const resumeDef = defs.find(entry => entry.name === 'resume')
  assert.ok(resumeDef?.handler !== undefined, 'resume alias handler missing')
  const searchDef = defs.find(entry => entry.name === 'search')
  assert.ok(searchDef?.handler !== undefined, 'search handler missing')
  const invoke = (handler: unknown, rawInput: string) =>
    (handler as (inv: { commandId: string; agent: never; rawInput: string; signal: AbortSignal }) => Promise<unknown>)({
      commandId: CommandId('cmd-test-1'),
      agent: undefined as never,
      rawInput,
      signal: new AbortController().signal,
    })
  return {
    vt,
    app,
    runSearch: (rawInput: string) => invoke(searchDef!.handler, rawInput),
    runSessions: (rawInput: string) => invoke(def!.handler, rawInput),
    runResume: (rawInput: string) => invoke(resumeDef!.handler, rawInput),
    view: () => vt.getViewport().join('\n'),
    switched,
    notices,
    diagnostics,
    searchCalls,
    rawWrites,
  }
}

const rows = (): Row[] => [
  { id: 'session-alpha', updatedAt: 300, cwd: '/ws' },
  { id: 'session-beta', updatedAt: 200, cwd: '/ws' },
]

test('/search with an empty argument is rejected before any overlay opens', async (t) => {
  const h = harness({ rows: rows() })
  t.after(() => h.app.stop())
  const result = await h.runSearch('   ')
  assert.deepEqual(result, { kind: 'error', text: 'search needs a query' })
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Search all workspaces'), 'no workspace may open for an empty /search')
  assert.equal(h.searchCalls.length, 0)
})

test('/search foo opens the SAME Session Browser and runs a debounced content search', async (t) => {
  const h = harness({
    rows: rows(),
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `needle in ${query}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.view().includes('alpha'))
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'), `a query must enter the global search projection:\n${view}`)
  assert.ok(!view.includes('beta'), 'the argument must act as the live filter')
  // The content search runs after the 250ms debounce, only after the list
  // baseline landed.
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query, 'needle')
  await waitUntil(() => h.view().includes('needle in needle'))
  assert.ok(h.view().includes('…needle in needle…'), 'the hit snippet must enrich the row description')
})

test('content search unavailable keeps metadata filtering live and states Metadata only without a notice', async (t) => {
  const h = harness({ rows: rows(), search: async () => undefined })
  t.after(() => h.app.stop())
  await h.runSearch('alpha')
  await waitUntil(() => h.view().includes('alpha'))
  await waitUntil(() => h.view().includes('Metadata only'))
  assert.ok(!h.notices.some(notice => notice.text === 'content search unavailable'),
    'a normal capability boundary is not a transient alert')
  assert.ok(!h.view().includes('content search unavailable'),
    'the retired page-level warning is not painted as a status row')
  // The workspace stays open and the local metadata filter still works.
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'), 'the workspace must stay open when content search is unavailable')
  assert.ok(!view.includes('beta'), 'local metadata filtering must keep working')
  // A second query still searches metadata and still has no false alert.
  for (let index = 0; index < 5; index += 1) h.vt.sendInput('\x7f')
  h.vt.sendInput('beta')
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Search: beta'))
  assert.ok(h.view().includes('beta'), 'the second query still lists its metadata match')
  assert.ok(!h.notices.some(notice => notice.text === 'content search unavailable'))
})

test('a content-only hit becomes visible through its snippet under the local filter', async (t) => {
  const h = harness({
    rows: rows(),
    search: async () => ({ items: [{ sessionId: 'session-beta', snippet: 'needle found in beta' }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  // Neither row matches 'needle' by metadata — the workspace shows no rows.
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('needle found in beta'))
  const view = h.view()
  assert.ok(view.includes('beta'), 'the content-only hit must surface through its snippet')
  assert.ok(view.includes('…needle found in beta…'), 'the snippet must be part of the row description')
})

test('ordinary search excludes a known blank from metadata and content hits', async (t) => {
  const h = harness({
    rows: [
      { id: 'session-alpha', updatedAt: 300, cwd: '/ws', blank: false },
      { id: 'session-beta', updatedAt: 200, cwd: '/ws', blank: true },
    ],
    search: async () => ({
      items: [
        { sessionId: 'session-beta', snippet: 'needle hidden blank content' },
        { sessionId: 'session-alpha', snippet: 'needle visible content' },
      ],
      hasMore: false,
    }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('needle visible content'))
  assert.ok(h.view().includes('alpha'))
  assert.ok(!h.view().includes('beta'), 'a content hit cannot reintroduce a known blank')
  assert.ok(!h.view().includes('needle hidden blank content'))
})

test('unknown hit ids are ignored and subagent hits never enter the browser', async (t) => {
  const h = harness({
    rows: [...rows(), { id: 'session-child', updatedAt: 100, cwd: '/ws', origin: 'subagent' }],
    search: async () => ({
      items: [
        { sessionId: 'session-ghost', snippet: 'needle ghost' },
        { sessionId: 'session-child', snippet: 'needle child' },
        { sessionId: 'session-alpha', snippet: 'needle alpha' },
      ],
      hasMore: false,
    }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('needle alpha'))
  const view = h.view()
  assert.ok(!view.includes('ghost'), 'an unknown hit id must not create a row')
  assert.ok(!view.includes('child'), 'a subagent hit must not enter the human Session Browser')
  assert.ok(view.includes('alpha'), 'the known main-row hit must merge')
})

test('search results are global: the browse scope never hides Host hits (review P1)', async (t) => {
  // The Host returns a bounded GLOBAL top-20. If the top 20 all belong to
  // /other and the real current-workspace match ranks 21st, the old
  // Current-directory post-filter would hide it. The search projection
  // must show Host hits from ANY workspace.
  const h = harness({
    rows: [
      { id: 'session-here', updatedAt: 300, cwd: '/ws' },
      { id: 'session-there', updatedAt: 200, cwd: '/other' },
    ],
    search: async () => ({
      items: [
        { sessionId: 'session-here', snippet: 'needle here' },
        { sessionId: 'session-there', snippet: 'needle there' },
      ],
      hasMore: false,
    }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('needle here'))
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'), 'a query must enter the global search projection')
  assert.ok(view.includes('there'), 'a Host hit from another workspace must be visible in the search view')
  assert.ok(view.includes('here'), 'a Host hit from the current workspace must be visible too')
})

test('rapid query changes abort the superseded search and only the latest result refreshes', async (t) => {
  let resolveFoo!: (page: SessionContentSearchPage) => void
  const fooSignal: AbortSignal[] = []
  const h = harness({
    rows: rows(),
    search: async (query, signal) => {
      if (query === 'foo') {
        fooSignal.push(signal!)
        return new Promise<SessionContentSearchPage>(resolve => { resolveFoo = resolve })
      }
      return { items: [{ sessionId: 'session-beta', snippet: 'bar result' }], hasMore: false }
    },
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  // Type 'foo' (search pends), then replace the query with 'bar' before it
  // settles (backspace clears the search box, then the new text types in).
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('foo')
  await waitUntil(() => fooSignal.length === 1)
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('bar')
  await waitUntil(() => h.searchCalls.length === 2)
  assert.equal(fooSignal[0]!.aborted, true, 'the superseded query must abort its in-flight search')
  // The late foo result must not refresh the UI.
  resolveFoo({ items: [{ sessionId: 'session-alpha', snippet: 'stale foo result' }], hasMore: false })
  await new Promise<void>(resolve => setImmediate(resolve))
  await waitUntil(() => h.view().includes('bar result'))
  const view = h.view()
  assert.ok(!view.includes('stale foo result'), 'a late superseded result must never refresh the workspace')
})

test('closing the workspace aborts the in-flight content search', async (t) => {
  let resolveSearch!: (page: SessionContentSearchPage) => void
  const observed: AbortSignal[] = []
  const h = harness({
    rows: rows(),
    search: async (_query, signal) => {
      observed.push(signal!)
      return new Promise<SessionContentSearchPage>(resolve => { resolveSearch = resolve })
    },
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => observed.length === 1)
  // `/search` opens in the editor: the first Esc restores the browse list and
  // the second closes the workspace.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(observed[0]!.aborted, true, 'closing the workspace must abort the pending content search')
  resolveSearch({ items: [{ sessionId: 'session-alpha', snippet: 'late' }], hasMore: false })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(!h.view().includes('late'), 'a late result must not refresh the closed workspace')
})

test('a delayed search failure from a replaced workspace does not notify the new workspace', async (t) => {
  let rejectSearch!: (error: unknown) => void
  const observed: AbortSignal[] = []
  const h = harness({
    rows: rows(),
    search: async (_query, signal) => {
      observed.push(signal!)
      return new Promise<SessionContentSearchPage>((_resolve, reject) => { rejectSearch = reject })
    },
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => observed.length === 1)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(observed[0]!.aborted, true, 'closing the original workspace aborts its search')

  await h.runSessions('')
  await waitUntil(() => h.view().includes('Sessions') && h.view().includes('alpha'))
  const noticeCount = h.notices.length
  rejectSearch(new Error('late failure from the retired workspace'))
  await new Promise<void>(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.equal(h.notices.length, noticeCount, 'the retired workspace cannot notify over its replacement')
  assert.ok(h.view().includes('Sessions'), 'the replacement workspace remains current')
  assert.ok(h.view().includes('alpha'), 'the replacement Session row remains visible')
})

test('a provider failure keeps the local rows and the workspace open', async (t) => {
  const h = harness({
    rows: rows(),
    search: async () => { throw new Error('fts backend exploded') },
  })
  t.after(() => h.app.stop())
  await h.runSearch('alpha')
  await waitUntil(() => h.view().includes('alpha'))
  await waitUntil(() => h.notices.some(notice => notice.text.startsWith('Search failed:')))
  const notice = h.notices.find(entry => entry.text.startsWith('Search failed:'))!
  assert.equal(notice.kind, 'error', 'the provider failure keeps its error classification')
  assert.ok(visibleWidth(notice.text) <= 40, 'the transient error notice stays within the narrow-screen bound')
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'), 'the workspace must stay open after a provider failure')
  assert.ok(view.includes('alpha'), 'local rows must survive a provider failure')
})

test('a delayed content-search failure after a refused resume stays within the 44x20 notice row', async (t) => {
  let rejectSearch!: (error: unknown) => void
  const hostilePath = `/tmp/${'long-directory-'.repeat(12)}(archive)/session.v4.jsonl.zstd`
  const searchError = `session "session-alpha" contains event type "unknown/custom-event" (seq 0) not marked ignorable; refusing to interpret the log (raw log: ${hostilePath})`
  const h = harness({
    rows: rows(),
    search: async () => new Promise<SessionContentSearchPage>((_resolve, reject) => { rejectSearch = reject }),
    switchSession: async () => 'the selected Session refused this open',
  })
  h.vt.resize(44, 20)
  t.after(() => h.app.stop())
  await h.runSearch('alpha')
  await waitUntil(() => h.searchCalls.length === 1 && h.view().includes('alpha'))

  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.notices.some(notice => notice.text.includes('selected Session refused')))
  assert.deepEqual(h.switched, ['session-alpha'], 'the refused row was the only attempted Session open')

  rejectSearch(new Error(searchError))
  await waitUntil(() => h.notices.some(notice => notice.text.startsWith('unknown event ')))
  const notice = h.notices.find(entry => entry.text.startsWith('unknown event '))!
  assert.equal(notice.kind, 'error', 'the provider failure keeps its error classification')
  assert.equal(notice.text, 'unknown event unknown/custom-event', 'the parser reason stays visible')
  assert.ok(visibleWidth(notice.text) <= 40, `the error notice fits the 44-column content row: ${notice.text}`)
  assert.ok(!notice.text.includes(hostilePath), 'the raw-log path is omitted from the visible projection')
  assert.ok(h.diagnostics.some(line => line.includes(searchError)),
    'the full parser error and raw-log path remain in diagnostics')
  await waitUntil(() => h.view().includes(notice.text))
  const painted = h.view()
  assert.equal(painted.split('\n').filter(line => line.includes(notice.text)).length, 1,
    'the identical panel status and transient notice paint only once')
  assert.ok(hostilePath.includes('(archive)'), 'the input includes a legal parenthesized path')
  assert.ok(h.view().includes('Search all workspaces'), 'the refused resume keeps the same search workspace open')
  assert.ok(h.view().includes('alpha'), 'the listed Session row remains visible after the delayed search failure')
  for (const line of h.vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 44, `the 44-column frame does not overflow: ${JSON.stringify(line)}`)
  }
})

test('a projection failure uses the same bounded notice projection at 44x20', async (t) => {
  const hostilePath = `/tmp/${'projection-directory-'.repeat(8)}(archive)/index.sqlite`
  const projectionError = `session "session-alpha" contains event type "unknown/projection-event" (seq 0) not marked ignorable (raw log: ${hostilePath})`
  const h = harness({
    rows: rows(),
    projectionBatch: async () => { throw new Error(projectionError) },
  })
  h.vt.resize(44, 20)
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.notices.some(notice => notice.text.startsWith('unknown event ')))
  const notice = h.notices.find(entry => entry.text.startsWith('unknown event '))!
  assert.equal(notice.kind, 'info', 'projection failure classification stays informational')
  assert.equal(notice.text, 'unknown event unknown/projection-event', 'the parser reason stays visible')
  assert.ok(visibleWidth(notice.text) <= 40, `the projection notice fits the 44-column content row: ${notice.text}`)
  assert.ok(!notice.text.includes(hostilePath), 'the raw-log path is omitted from the visible projection')
  assert.ok(h.diagnostics.some(line => line.includes(projectionError)),
    'the full projection error and raw-log path remain in diagnostics')
  await waitUntil(() => h.view().includes(notice.text))
  const painted = h.view()
  assert.equal(painted.split('\n').filter(line => line.includes(notice.text)).length, 1,
    'the identical panel status and transient notice paint only once')
  assert.ok(hostilePath.includes('(archive)'), 'the input includes a legal parenthesized path')
  assert.ok(h.view().includes('Sessions'), 'the Session Workspace remains visible')
  assert.ok(h.view().includes('alpha'), 'the normal Session row remains visible')
  for (const line of h.vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 44, `the 44-column frame does not overflow: ${JSON.stringify(line)}`)
  }
})

test('hasMore states Refine for more in the fixed context row without a notice or extra status row', async (t) => {
  const h = harness({
    rows: rows(),
    search: async () => ({ items: [{ sessionId: 'session-alpha', snippet: 'needle alpha' }], hasMore: true }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('Refine for more'))
  const frame = h.view().split('\n')
  assert.equal(frame.filter(line => line.includes('Refine for more')).length, 1,
    'the hasMore fact is one context phrase, never a status row or notice')
  assert.ok(!h.notices.some(notice => notice.text === 'More content matches exist — refine the search.'),
    'routine hasMore health is not a transient alert')
  assert.ok(frame.some(line => line.includes('needle alpha')), 'the enriched hit stays painted')
})

test('/resume with a unique match switches without starting a content search', async (t) => {
  const h = harness({ rows: rows() })
  t.after(() => h.app.stop())
  await h.runResume('alpha')
  await waitUntil(() => h.switched.length === 1)
  assert.deepEqual(h.switched, ['session-alpha'])
  await new Promise<void>(resolve => setTimeout(resolve, 400))
  assert.equal(h.searchCalls.length, 0, 'the direct fast path must not start a content search')
})

test('/resume with an ambiguous prefix seeds the same global search and never switches', async (t) => {
  const h = harness({
    rows: [
      { id: 'session-alpha', updatedAt: 300, cwd: '/ws' },
      { id: 'session-alpine', updatedAt: 200, cwd: '/ws' },
    ],
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `hit ${query}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runResume('session-al')
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query, 'session-al',
    'the ambiguous typed text becomes the one canonical Host search query')
  assert.deepEqual(h.switched, [], 'an ambiguous prefix never switches a Session')
  await waitUntil(() => h.view().includes('Search: session-al'))
  assert.ok(h.view().includes('Search all workspaces'), 'the ambiguous /resume stays in the SAME global search')
  // A real edit supersedes the one-shot seed and drives the next Host search.
  h.vt.sendInput('x')
  await waitUntil(() => h.searchCalls.length === 2)
  assert.equal(h.searchCalls[1]!.query, 'session-alx', 'the user edit, not the seed, owns the next search')
  assert.deepEqual(h.switched, [], 'editing the fallback query remains a read')
})

test('/resume with no match keeps the workspace and starts a content search', async (t) => {
  const h = harness({
    rows: rows(),
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `needle in ${query}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runResume('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query, 'needle')
  await waitUntil(() => h.view().includes('needle in needle'))
  assert.ok(h.view().includes('Search all workspaces'), 'the unmatched /resume stays in the SAME fullscreen workspace, in the search projection')
})

test('/sessions foo applies the filter after the list lands and starts a content search', async (t) => {
  const h = harness({
    rows: rows(),
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `needle in ${query}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('needle')
  await waitUntil(() => h.view().includes('alpha'))
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query, 'needle')
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'), 'a /sessions argument must enter the search projection')
  assert.ok(!view.includes('beta'), 'the argument must act as the live filter')
})

test('a query change drops the previous query enrichment immediately', async (t) => {
  let resolveFirst!: (page: SessionContentSearchPage) => void
  const h = harness({
    rows: [
      { id: 'session-one', updatedAt: 300, cwd: '/ws' },
      { id: 'session-two', updatedAt: 200, cwd: '/ws' },
    ],
    search: async (query) => {
      if (query === 'needle') {
        return new Promise<SessionContentSearchPage>(resolve => { resolveFirst = resolve })
      }
      return { items: [], hasMore: false }
    },
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  resolveFirst({ items: [{ sessionId: 'session-one', snippet: 'needle alpha' }], hasMore: false })
  await waitUntil(() => h.view().includes('needle alpha'))
  // Replace the query with 'alpha': the OLD snippet contains 'alpha', so
  // without the clear-on-change fix the stale hit would keep the row
  // visible under the new filter until the new search lands.
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('alpha')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('needle alpha'), 'the previous query hits must not linger under the new filter')
})

test('a malicious snippet with terminal control sequences renders inert', async (t) => {
  const h = harness({
    rows: rows(),
    search: async () => ({ items: [{ sessionId: 'session-alpha', snippet: '\x1b]0;PWNED\x07\u009b2Jneedle' }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  // The complete OSC sequence is removed by the sanitizer, so the row
  // still surfaces through the surviving 'needle' text — with no control
  // bytes and no injected payload.
  await waitUntil(() => h.view().includes('alpha'))
  const view = h.view()
  assert.ok(!view.includes('\x1b'), 'the raw ESC must never reach the terminal')
  assert.ok(!view.includes('\x07'), 'the raw BEL must never reach the terminal')
  assert.ok(!view.includes('\u009b'), 'the raw C1 CSI must never reach the terminal')
  assert.ok(!view.includes('PWNED'), 'the OSC payload must not survive as text')
})

test('a whitespace-only filter never triggers a content search', async (t) => {
  const h = harness({ rows: rows() })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  h.vt.sendInput(' ')
  await h.vt.waitForRender()
  await new Promise<void>(resolve => setTimeout(resolve, 400))
  assert.equal(h.searchCalls.length, 0, 'a whitespace-only filter must not call the Host search')
  assert.equal(
    h.notices.filter(notice => notice.text.startsWith('session content search failed')).length,
    0,
    'a whitespace-only filter must not surface as a search failure',
  )
})

test('a whitespace-padded filter sends the canonical query and still shows the hit (review P1)', async (t) => {
  const h = harness({
    rows: rows(),
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `needle in ${query}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  // Type a leading space, then the query: the Host search must receive
  // the canonical (trimmed) query — never the raw padded text — and the
  // hit must still display (the search projection does not re-filter by
  // the raw input text).
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput(' ')
  h.vt.sendInput('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query, 'needle', 'the Host search must receive the canonical query')
  await waitUntil(() => h.view().includes('needle in needle'))
  assert.ok(h.view().includes('alpha'), 'the Host hit must be visible under the whitespace-padded input')
})

test('an over-long filter still surfaces the Host hit for the searched prefix (review P1)', async (t) => {
  const long = 'x'.repeat(600)
  const h = harness({
    rows: rows(),
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `hit ${query.slice(0, 20)}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput(long)
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query.length, 500, 'the Host search must receive the bounded canonical query')
  // The canonical 500-char query was searched; the hit is in the union and
  // the SelectList renders without a substring re-filter — the row shows.
  await waitUntil(() => h.view().includes('hit x'))
  assert.ok(h.view().includes('alpha'), 'the Host hit for the searched prefix must be visible')
})

test('a malicious provider error message never reaches the terminal raw', async (t) => {
  const h = harness({
    rows: rows(),
    search: async () => { throw new Error('\x1b]0;PWNED\x07boom') },
  })
  t.after(() => h.app.stop())
  await h.runSearch('alpha')
  await waitUntil(() => h.notices.some(notice => notice.text.startsWith('Search failed:')))
  // The notify text itself is sanitized (the notice is captured before
  // rendering), and the RAW write stream must never carry the payload.
  const notice = h.notices.find(entry => entry.text.startsWith('Search failed:'))!
  assert.ok(!notice.text.includes('\x1b'), 'the notice text must be sanitized')
  assert.ok(!notice.text.includes('PWNED'), 'the OSC payload must not survive in the notice')
  await waitUntil(() => h.view().includes('Search failed:'))
  const raw = h.rawWrites.join('')
  assert.ok(!raw.includes('\x1b]0;PWNED'), 'the raw terminal stream must never carry the injected sequence')
})

test('a pre-list whitespace-padded filter is canonicalized before the client cap', async (t) => {
  let resolveList!: (rows: Row[]) => void
  const h = harness({
    list: () => new Promise<Row[]>(resolve => { resolveList = resolve }),
    search: async () => ({ items: [], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await h.vt.waitForRender()
  // Type a leading space + exactly 500 chars while the list pends: the
  // recorded query must be canonicalized (trimmed) BEFORE the 500-unit
  // client cap, so the Host receives the full 500-char query — never a
  // 499-char query with a stray leading space.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput(' ')
  h.vt.sendInput('x'.repeat(500))
  resolveList(rows())
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query.length, 500, 'the Host must receive the full trimmed 500-char query')
  assert.ok(!h.searchCalls[0]!.query.startsWith(' '), 'the Host query must be canonical (no leading space)')
})

test('`/` enters the search editor; Esc restores the browse list', async (t) => {
  const h = harness({ rows: rows() })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  assert.ok(h.view().includes('Up/Down move'), 'the workspace opens in browse state')
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('alpha')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search all workspaces'), 'a query must enter the global search editor')
  assert.ok(h.view().includes('Search: alpha'), 'the raw query text stays in the editor')
  // Esc returns from the editor to the browse list; it never closes a level
  // the user did not open.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Up/Down move'), 'Esc must restore the browse list')
  assert.ok(h.view().includes('alpha'))
})

test('a Host hit displays even when its snippet lacks the query literal (review P1)', async (t) => {
  // DSH only guarantees the snippet is a plain-text excerpt around the
  // match — never that it contains the caller's raw query string. The
  // search projection's membership is the explicit union; the SelectList
  // renders without a substring re-filter, so a Host-authoritative hit is
  // never dropped.
  const h = harness({
    rows: rows(),
    search: async () => ({ items: [{ sessionId: 'session-alpha', snippet: 'found it' }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('found it'))
  const view = h.view()
  assert.ok(view.includes('alpha'), 'the Host hit must be visible in the search projection')
  assert.ok(!view.includes('· needle'), 'the query must never be appended to the description')
})

test('Tab never leaves the search projection while a query is active', async (t) => {
  const h = harness({ rows: rows() })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('alpha')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search all workspaces'))
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  const view = h.view()
  assert.ok(view.includes('Search all workspaces'), 'Tab must not leave the global search while a query is active')
  assert.ok(!view.includes('Workspace scope:'), 'the browse scope selector must not wrap global search results')
})

test('enriched title and preset feed the local metadata search', async (t) => {
  const h = harness({
    rows: rows(),
    projectionBatch: async () => new Map([['session-alpha', { title: 'the fixed title', preset: 'minimal' }]]),
    search: async () => ({ items: [], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('the fixed title'))
  // The raw list rows carry no title/preset — the search projection must
  // match through the enriched metadata (review round 4).
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('fixed')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('the fixed title'), 'a title match must enter the search projection')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('minimal')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('the fixed title'), 'a preset match must enter the search projection')
})

test('a cwd query finds rows through the searchable description', async (t) => {
  const h = harness({
    rows: [
      { id: 'session-aaa', updatedAt: 300, cwd: '/ws' },
      { id: 'session-bbb', updatedAt: 200, cwd: '/other' },
    ],
    search: async () => ({ items: [], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('aaa'))
  // The cwd lives in the group header in the browse view; the search
  // projection must carry it in the searchable description (the SelectList
  // never searches the group — review round 4).
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('/other')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('bbb'), 'a cwd match must be visible in the search projection')
  assert.ok(!h.view().includes('aaa'), 'non-matching rows must stay hidden')
})

test('a malicious cwd never reaches the terminal through the search description', async (t) => {
  const h = harness({
    rows: [{ id: 'session-evil', updatedAt: 300, cwd: '/ws\x1b]0;PWNED\x07' }],
    search: async () => ({ items: [], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await h.vt.waitForRender()
  // The sanitized cwd ('/ws') is searchable, so the row DISPLAYS in the
  // search projection — its group header AND description must carry the
  // sanitized cwd only (the injected OSC must never reach the terminal).
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('/ws')
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('evil'))
  const raw = h.rawWrites.join('')
  assert.ok(!raw.includes('\x1b]0;PWNED'), 'the raw terminal stream must never carry the injected cwd sequence')
  const view = h.view()
  assert.ok(!view.includes('\x1b'), 'the raw ESC must never reach the terminal')
})

test('a malicious session title never reaches the terminal through the workspace row', async (t) => {
  const hostileTitle = 'evil\x1b]0;PWNED\x07\x1b[2J title'
  const h = harness({
    rows: [{ id: 'session-evil-title', updatedAt: 300, cwd: '/ws' }],
    search: async () => ({ items: [], hasMore: false }),
    // The Host title arrives through the projection replay, exactly like the
    // production background title read.
    projectionBatch: async () => new Map([['session-evil-title', { title: hostileTitle, preset: hostileTitle }]]),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('evil'))
  const raw = h.rawWrites.join('')
  assert.ok(!raw.includes('\x1b]0;PWNED'), 'the raw terminal stream must never carry the injected title sequence')
  const view = h.view()
  assert.ok(!view.includes('\x1b'), 'the raw ESC must never reach the terminal')
  assert.ok(view.includes('evil title'), `the readable title text survives the projection:\n${view}`)
})

test('a malicious session id never reaches the terminal through ID-derived meta', async (t) => {
  const hostileId = 'session-ab\u001b]0;PWNED\u0007cd'
  const h = harness({
    rows: [{ id: hostileId, updatedAt: 300, cwd: '/ws' }],
    search: async () => ({ items: [], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('ab'))
  const raw = h.rawWrites.join('')
  assert.ok(!raw.includes('\u001b]0;PWNED'), 'the raw terminal stream must never carry the injected id sequence')
  assert.ok(!h.view().includes('\u001b'), `the painted frame carries no raw ESC:\n${h.view()}`)
  assert.ok(h.view().includes('ab'), 'the readable short-id prefix survives the projection')
})

test('content-only matches keep the Host page order (review P2)', async (t) => {
  // session-a is NEWER (list order a, b), but the Host page returns
  // [b, a] — the content-only rows must follow the Host page order, never
  // the newest-first list order.
  const h = harness({
    rows: [
      { id: 'session-a', updatedAt: 300, cwd: '/ws' },
      { id: 'session-b', updatedAt: 200, cwd: '/ws' },
    ],
    search: async () => ({
      items: [
        { sessionId: 'session-b', snippet: 'needle b' },
        { sessionId: 'session-a', snippet: 'needle a' },
      ],
      hasMore: false,
    }),
  })
  t.after(() => h.app.stop())
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('needle b'))
  const lines = h.view().split('\n')
  const bIndex = lines.findIndex(line => line.includes('needle b'))
  const aIndex = lines.findIndex(line => line.includes('needle a'))
  assert.ok(bIndex >= 0 && aIndex >= 0, 'both content-only hits must display')
  assert.ok(bIndex < aIndex, 'the Host page order must be preserved (b before a)')
})

test('the fullscreen search frame keeps the action bar on the last physical row', async (t) => {
  // Many main rows fill the list budget; the global editor and its results
  // share the same frame, so the Esc row must stay reachable and the frame
  // must never paint past the granted height.
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `session-${i}`, updatedAt: 1_000_000_000_000 + i, cwd: `/ws-${i}` }))
  const h = harness({ rows: many, search: async () => ({ items: [], hasMore: false }) })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('Sessions · 30'))
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('session')
  await h.vt.waitForRender()
  await waitUntil(() => h.view().includes('Search all workspaces'))
  const lines = h.view().split('\n')
  assert.ok(lines.length <= 24, `the frame must never exceed the 24-row budget:\n${h.view()}`)
  assert.ok(lines[lines.length - 1]!.includes('Esc'), 'the Esc action must stay on the last physical row')
  assert.ok(lines.some(line => line.includes('Search: session')), 'the global editor must be painted')
  assert.ok(lines.some(line => line.includes('/ws-')), 'at least one matching result must be painted')
})

test('a raw edit that does not change the canonical query does not restart the search', async (t) => {
  const h = harness({
    rows: rows(),
    search: async () => ({ items: [{ sessionId: 'session-alpha', snippet: 'needle found' }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  // Padding whitespace around the same term: the canonical is unchanged,
  // so the identical Host search must NOT be aborted/restarted.
  h.vt.sendInput(' ')
  await h.vt.waitForRender()
  await new Promise<void>(resolve => setTimeout(resolve, 400))
  assert.equal(h.searchCalls.length, 1, 'an unchanged canonical query must not restart the Host search')
})

test('opening /sessions, filtering, closing and /search never switch the Session (read-only browsing)', async (t) => {
  const h = harness({ rows: rows() })
  t.after(() => h.app.stop())
  // Opening the browser is a READ: it must not call switchSession at all, which
  // is the only navigation path that can stop the old owner (the runtime does the
  // exact-owner stop inside switchSession's admission).
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  assert.deepEqual(h.switched, [], 'opening /sessions must not switch or stop the current owner')
  // Typing a live filter is still browsing.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('beta')
  await waitUntil(() => h.view().includes('beta'))
  assert.deepEqual(h.switched, [], 'filtering the browser must never switch')
  // Esc returns to the browse list, then closes the workspace (panel-local
  // cancellation): still no Session change.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Up/Down move'))
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.deepEqual(h.switched, [], 'closing the browser must never switch')
  // /search is the SAME read-only browser: searching alone never switches, and
  // opening it supersedes/closes the previous workspace without a navigation.
  await h.runSearch('alpha')
  await waitUntil(() => h.view().includes('alpha'))
  assert.deepEqual(h.switched, [], 'a /search alone must never switch')
})

// ── M5-U-B: the PiTui Presenter renders the read owner's merged results ─────
// The canonical seed is an EDITOR fill, never an input event: it reaches the
// externally-filtered editor, cannot overwrite a user edit and does not mint a
// second query generation (the owner's canonical-equality guard is the primary
// no-restart protection; the no-restart contract itself is covered by the
// pre-existing canonical no-op case).

test('a typed query replaces the command seed as the one search identity', async (t) => {
  const h = harness({
    rows: rows(),
    search: async (query) => ({ items: [{ sessionId: 'session-alpha', snippet: `hit ${query}` }], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  // Replace the seeded text with a real edit: only the user's query may drive
  // the Host search from here on.
  for (let i = 0; i < 'needle'.length; i += 1) h.vt.sendInput('\x7f')
  h.vt.sendInput('alpha')
  await waitUntil(() => h.searchCalls.length === 2)
  assert.equal(h.searchCalls[1]!.query, 'alpha', 'the user edit becomes the canonical query')
})

test('the one-shot seed fills the search editor when no row matches', async (t) => {
  // No metadata match and an empty Host page: the ONLY place the query text can
  // appear is the externally-filtered search editor, so this asserts the editor
  // seed itself (a Host search still runs from the owner's canonical query).
  const h = harness({
    rows: rows(),
    search: async () => ({ items: [], hasMore: false }),
  })
  t.after(() => h.app.stop())
  await h.runSessions('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('Search all workspaces'))
  await h.vt.waitForRender()
  const view = h.view()
  assert.ok(view.includes('Search: needle'), `the one-shot seed must be visible in the search editor:\n${view}`)
  assert.ok(!view.includes('session-alpha'), 'the seed alone never invents a metadata row')
  assert.ok(!view.includes('session-beta'), 'the seed alone never invents a metadata row')
})
