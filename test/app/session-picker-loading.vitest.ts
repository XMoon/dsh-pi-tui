/**
 * Input-first lifecycle regression for the /sessions fullscreen Session
 * Workspace: the leased screen opens and owns the input BEFORE any Host read
 * settles — Esc works while `list()` pends forever, arrows/search work while a
 * projection batch pends, closing the workspace aborts the scan, a late
 * settlement never refreshes a closed or superseded workspace, and a
 * progressive title refresh neither clears the live search query nor
 * re-triggers a resume.
 * @module @xmoon76/dsh-pi-tui/session-picker-loading.test
 */

import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { test, type TestContext } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { visibleWidth } from '@xmoon76/pi-tui'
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
import type { SessionReader } from '../../src/runtime/session-reader-port.ts'
import type { SessionSwitchOutcome } from '../../src/app/session/runtime.ts'
import type { SessionBrowserPanelRequest, SessionBrowserPresentation, SessionBrowserReadSnapshot } from '../../src/app/command/session-browser-presentation.ts'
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

type ProjectionMap = Map<string, { title?: string; preset?: string }>

interface Harness {
  vt: VirtualTerminal
  app: TuiApp
  runSessions: () => Promise<unknown>
  runResume: (rawInput: string) => Promise<unknown>
  /** The CLI startup entry of the SAME registered `/sessions` body. */
  openSessionBrowser: (request: {
    readonly scope?: 'current' | 'all'
    readonly initialQuery: string
  }) => Promise<import('@deepseek-ai/dsh-commands').CommandResult>
  /** Counts the sessionless Workspace-preflight waits the entry performed. */
  preflight: { calls: number }
  view: () => string
  switched: string[]
  switchScopes: Array<import('../../src/app/session/scope.ts').SessionScope | undefined>
  notices: Array<{ text: string; kind: string }>
}

/** Mount the command surface with an injectable sessionReader. */
function harness(
  t: TestContext,
  sessionReader: SessionReader,
  size: { readonly columns: number; readonly rows: number } = { columns: 80, rows: 24 },
  switchOutcome?: (id: string) => Promise<SessionSwitchOutcome>,
  nativePresentation?: SessionBrowserPresentation,
  currentSessionId?: string,
): Harness {
  const life = testLifecycle({ after: t.onTestFinished })
  const ctx = new Context()
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  life.defer(() => diag.dispose())
  const vt = new VirtualTerminal(size.columns, size.rows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  life.defer(() => app.dispose())
  app.start()
  const notices: Array<{ text: string; kind: string }> = []
  const recordNotify = app.notify.bind(app)
  app.notify = (text, kind = 'info') => {
    notices.push({ text, kind })
    recordNotify(text, kind)
  }
  const state: { agent: Agent | undefined } = {
    agent: currentSessionId === undefined
      ? undefined
      : { session: { id: currentSessionId } } as unknown as Agent,
  }
  const switched: string[] = []
  const switchScopes: Array<import('../../src/app/session/scope.ts').SessionScope | undefined> = []
  const preflight = { calls: 0 }
  const runner: TuiCommandRunner = {
    awaitWorkspacePreflight: async () => { preflight.calls += 1 },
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
    ...(nativePresentation === undefined ? {} : { sessionBrowserPresentation: nativePresentation }),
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
      return undefined
    },
    switchSessionOutcome: async (id: string, scope?: import('../../src/app/session/scope.ts').SessionScope): Promise<SessionSwitchOutcome> => {
      switched.push(id)
      switchScopes.push(scope)
      const outcome = switchOutcome === undefined ? { kind: 'committed' as const, sessionId: id } : await switchOutcome(id)
      // A REAL committed switch publishes the target Session; the captured
      // subject of the workspace open is then stale. Mirror that retirement so
      // the fixture cannot pass by keeping a subject the runtime already left.
      if (outcome.kind === 'committed') state.agent = { session: { id: outcome.sessionId } } as unknown as Agent
      return outcome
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
  const installed = registerTuiCommands(runner)
  const def = runner.clientCommands?.get('sessions')
  assert.ok(def?.handler !== undefined, 'sessions handler missing')
  // /resume registers as its own command carrying the alias handler.
  const resumeDef = runner.clientCommands?.get('resume')
  assert.ok(resumeDef?.handler !== undefined, 'resume alias handler missing')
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
    runSessions: () => invoke(def!.handler, ''),
    runResume: (rawInput: string) => invoke(resumeDef!.handler, rawInput),
    openSessionBrowser: request => installed.openSessionBrowser!(request),
    preflight,
    view: () => vt.getViewport().join('\n'),
    switched,
    switchScopes,
    notices,
  }
}

const pendingList = (): Promise<never> => new Promise(() => {})

test('the workspace opens and Esc cancels while list() pends forever', async (t) => {
  const h = harness(t, {
    list: pendingList,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  const result = await h.runSessions()
  assert.deepEqual(result, { kind: 'success' }, 'the handler must NOT wait for the listing')
  await h.vt.waitForRender()
  const view = h.view()
  assert.ok(view.includes('Loading sessions…'), `the loading frame must be visible without list() settling:\n${view}`)

  // Esc closes the overlay immediately — no listing settlement involved.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Loading sessions…'), 'Esc must close the pending workspace immediately')
  // A second admitted open still has no readable session. Enter on the
  // available Add row may open its directory chooser but cannot resume.
  await h.runSessions()
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.deepEqual(h.switched, [], 'Enter without a Session row never resumes')

})

test('arrows, search, and Esc stay responsive while a projection batch pends', async (t) => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: `session-row${i}`,
    updatedAt: 1_000_000 - i,
    cwd: '/ws',
    live: false,
  }))
  let observedSignal: AbortSignal | undefined
  let settleBatch!: (rows: ProjectionMap) => void
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: (_batch, signal) => {
      observedSignal = signal
      return new Promise<ProjectionMap>(resolve => { settleBatch = resolve })
    },
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  await h.runSessions()
  await waitUntil(() => observedSignal !== undefined && h.view().includes('row0'))

  // Arrow keys move the selection while the first batch is pending.
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  let view = h.view()
  assert.ok(view.includes('row3'), 'the rows stay rendered while enrichment pends')

  // `/` focuses the global editor; typing narrows the corpus (search works
  // mid-enrichment). The list itself never consumes printable bytes.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('row3')
  await h.vt.waitForRender()
  view = h.view()
  assert.ok(view.includes('Search all workspaces'), `the query editor must be visible:\n${view}`)
  assert.ok(view.includes('row3'), `the search filter must apply while enrichment pends:\n${view}`)
  assert.ok(!view.includes('row0'), 'non-matching rows must be filtered mid-enrichment')

  // Esc returns from the query editor to the browse list, then closes it and
  // aborts the pending batch.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Search all workspaces'), 'the first Esc must restore the browse list')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('row3'), 'Esc must close the workspace during pending enrichment')
  assert.equal(observedSignal?.aborted, true, 'Esc aborts the pending scan')
  settleBatch(new Map([['session-row3', { title: 'stale projection result' }]]))
  await new Promise<void>(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('stale projection result'), 'a late projection cannot resurrect the retired surface')
})

test('a listing failure swaps the loading row for the refusal row', async (t) => {
  const h = harness(t, {
    list: async () => undefined,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  await h.runSessions()
  await waitUntil(() => h.view().includes('session persistence unavailable'))
  const view = h.view()
  assert.ok(!view.includes('Loading sessions…'), 'the refusal replaces the loading row')
})

test('an EMPTY readable roster states No readable sessions', async (t) => {
  // The official listing publishes a Session from its header only, so a store
  // whose logs the reader refuses is indistinguishable from an empty one at
  // this layer: the empty roster must not claim there are no stored Sessions
  // (the S2 limited contract). The default 80×24 grant and the 44×20 floor both
  // keep the sentence readable (the plan's 44-column requirement), so the state
  // is measured at both.
  for (const [columns, rows] of [[80, 24], [44, 20]] as const) {
    const h = harness(t, {
      list: async () => [],
      searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
      projectionBatch: async () => new Map(),
      blank: () => undefined, measureContext: () => undefined,
        turnOutline: () => undefined,
        sessionStatus: () => undefined,
    }, { columns, rows })
    try {
      await h.runSessions()
      await waitUntil(() => h.view().includes('No readable sessions'))
      const view = h.view()
      assert.ok(!view.includes('Loading sessions…'), `the empty state replaces the loading row at ${columns}:\n${view}`)
      assert.ok(!/no persisted sessions/iu.test(view), `the empty state never claims there are no stored Sessions:\n${view}`)
      for (const line of h.vt.getViewport()) {
        assert.ok(visibleWidth(line) <= columns, `no empty-state row overflows ${columns} cells: ${JSON.stringify(line)}`)
      }
      assert.ok(view.includes('No readable sessions'), `the whole sentence stays readable at ${columns} columns:\n${view}`)
    } finally {
      // ONE live TuiApp per process: release the slot before the next grant.
      h.app.dispose()
    }
  }
})

test('progressive title enrichment preserves the live search query', async (t) => {
  const rows = [
    { id: 'session-needle', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let calls = 0
  let resolveBatch!: (value: ProjectionMap) => void
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => {
      calls += 1
      if (calls === 1) {
        return new Promise<ProjectionMap>(resolve => { resolveBatch = resolve })
      }
      return new Map()
    },
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  await h.runSessions()
  await waitUntil(() => h.view().includes('needle'))
  // Filter down to one row (`/` focuses the global editor), then let the late
  // title land: the query must survive the refresh and the enriched title must
  // enter the corpus.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('needle')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('other'), 'the filter applies before enrichment')

  resolveBatch(new Map([['session-needle', { title: 'the fixed title' }]]))
  await waitUntil(() => h.view().includes('the fixed title'))
  const view = h.view()
  assert.ok(!view.includes('other'), 'the search query must survive the progressive refresh')
})

test('/resume <arg> is input-first: the overlay opens while list() pends forever', async (t) => {
  const h = harness(t, {
    list: pendingList,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  // The handler awaits the shared listing OUTCOME (old synchronous switch
  // semantics), so fire it without awaiting: the overlay must be visible
  // while it pends.
  const resultPromise = h.runResume('abc')
  await h.vt.waitForRender()
  // The overlay owns the input immediately. The argument must NOT prefill
  // the filter yet — the true Loading row stays visible (never "no
  // matching sessions" while the scan still runs).
  const view = h.view()
  assert.ok(view.includes('Sessions'), `the fullscreen workspace must be open without list() settling:\n${view}`)
  assert.ok(view.includes('Loading sessions…'), `the loading row must be visible behind an unresolved argument:\n${view}`)

  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Loading sessions…'), 'Esc must close the pending /resume workspace immediately')
  const result = await resultPromise
  assert.deepEqual(result, { kind: 'error', text: 'resume cancelled' }, 'Esc during the pending listing cancels the resume')
})

test('/resume <arg> with NO match lists exactly once and keeps the argument as the query', async (t) => {
  const rows = [
    { id: 'session-needle1', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let listCalls = 0
  const h = harness(t, {
    list: async () => {
      listCalls += 1
      return rows
    },
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  // 'eed' is a SUBSTRING of the row label but not an id/prefix match, so
  // the direct fast path finds nothing and the same workspace fills in.
  await h.runResume('eed')
  await waitUntil(() => h.view().includes('needle1'))
  assert.equal(listCalls, 1, 'an unmatched argument must fall back to the SAME workspace, never a second listing')
  const view = h.view()
  assert.ok(!view.includes('other'), 'the argument stays as the live search query (non-matching rows filtered)')

  // The seeded fallback starts in the global editor: the first Esc restores
  // the browse list, the second closes the workspace.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Workspace: '), 'Esc closes the filtered workspace')
})

test('/resume <arg> with a unique match switches after exactly one listing', async (t) => {
  const rows = [
    { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let listCalls = 0
  let searchCalls = 0
  const h = harness(t, {
    list: async () => {
      listCalls += 1
      return rows
    },
    searchStream: async function* () {
      searchCalls += 1
      yield { type: 'done', available: true, hasMore: false, complete: true }
    },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
  })

  await h.runResume('target')
  await waitUntil(() => h.switched.length === 1)
  assert.deepEqual(h.switched, ['session-target'])
  assert.ok(h.switchScopes[0] !== undefined,
    'the typed /resume must pass the SYNCHRONOUSLY captured source scope, never an unscoped switch')
  assert.equal(searchCalls, 0, 'a direct match never opens a content-search operation')
  assert.equal(listCalls, 1, 'the direct fast path resolves against the ONE shared input-first listing')
  await waitUntil(() => !h.view().includes('Workspace: '), 3000)
  assert.deepEqual(h.switched, ['session-target'], 'no further switch may fire after the workspace settles')
})

test('/resume <arg> does not report success until the tracked switch commits', async (t) => {
  const rows = [
    { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let resolveSwitch!: (outcome: SessionSwitchOutcome) => void
  const gate = new Promise<SessionSwitchOutcome>(resolve => { resolveSwitch = resolve })
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, () => gate)

  const result = h.runResume('target') as Promise<{ kind: string; text?: string }>
  await waitUntil(() => h.switched.length === 1)
  let settled = false
  void result.then(() => { settled = true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(settled, false, 'a matched workspace open must not settle the command as success')
  resolveSwitch({ kind: 'failed', message: 'session "session-target" is not available' })
  assert.deepEqual(await result, { kind: 'error', text: 'session "session-target" is not available' })
  assert.deepEqual(h.switched, ['session-target'], 'the tracked switch is dispatched exactly once')
})

test('native /resume awaits the tracked switch outcome, not the matched settlement', async (t) => {
  const rows = [
    { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let resolveSwitch!: (outcome: SessionSwitchOutcome) => void
  const gate = new Promise<SessionSwitchOutcome>(resolve => { resolveSwitch = resolve })
  const presentation: SessionBrowserPresentation = {
    open: () => ({
      isDisposed: () => false,
      setSnapshot: () => {},
      close: () => {},
    }),
    notify: () => {},
  }
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, () => gate, presentation)

  const result = h.runResume('target') as Promise<{ kind: string; text?: string }>
  await waitUntil(() => h.switched.length === 1)
  let settled = false
  void result.then(() => { settled = true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(settled, false, 'the native matched settlement must not settle the command as success')
  resolveSwitch({ kind: 'indeterminate', message: 'the Session was opened but the local surface was superseded' })
  assert.deepEqual(await result, {
    kind: 'error',
    text: 'the Session was opened but the local surface was superseded',
  }, 'a Host-side open with lost local currentness is not reported as success')
})

test('a late native failure from a closed Browser never notifies the reopened context', async (t) => {
  const rows = [
    { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let resolveSwitch!: (outcome: SessionSwitchOutcome) => void
  const gate = new Promise<SessionSwitchOutcome>(resolve => { resolveSwitch = resolve })
  let request: SessionBrowserPanelRequest | undefined
  let snapshot: SessionBrowserReadSnapshot | undefined
  let opens = 0
  const notices: string[] = []
  const presentation: SessionBrowserPresentation = {
    open: (next) => {
      opens += 1
      request = next
      snapshot = undefined
      return {
        isDisposed: () => false,
        setSnapshot: (value) => { snapshot = value },
        close: () => {},
      }
    },
    notify: (message) => { notices.push(message) },
  }
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, () => gate, presentation)

  await h.runSessions()
  await waitUntil(() => snapshot?.rows.some(row => row.id === 'session-target') === true)
  request!.onResumeIntent({ sessionId: 'session-target', currentSessionId: undefined, source: 'enter' })
  await new Promise<void>(resolve => setImmediate(resolve))
  request!.onClose()
  await h.runSessions()
  assert.equal(opens, 2, 'the Browser was closed and reopened before the old switch settled')
  resolveSwitch({ kind: 'failed', message: 'session open failed: lease held' })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(!notices.some(message => message.includes('lease held')),
    'the stale Browser operation must not paint its failure into the new context')
})

test('a native interactive resume failure on the still-current Browser is visible', async (t) => {
  const rows = [
    { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let resolveSwitch!: (outcome: SessionSwitchOutcome) => void
  const gate = new Promise<SessionSwitchOutcome>(resolve => { resolveSwitch = resolve })
  let request: SessionBrowserPanelRequest | undefined
  let snapshot: SessionBrowserReadSnapshot | undefined
  const notices: string[] = []
  const presentation: SessionBrowserPresentation = {
    open: (next) => {
      request = next
      snapshot = undefined
      return { isDisposed: () => false, setSnapshot: (value) => { snapshot = value }, close: () => {} }
    },
    notify: (message) => { notices.push(message) },
  }
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, () => gate, presentation)
  await h.runSessions()
  await waitUntil(() => snapshot?.rows.some(row => row.id === 'session-other') === true)
  request!.onResumeIntent({ sessionId: 'session-other', currentSessionId: undefined, source: 'enter' })
  await new Promise<void>(resolve => setImmediate(resolve))
  resolveSwitch({ kind: 'failed', message: 'session open failed: lease held' })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(notices.some(message => message.includes('lease held')),
    'a failure on the still-current Browser must stay visible')
})

test('a cancelled PiTui direct switch settles the resume command instead of hanging', async (t) => {
  const rows = [
    { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, () => Promise.reject(Object.assign(new Error('switch aborted'), { name: 'AbortError' })))
  const result = h.runResume('target') as Promise<{ kind: string; text?: string }>
  assert.deepEqual(await result, { kind: 'error', text: 'resume cancelled' },
    'a cancelled switch must settle the awaiting resume rather than leave it pending')
})

// ── M5-U-B/M5-U-C: the workspace renders the shared ReadOwner snapshot ──
// The physical workspace stays open while the accepted switch pends; a
// committed outcome retires the captured subject and closes it once, so the
// command-level switch result and the stale
// fence are the only owners of the terminal feedback. These tests exercise the
// REAL PiTui Presenter (no injected native presentation).

const interactiveRows = (): Array<{ id: string; updatedAt: number; cwd: string; live: boolean }> => [
  { id: 'session-target', updatedAt: 20, cwd: '/ws', live: false },
  { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
]

test('an interactive selection stays pending and reports its failed switch exactly once (UB-08/UB-13)', async (t) => {
  let resolveSwitch!: (outcome: SessionSwitchOutcome) => void
  const gate = new Promise<SessionSwitchOutcome>(resolve => { resolveSwitch = resolve })
  const h = harness(t, {
    list: async () => interactiveRows(),
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, () => gate)

  await h.runSessions()
  await waitUntil(() => h.view().includes('target'))
  // The root Add row is the initial cursor of the flat (no official Workspace)
  // tree; Down reaches the first listed Session.
  h.vt.sendInput('\u001b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Opening session…'), 'the accepted intent is pending, never a success')
  assert.ok(h.view().includes('Sessions'), 'the workspace stays open while the switch pends')
  assert.deepEqual(h.switched, ['session-target'], 'the accepted intent dispatches the real switch once')

  // A failed switch keeps the SAME workspace and still owns ONE final result.
  resolveSwitch({ kind: 'failed', message: 'session open failed: lease held' })
  await waitUntil(() => h.notices.some(notice => notice.text.includes('lease held')))
  assert.equal(
    h.notices.filter(notice => notice.text.includes('lease held')).length,
    1,
    'the live workspace keeps exactly one owner for the real failure notice',
  )
  await waitUntil(() => !h.view().includes('Opening session…'))
  assert.ok(h.view().includes('Sessions'), 'a failed switch never hides the authoritative current reading')
  assert.deepEqual(h.switched, ['session-target'], 'a failed switch never retries by itself')
})

test('an interactive selection that commits ends without an error notice', async (t) => {
  const h = harness(t, {
    list: async () => interactiveRows(),
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  await h.runSessions()
  await waitUntil(() => h.view().includes('target'))
  h.vt.sendInput('\u001b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await waitUntil(() => h.switched.length === 1)
  // The committed outcome publishes the target Session: the captured subject
  // retires and the workspace closes exactly once, with no error notice.
  await waitUntil(() => !h.view().includes('Sessions'))
  assert.deepEqual(h.notices, [], 'a committed switch is not an error')
})

test('Enter on the current Session row returns without starting a switch', async (t) => {
  const rows = [
    { id: 'session-currentrow', updatedAt: 20, cwd: '/ws', live: true },
    { id: 'session-otherrow', updatedAt: 10, cwd: '/ws', live: false },
  ]
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  }, undefined, undefined, undefined, 'session-currentrow')

  await h.runSessions()
  await waitUntil(() => h.view().includes('otherrow'))
  assert.ok(h.view().includes('currentr') && h.view().includes('[current]'),
    'the captured current Session carries the title-first identity and the [current] chip')
  assert.ok(h.view().includes('Return [Enter]'), 'the current row advertises its real Return verb')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.deepEqual(h.switched, [], 'the current Session row is a Return, never a resume')
  assert.ok(!h.view().includes('Sessions'), 'Return closes the Browser and restores the previous surface')
  assert.equal(h.app.isFullscreen(), false, 'no fullscreen lease remains after the Return')
})

test('a manual query edit during the listing supersedes the typed /resume direct match (UB-07)', async (t) => {
  const rows = interactiveRows()
  let resolveList!: (value: Array<{ id: string; updatedAt: number; cwd: string; live: boolean }>) => void
  const h = harness(t, {
    list: () => new Promise<Array<{ id: string; updatedAt: number; cwd: string; live: boolean }>>(resolve => { resolveList = resolve }),
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  const result = h.runResume('target') as Promise<{ kind: string; text?: string }>
  await h.vt.waitForRender()
  // A real edit starts at the global editor: `/` focuses it and the printable
  // bytes reach the Input, which supersedes the typed direct match.
  h.vt.sendInput('/')
  await h.vt.waitForRender()
  h.vt.sendInput('zzz')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search all workspaces') && h.view().includes('zzz'),
    'the live edit enters the global search editor while the list still pends')
  resolveList(rows)
  // The command settlement is the authoritative "listing landed" signal: a
  // wrongly admitted direct switch would already have been dispatched
  // synchronously before this promise resolves.
  assert.deepEqual(await result, { kind: 'success' },
    'the unmatched typed resume falls through to the filtered workspace')
  assert.deepEqual(h.switched, [], 'a user-edited query must suppress the typed direct switch')
  await h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
})

test('/resume never switches to a subagent-only target', async (t) => {
  const h = harness(t, {
    list: async () => [
      { id: 'session-childonly', updatedAt: 20, cwd: '/ws', origin: 'subagent' as const, live: false },
    ],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  const result = await (h.runResume('childonly') as Promise<{ kind: string; text?: string }>)
  await h.vt.waitForRender()
  assert.deepEqual(result, { kind: 'success' }, 'the subagent target becomes the initial query, not a switch')
  assert.deepEqual(h.switched, [], 'a subagent row never participates in Resume')
  assert.ok(h.view().includes('Search all workspaces'), 'the unmatched target stays in the SAME fullscreen workspace')
})

test('a late listing from a superseded open never repaints the new workspace', async (t) => {
  let resolveFirst!: (value: Array<{ id: string; updatedAt: number; cwd: string; live: boolean }>) => void
  let calls = 0
  let firstSignal: AbortSignal | undefined
  const h = harness(t, {
    list: (_id, signal) => {
      calls += 1
      if (calls === 1) {
        firstSignal = signal
        return new Promise<Array<{ id: string; updatedAt: number; cwd: string; live: boolean }>>(resolve => { resolveFirst = resolve })
      }
      return Promise.resolve([{ id: 'session-freshrow', updatedAt: 20, cwd: '/ws', live: false }])
    },
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  await h.runSessions()
  await h.vt.waitForRender()
  await h.runSessions()
  await waitUntil(() => h.view().includes('freshrow'))
  assert.equal(calls, 2)
  assert.equal(firstSignal?.aborted, true, 'reopen cancels the superseded listing')
  resolveFirst([{ id: 'session-stalerow', updatedAt: 30, cwd: '/ws', live: false }])
  await new Promise<void>(resolve => setImmediate(resolve))
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('stalerow'), 'the superseded listing must never repaint the new workspace')
  assert.ok(h.view().includes('freshrow'), 'the new workspace keeps its own roster')
})

test('typed /resume against an empty roster reports the same readable-empty state as the workspace', async (t) => {
  // Regression (empty-roster command wording): an empty listing only proves
  // that no Session is READABLE — the official listing publishes a Session
  // from its header, so an unlistable log looks exactly like an empty store
  // here. The command result must carry the same S2 limited-contract wording
  // as the in-workspace status row, never a claim about stored data.
  const h = harness(t, {
    list: async () => [],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  const result = await (h.runResume('anything') as Promise<{ kind: string; text?: string }>)
  assert.deepEqual(result, { kind: 'error', text: 'No readable sessions' })
  assert.ok(!/no persisted sessions/iu.test(result.text ?? ''),
    'the empty roster never claims there are no stored Sessions')
  await waitUntil(() => h.view().includes('No readable sessions'))
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.deepEqual(h.switched, [], 'an empty roster never starts a switch')
})

test('the CLI startup entry opens the SAME Browser with its query and skips the Workspace preflight', async (t) => {
  const rows = [
    { id: 'session-mysql-0001', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-other', updatedAt: 10, cwd: '/ws', live: false },
  ]
  let listCalls = 0
  const h = harness(t, {
    list: async () => {
      listCalls += 1
      return rows
    },
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  const opened = await h.openSessionBrowser({ scope: 'all', initialQuery: 'mysql' })
  assert.deepEqual(opened, { kind: 'success' }, 'the Browser admission resolves without waiting for any Host content read')
  await waitUntil(() => h.view().includes('Search all workspaces') && h.view().includes('mysql'))
  assert.equal(listCalls, 1, 'the SAME read owner lists exactly once')
  assert.equal(h.preflight.calls, 0, 'the CLI startup entry must not wait for the sessionless Workspace preflight')
  assert.deepEqual(h.switched, [], 'a query-only startup never auto-resumes')

  // The seeded query starts in the global editor: the first Esc restores the
  // browse list and the second closes the same workspace.
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Workspace: '), 'Esc closes the startup Browser back to the sessionless Welcome')
  assert.deepEqual(h.switched, [], 'closing the Browser starts no Session and switches nothing')
})

test('a long search failure reaches the transient notice without pre-truncation', async (t) => {
  const message = `${'A'.repeat(50)}MARK-A${'B'.repeat(30)}MARK-B${'C'.repeat(30)}MARK-C${'D'.repeat(40)}END`
  const h = harness(t, {
    list: async () => [{ id: 'session-one', updatedAt: 20, cwd: '/ws', live: false }],
    searchStream: async function* () { throw new Error(message) },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  const opened = await h.openSessionBrowser({ scope: 'all', initialQuery: 'needle' })
  assert.deepEqual(opened, { kind: 'success' }, 'the Browser opens before the Host search settles')
  await waitUntil(() => h.notices.some(notice => notice.kind === 'error'))
  const errors = h.notices.filter(notice => notice.kind === 'error')
  assert.equal(errors.length, 1, `the first search failure emits exactly one notice: ${JSON.stringify(h.notices)}`)
  assert.equal(errors[0]!.text, `Search failed: ${message}`, 'the notice carries the complete safe formatted text')
  assert.ok(errors[0]!.text.includes('MARK-B') && errors[0]!.text.includes('MARK-C'),
    'the notice keeps the distinguishing tail beyond the old 40-char cut')
  await h.vt.waitForRender()
  assert.ok(h.view().includes('Search all workspaces'), 'the live Browser stays mounted and visible after the failed search')
})

test('a bare CLI startup opens Browse All without the Workspace preflight', async (t) => {
  const rows = [
    { id: 'session-alpha', updatedAt: 20, cwd: '/ws', live: false },
    { id: 'session-beta', updatedAt: 10, cwd: '/ws', live: false },
  ]
  const h = harness(t, {
    list: async () => rows,
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
    projectionBatch: async () => new Map(),
    blank: () => undefined, measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
  })

  const opened = await h.openSessionBrowser({ scope: 'all', initialQuery: '' })
  assert.deepEqual(opened, { kind: 'success' })
  await waitUntil(() => h.view().includes('alpha') && h.view().includes('beta'))
  assert.equal(h.preflight.calls, 0, 'browse-all needs no Host Workspace pre-commit')
  assert.ok(!h.view().includes('Search all workspaces'), 'a bare startup opens the browse list, not the search editor')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.ok(!h.view().includes('Workspace: '), 'Esc returns to the sessionless Welcome')
  assert.deepEqual(h.switched, [])
})
