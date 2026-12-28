/**
 * Session Browser content-search integration (plan §8/§9/§10/§11): /sessions,
 * /resume and /search share ONE Session Workspace lifecycle; Host content
 * search is a 250ms-debounced async augmentation of the local metadata
 * filter — hits merge onto already-listed rows, capability-unavailable and
 * provider failures degrade non-fatally, and close/supersede aborts the
 * pending or in-flight search.
 */

import assert from 'node:assert/strict'
import { visibleWidth } from '@xmoon76/pi-tui'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { test, type TestContext } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CommandId } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import type { Catalog } from '../../src/runtime/catalog-port.ts'
import type { ConfigPort } from '../../src/runtime/config-port.ts'
import type { HostFilePort } from '../../src/runtime/host-file-port.ts'
import type { SessionContentSearchFrame, SessionContentSearchPage, SessionReader } from '../../src/runtime/session-reader-port.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'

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
function harness(t: TestContext, options: {
  rows?: Row[]
  searchStream?: (query: string, signal?: AbortSignal) => AsyncIterable<SessionContentSearchFrame>
  list?: (id: string | undefined, signal?: AbortSignal) => Promise<Row[] | undefined>
  projectionBatch?: () => Promise<Map<string, { title?: string; preset?: string }>>
  switchSession?: (id: string) => Promise<string | undefined>
}): Harness {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  // Record every raw terminal write: terminal-injection assertions must
  // check the write stream, not the viewport (an OSC/CSI payload is
  // consumed by the emulator and may never appear in the view).
  const rawWrites: string[] = []
  const diagnostics: string[] = []
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off', sinks: [{ write: line => diagnostics.push(line) }] })
  life.defer(() => diag.dispose())
  const originalWrite = vt.write.bind(vt)
  vt.write = (data: string) => {
    rawWrites.push(data)
    originalWrite(data)
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { notifyDurationMs: 60_000 })
  life.defer(() => app.dispose())
  app.start()
  const notices: Array<{ text: string; kind: string }> = []
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind = 'info') => {
    notices.push({ text, kind })
    originalNotify(text, kind)
  }
  const state: { agent: Agent | undefined } = { agent: undefined }
  const switched: string[] = []
  const searchCalls: SearchCall[] = []
  const rows = options.rows ?? []
  const searchStream = options.searchStream ?? (async function* () {
    yield { type: 'done' as const, available: true, hasMore: false, complete: true }
  })
  const rawList = options.list ?? (async () => rows)
  const list: SessionReader['list'] = async (id, signal) => {
    const listed = await rawList(id, signal)
    return listed?.map(row => ({ ...row, live: row.live ?? false }))
  }
  const sessionReader: SessionReader = {
    list,
    searchStream: (query: string, signal?: AbortSignal) => {
      searchCalls.push({ query, signal })
      return searchStream(query, signal)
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
    diag,
    ...sessionScopeFacts(() => state.agent, () => 1),
    backendKind: 'remote' as const,
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    policy: unconfiguredPolicyObservation(),
    get currentSessionId() { return state.agent?.session.id },
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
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
    catalog: {
      models: { readDirectory: async () => ({ default: undefined, providers: [], groups: [], errors: [] }), setSessionModel: async () => ({ kind: 'unavailable', reason: 'test' }), readSessionDefault: () => undefined, readLastUsed: () => undefined },
      presets: { list: async () => ({ default: undefined, presets: [] }), selectBlank: async () => ({ kind: 'unavailable', reason: 'test' }) },
      skills: { standing: async () => ({ catalog: { skills: [], complete: true } }), session: async () => ({ catalog: { skills: [], complete: true } }) },
    } as unknown as Catalog,
    config: { configReadiness: () => 'ready' } as unknown as ConfigPort,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: { discover: async () => ({ kind: 'unavailable', reason: 'test' }), canonicalizeMentions: async (_scope: unknown, text: string) => text } as unknown as HostFilePort,
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    requestExit: () => {},
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareTransportMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: new AbortController().signal,
    switchSession: async (id: string): Promise<string | undefined> => {
      switched.push(id)
      return options.switchSession?.(id)
    },
    transitionTo: async <T>(steps: { create: () => Promise<T> }) => ({ ok: true, next: await steps.create() }),
    currentPreset: () => undefined,
    effectivePresetId: undefined,
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    applyFooterSettings: () => {},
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
  registerTuiCommands(runner)
  const def = runner.clientCommands?.get('sessions')
  assert.ok(def?.handler !== undefined, 'sessions handler missing')
  const resumeDef = runner.clientCommands?.get('resume')
  assert.ok(resumeDef?.handler !== undefined, 'resume alias handler missing')
  const searchDef = runner.clientCommands?.get('search')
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
  const h = harness(t, { rows: rows() })
  const result = await h.runSearch('   ')
  assert.deepEqual(result, { kind: 'error', text: 'search needs a query' })
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Search all workspaces'), 'no workspace may open for an empty /search')
  assert.equal(h.searchCalls.length, 0)
})

test('/search renders the authoritative global union in Host page order without re-filtering excerpts', async (t) => {
  const h = harness(t, {
    rows: [
      { id: 'session-needle', updatedAt: 400, cwd: '/ws' },
      { id: 'session-alpha', updatedAt: 300, cwd: '/ws', blank: false },
      { id: 'session-beta', updatedAt: 200, cwd: '/other', blank: false },
      { id: 'session-blank', updatedAt: 100, cwd: '/ws', blank: true },
      { id: 'session-child', updatedAt: 80, cwd: '/ws', origin: 'subagent' },
    ],
    searchStream: async function* () {
      yield* searchPages({
        items: [
          { sessionId: 'session-beta', snippet: 'first excerpt' },
          { sessionId: 'session-alpha', snippet: 'second excerpt' },
          { sessionId: 'session-blank', snippet: 'hidden blank' },
          { sessionId: 'session-child', snippet: 'hidden child' },
          { sessionId: 'session-ghost', snippet: 'hidden foreign hit' },
        ],
        hasMore: true, complete: true,
      })
    },
  })
  await h.runSearch('needle')
  await waitUntil(() => h.view().includes('second excerpt') && h.view().includes('Refine for more'))
  const view = h.view()
  assert.ok(view.includes('Search: needle'))
  assert.ok(view.includes('needle'))
  assert.ok(view.includes('alpha') && view.includes('beta'))
  assert.ok(view.includes('first excerpt'))
  assert.ok(view.indexOf('first excerpt') < view.indexOf('second excerpt'), 'content-only hits follow Host order')
  assert.ok(!view.includes('hidden blank') && !view.includes('hidden child') && !view.includes('hidden foreign hit'))
  assert.deepEqual(h.searchCalls.map(call => call.query), ['needle'])
  assert.deepEqual(h.switched, [])
  assert.equal(view.split('\n').filter(line => line.includes('Refine for more')).length, 1)
  assert.ok(!h.notices.some(notice => notice.text.includes('refine the search')))
})

test('content search unavailable keeps metadata filtering live and states Metadata only without a notice', async (t) => {
  const h = harness(t, { rows: rows(), searchStream: async function* () { yield* searchPages(undefined) } })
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

test('rapid query changes abort the superseded search and only the latest result refreshes', async (t) => {
  let resolveFoo!: (page: SessionContentSearchPage) => void
  const fooSignal: AbortSignal[] = []
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* (query, signal) {
      if (query === 'foo') {
        fooSignal.push(signal!)
        yield* searchPages(await new Promise<SessionContentSearchPage>(resolve => { resolveFoo = resolve }))
        return
      }
      yield* searchPages({ items: [{ sessionId: 'session-beta', snippet: 'bar result' }], hasMore: false, complete: true })
    },
  })
  await h.runSessions('foo')
  await waitUntil(() => fooSignal.length === 1)
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('\x7f')
  h.vt.sendInput('bar')
  await waitUntil(() => h.searchCalls.length === 2)
  assert.equal(fooSignal[0]!.aborted, true, 'the superseded query must abort its in-flight search')
  // The late foo result must not refresh the UI.
  resolveFoo({ items: [{ sessionId: 'session-alpha', snippet: 'stale foo result' }], hasMore: false, complete: true })
  await new Promise<void>(resolve => setImmediate(resolve))
  await waitUntil(() => h.view().includes('bar result'))
  const view = h.view()
  assert.ok(!view.includes('stale foo result'), 'a late superseded result must never refresh the workspace')
})

test('a delayed search failure from a replaced workspace does not notify the new workspace', async (t) => {
  let rejectSearch!: (error: unknown) => void
  const observed: AbortSignal[] = []
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* (_query, signal) {
      observed.push(signal!)
      yield* searchPages(await new Promise<SessionContentSearchPage>((_resolve, reject) => { rejectSearch = reject }))
    },
  })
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
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* () { throw new Error('fts backend exploded') },
  })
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

test('a delayed content-search failure after a refused resume stays within 44x20 without clobbering the resume refusal', async (t) => {
  let rejectSearch!: (error: unknown) => void
  const hostilePath = `/tmp/${'long-directory-'.repeat(12)}(archive)/session.v4.jsonl.zstd`
  const searchError = `session "session-alpha" contains event type "unknown/custom-event" (seq 0) not marked ignorable; refusing to interpret the log (raw log: ${hostilePath})`
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* () {
      yield* searchPages(await new Promise<SessionContentSearchPage>((_resolve, reject) => { rejectSearch = reject }))
    },
    switchSession: async () => 'the selected Session refused this open',
  })
  h.vt.resize(44, 20)
  await h.runSearch('alpha')
  await waitUntil(() => h.searchCalls.length === 1 && h.view().includes('alpha'))

  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.notices.some(notice => notice.text.includes('selected Session refused')))
  assert.deepEqual(h.switched, ['session-alpha'], 'the refused row was the only attempted Session open')

  rejectSearch(new Error(searchError))
  const expectedSearchStatus = 'unknown event unknown/custom-event'
  await waitUntil(() => h.view().includes(expectedSearchStatus))
  assert.equal(h.app.notifyTextForTest(), 'the selected Session refused this open',
    'a late background search failure must not overwrite the foreground resume refusal in the app notice slot')
  assert.ok(!h.notices.some(notice => notice.text.startsWith('unknown event ')),
    'background search failure must not emit a replacing app.notify over an active action notice')
  assert.ok(h.diagnostics.some(line => line.includes(searchError)),
    'the full parser error and raw-log path remain in diagnostics')
  const painted = h.view()
  assert.equal(painted.split('\n').filter(line => line.includes(expectedSearchStatus)).length, 1,
    'the bounded search error paints once in the panel status row')
  assert.ok(!painted.includes(hostilePath) && !painted.includes('(archive)'),
    `the raw-log path is omitted from the visible projection:\n${painted}`)
  assert.ok(painted.includes('the selected Session refused'),
    `the foreground resume refusal remains visible on screen:\n${painted}`)
  assert.ok(painted.includes('Search all workspaces'), 'the refused resume keeps the same search workspace open')
  assert.ok(painted.includes('alpha'), 'the listed Session row remains visible after the delayed search failure')
  for (const line of h.vt.getViewport()) {
    assert.ok(visibleWidth(line) <= 44, `the 44-column frame does not overflow: ${JSON.stringify(line)}`)
  }
})

test('a delayed content-search failure notifies normally once a prior foreground notice clears', async (t) => {
  let rejectSearch!: (error: unknown) => void
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* () {
      yield* searchPages(await new Promise<SessionContentSearchPage>((_resolve, reject) => { rejectSearch = reject }))
    },
    switchSession: async () => 'the selected Session refused this open',
  })
  await h.runSearch('alpha')
  await waitUntil(() => h.searchCalls.length === 1 && h.view().includes('alpha'))

  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.app.notifyTextForTest() === 'the selected Session refused this open')

  h.app.clearNotify()
  assert.equal(h.app.notifyTextForTest(), '', 'the live notice slot is empty after clearNotify')

  rejectSearch(new Error('fts backend exploded'))
  await waitUntil(() => h.app.notifyTextForTest() === 'Search failed: fts backend exploded')
  assert.ok(h.notices.some(notice => notice.kind === 'error' && notice.text === 'Search failed: fts backend exploded'))
  await waitUntil(() => h.view().includes('Search failed: fts backend exploded'))
  const painted = h.view()
  assert.equal(painted.split('\n').filter(line => line.includes('Search failed: fts backend exploded')).length, 1,
    'the panel status and transient notice paint once')
})

test('a projection failure uses the same bounded notice projection at 44x20', async (t) => {
  const hostilePath = `/tmp/${'projection-directory-'.repeat(8)}(archive)/index.sqlite`
  const projectionError = `session "session-alpha" contains event type "unknown/projection-event" (seq 0) not marked ignorable (raw log: ${hostilePath})`
  const h = harness(t, {
    rows: rows(),
    projectionBatch: async () => { throw new Error(projectionError) },
  })
  h.vt.resize(44, 20)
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

test('/resume with an ambiguous prefix seeds the same global search and never switches', async (t) => {
  const h = harness(t, {
    rows: [
      { id: 'session-alpha', updatedAt: 300, cwd: '/ws' },
      { id: 'session-alpine', updatedAt: 200, cwd: '/ws' },
    ],
    searchStream: async function* (query) {
      yield* searchPages({ items: [{ sessionId: 'session-alpha', snippet: `hit ${query}` }], hasMore: false, complete: true })
    },
  })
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

test('a query change drops the previous query enrichment immediately', async (t) => {
  let resolveFirst!: (page: SessionContentSearchPage) => void
  const h = harness(t, {
    rows: [
      { id: 'session-one', updatedAt: 300, cwd: '/ws' },
      { id: 'session-two', updatedAt: 200, cwd: '/ws' },
    ],
    searchStream: async function* (query) {
      if (query === 'needle') {
        yield* searchPages(await new Promise<SessionContentSearchPage>(resolve => { resolveFirst = resolve }))
        return
      }
      yield* searchPages({ items: [], hasMore: false, complete: true })
    },
  })
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  resolveFirst({ items: [{ sessionId: 'session-one', snippet: 'needle alpha' }], hasMore: false, complete: true })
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
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* () {
      yield* searchPages({ items: [{ sessionId: 'session-alpha', snippet: '\x1b]0;PWNED\x07\u009b2Jneedle' }], hasMore: false, complete: true })
    },
  })
  await h.runSearch('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  // The complete OSC sequence is removed by the sanitizer, so the row
  // still surfaces through the surviving 'needle' text — with no control
  // bytes and no injected payload; unclipped text carries no ellipsis.
  await waitUntil(() => h.view().split('\n').some(line => line.includes('Content · needle')))
  const view = h.view()
  assert.ok(!h.rawWrites.join('').includes('\x1b]0;PWNED'), 'the raw terminal sink cannot receive the injected OSC')
  assert.ok(!h.rawWrites.join('').includes('\u009b2J'), 'the raw sink cannot receive the injected C1 CSI')
  assert.ok(!view.includes('\x1b'), 'the rendered excerpt is inert')
  assert.ok(!view.includes('\x07'), 'the raw BEL must never reach the terminal')
  assert.ok(!view.includes('\u009b'), 'the raw C1 CSI must never reach the terminal')
  assert.ok(!view.includes('PWNED'), 'the OSC payload must not survive as text')
})

test('a malicious provider error message never reaches the terminal raw', async (t) => {
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* () { throw new Error('\x1b]0;PWNED\x07boom') },
  })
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
  const h = harness(t, {
    list: () => new Promise<Row[]>(resolve => { resolveList = resolve }),
    searchStream: async function* () {
      yield* searchPages({ items: [{ sessionId: 'session-alpha', snippet: 'bounded excerpt' }], hasMore: false, complete: true })
    },
  })
  await h.runSessions('')
  await h.vt.waitForRender()
  // Type a leading space + exactly 500 chars while the list pends: the
  // recorded query must be canonicalized (trimmed) BEFORE the 500-unit
  // client cap, so the Host receives the full 500-char query — never a
  // 499-char query with a stray leading space.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput(' ')
  h.vt.sendInput('x'.repeat(600))
  resolveList(rows())
  await waitUntil(() => h.searchCalls.length === 1)
  assert.equal(h.searchCalls[0]!.query.length, 500, 'the Host must receive the full trimmed 500-char query')
  assert.equal(h.searchCalls[0]!.query, 'x'.repeat(500))
  await waitUntil(() => h.view().includes('bounded excerpt'))
  assert.ok(h.view().includes('alpha'), 'the presenter must not re-filter the accepted Host result by the raw editor text')
})

test('enriched title and preset feed the local metadata search', async (t) => {
  const h = harness(t, {
    rows: rows(),
    projectionBatch: async () => new Map([['session-alpha', { title: 'the fixed title', preset: 'minimal' }]]),
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  })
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
  const h = harness(t, {
    rows: [
      { id: 'session-aaa', updatedAt: 300, cwd: '/ws' },
      { id: 'session-bbb', updatedAt: 200, cwd: '/other' },
    ],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  })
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
  const h = harness(t, {
    rows: [{ id: 'session-evil', updatedAt: 300, cwd: '/ws\x1b]0;PWNED\x07' }],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  })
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
  const h = harness(t, {
    rows: [{ id: 'session-evil-title', updatedAt: 300, cwd: '/ws' }],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    // The Host title arrives through the projection replay, exactly like the
    // production background title read.
    projectionBatch: async () => new Map([['session-evil-title', { title: hostileTitle, preset: hostileTitle }]]),
  })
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
  const h = harness(t, {
    rows: [{ id: hostileId, updatedAt: 300, cwd: '/ws' }],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  })
  await h.runSessions('')
  await waitUntil(() => h.view().includes('ab'))
  const raw = h.rawWrites.join('')
  assert.ok(!raw.includes('\u001b]0;PWNED'), 'the raw terminal stream must never carry the injected id sequence')
  assert.ok(!h.view().includes('\u001b'), `the painted frame carries no raw ESC:\n${h.view()}`)
  assert.ok(h.view().includes('ab'), 'the readable short-id prefix survives the projection')
})

test('the fullscreen search frame keeps the action bar on the last physical row', async (t) => {
  // Many main rows fill the list budget; the global editor and its results
  // share the same frame, so the Esc row must stay reachable and the frame
  // must never paint past the granted height.
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `session-${i}`, updatedAt: 1_000_000_000_000 + i, cwd: `/ws-${i}` }))
  const h = harness(t, { rows: many, searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } } })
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

test('opening /sessions, filtering, closing and /search never switch the Session (read-only browsing)', async (t) => {
  const h = harness(t, { rows: rows() })
  // Opening the browser is a READ: it must not call switchSession at all (the
  // navigation path that leaves the current owner and opens a target).
  await h.runSessions('')
  await waitUntil(() => h.view().includes('alpha'))
  assert.deepEqual(h.switched, [], 'opening /sessions must not switch the current owner')
  // Typing a live filter is still browsing.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('beta')
  await waitUntil(() => h.view().includes('beta'))
  assert.deepEqual(h.switched, [], 'filtering the browser must never switch')
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search all workspaces'))
  assert.ok(h.view().includes('Search: beta'))
  // From results, Esc returns to the search input, then browse, then closes.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search: beta'))
  assert.ok(h.view().includes('Search all workspaces'))
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Up/Down move'))
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Up/Down move'), 'the browse surface is closed')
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

test('the one-shot seed fills the search editor when no row matches', async (t) => {
  // No metadata match and an empty Host page: the ONLY place the query text can
  // appear is the externally-filtered search editor, so this asserts the editor
  // seed itself (a Host search still runs from the owner's canonical query).
  const h = harness(t, {
    rows: rows(),
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  })
  await h.runSessions('needle')
  await waitUntil(() => h.searchCalls.length === 1)
  await waitUntil(() => h.view().includes('Search all workspaces'))
  await h.vt.waitForRender()
  const view = h.view()
  assert.ok(view.includes('Search: needle'), `the one-shot seed must be visible in the search editor:\n${view}`)
  assert.ok(!view.includes('session-alpha'), 'the seed alone never invents a metadata row')
  assert.ok(!view.includes('session-beta'), 'the seed alone never invents a metadata row')
})
