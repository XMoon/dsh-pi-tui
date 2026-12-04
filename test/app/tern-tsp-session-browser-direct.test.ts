/** A persisted main Session from the real Direct Reader reaches the production TSP Browser. */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import test from 'node:test'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { connect, type PickerGroup } from '@stencil-hq/tern'
import { join } from 'node:path'
import { mountTspRenderer } from '../../src/tui/tsp/session.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import type {
  SessionBrowserPanelRequest,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
  SessionBrowserResumeIntent,
} from '../../src/app/command/session-browser-presentation.ts'
import { DirectSessionReader } from '../../src/runtime/direct/session-direct.ts'
import { findSessionMatch, workspaceKey } from '../../src/tui/pickers/sessions.ts'
import type { DurableModelSelectionReader } from '../../src/runtime/direct/model-selection-direct.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import { createDirectTspFixture, waitFor, waitForAsync, waitForInputDelivery } from '../support/direct-tsp-fixture.ts'
import { unconfiguredSessionWorkspaceFacts } from '../support/session-workspace-facts-fake.ts'
import { pickerNode, pickerProps, sendPickerAction, sendSelect, wireNodes } from '../support/tsp-picker-wire.ts'

const BROWSER = 'session-browser-'
const props = (pane: TspPane): Record<string, unknown> => pickerProps(pane, BROWSER)

test('REAL_DIRECT_HEADLESS: persisted main Session → DirectSessionReader → production TSP Presenter', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, {
    persistedBlankSession: { id: 'blank-live-1' },
  })
  const diag = createDiag({ stderrLevel: 'off' })
  let pane: TspPane | undefined
  let renderer: ReturnType<typeof mountTspRenderer> | undefined
  let owner: ReturnType<typeof createSessionBrowserReadOwner> | undefined
  try {
    await waitFor('the Direct runner owns its TSP pane', () => fixture.pane.output.text().includes('dock.composer'))
    // The Browser is mounted without resuming the persisted row: this exercises
    // the cold, released main Session exactly as DirectSessionReader exposes it.
    const browserPane = installTspPane({ sessionBrowser: true })
    pane = browserPane
    const directReader = new DirectSessionReader(
      fixture.ctx,
      undefined,
      {
        durableProjectionForSession: (): ReturnType<DurableModelSelectionReader['durableProjectionForSession']> => ({
          lastUsed: null,
          next: null,
        }),
      },
    )
    const directRows = await directReader.list(undefined)
    assert.ok(directRows?.some((entry) => entry.id === 'blank-live-1'),
      'the official Direct semantic list contains the main Session materialized by persistence')

    const session = await connect({ timeout: 500, exitHooks: false })
    assert.ok(session)
    renderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit() {}, onFatal: (error) => assert.fail(String(error)) })
    renderer.bindInput({
      exit() {},
      cancel() {},
      submit: () => assert.fail('the read-only Browser must not submit'),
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
    assert.ok(browserPresentation)
    owner = createSessionBrowserReadOwner({
      reader: directReader,
      presentation: browserPresentation,
      captureSubject: () => ({
        subject: {
          currentSessionId: undefined,
          currentCwd: fixture.workRoot,
          isCurrent: () => true,
        },
        scope: { sessionId: undefined } as SessionScope,
      }),
      diag,
      sessionId: () => 'blank-live-1',
    })
    owner.open()
    await waitFor('the persisted Direct row reaches the TSP picker', () =>
      (props(browserPane).items as Array<{ readonly id?: string }> | undefined)
        ?.some((item) => item.id === 'session:blank-live-1') === true)
    assert.equal(pickerNode(browserPane, BROWSER)?.p.selected, 'session:blank-live-1')
    assert.deepEqual(pickerNode(browserPane, BROWSER)?.p.current, [], 'the read-only sessionless Browser does not invent a Current marker')
    assert.equal(props(browserPane).layout, 'tree')
    assert.equal(props(browserPane).scopes, undefined, 'the retired scope selector is not rendered')
  } finally {
    owner?.dispose()
    diag.dispose()
    await renderer?.dispose()
    pane?.restore()
    await fixture.settle()
  }
})

test('REAL_DIRECT_HEADLESS: legacy persisted Fork headers stay flat roots across workspace runs', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, {
    persistedBlankSession: { id: 'blank-live-1' },
  })
  const otherWorkspace = join(fixture.workRoot, 'other-workspace')
  mkdirSync(otherWorkspace, { recursive: true })
  const persistence = fixture.ctx.get('sessionPersistence') as unknown as {
    create(header: unknown, options?: unknown): Promise<{
      flush(options?: unknown): Promise<void>
      close(): Promise<void>
    }>
  }
  const now = Date.now()
  // Persist isolated parentSession/isSeeded headers through the authoritative
  // storage service. The CWD split models imported/legacy cross-workspace
  // metadata, not a live user session or a call to SessionStore.fork(). rc.1
  // ordinary fork children are independent Sessions, so these legacy headers
  // must NOT fabricate a Tree edge.
  for (const header of [
    {
      id: 'lineage-cross-child',
      cwd: otherWorkspace,
      parentSession: 'blank-live-1',
      createdAt: now - 2_000,
      version: SESSION_FORMAT_VERSION,
      isSeeded: true,
    },
    {
      id: 'lineage-return-child',
      cwd: fixture.workRoot,
      parentSession: 'lineage-cross-child',
      createdAt: now - 1_000,
      version: SESSION_FORMAT_VERSION,
      isSeeded: true,
    },
  ]) {
    const handle = await persistence.create(header, { inheritedEventCount: 0 })
    await handle.flush()
    await handle.close()
  }

  const diag = createDiag({ stderrLevel: 'off' })
  let pane: TspPane | undefined
  let renderer: ReturnType<typeof mountTspRenderer> | undefined
  let owner: ReturnType<typeof createSessionBrowserReadOwner> | undefined
  try {
    const directReader = new DirectSessionReader(
      fixture.ctx,
      undefined,
      {
        durableProjectionForSession: (): ReturnType<DurableModelSelectionReader['durableProjectionForSession']> => ({
          lastUsed: null,
          next: null,
        }),
      },
    )
    const directRows = await directReader.list(undefined)
    assert.ok(directRows)
    const directById = new Map(directRows.map((entry) => [entry.id, entry]))
    assert.equal(directById.get('blank-live-1')?.cwd, fixture.workRoot)
    assert.equal(directById.get('lineage-cross-child')?.parentSession, 'blank-live-1')
    assert.equal(directById.get('lineage-cross-child')?.cwd, otherWorkspace)
    assert.equal(directById.get('lineage-return-child')?.parentSession, 'lineage-cross-child')
    assert.equal(directById.get('lineage-return-child')?.cwd, fixture.workRoot)

    const browserPane = installTspPane({ sessionBrowser: true })
    pane = browserPane
    const session = await connect({ timeout: 500, exitHooks: false })
    assert.ok(session)
    renderer = mountTspRenderer(session, { copyVisual: async () => false, requestExit() {}, onFatal: (error) => assert.fail(String(error)) })
    renderer.bindInput({
      exit() {},
      cancel() {},
      submit: () => assert.fail('the read-only Browser must not submit'),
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
    assert.ok(browserPresentation)
    owner = createSessionBrowserReadOwner({
      reader: directReader,
      presentation: browserPresentation,
      captureSubject: () => ({
        subject: {
          currentSessionId: 'blank-live-1',
          currentCwd: fixture.workRoot,
          isCurrent: () => true,
        },
        scope: { sessionId: 'blank-live-1' } as SessionScope,
      }),
      diag,
      sessionId: () => 'blank-live-1',
    })
    owner.open()
    await waitFor('the Direct parent reaches the TSP Picker', () =>
      (props(browserPane).items as Array<{ readonly id?: string }> | undefined)
        ?.some((item) => item.id === 'session:blank-live-1') === true)
    await waitFor('the flat fallback lists the cross-workspace Fork child without widening a scope', () =>
      (props(browserPane).items as Array<{ readonly id?: string }> | undefined)
        ?.some((item) => item.id === 'session:lineage-return-child') === true)

    const items = props(browserPane).items as Array<Record<string, unknown>>
    const ids = items.map((item) => item.id)
    const lineageIds = ['session:blank-live-1', 'session:lineage-cross-child', 'session:lineage-return-child']
    const positions = lineageIds.map((id) => ids.indexOf(id))
    assert.ok(positions.every(index => index >= 0), 'all three legacy Sessions are listed')
    assert.deepEqual(positions.map((index) => items[index]?.depth), [0, 0, 0],
      'legacy ordinary-fork parentSession metadata does not fabricate a tree edge')
    const order = props(browserPane).order as Array<string | PickerGroup>
    assert.deepEqual(order, ids, 'the flat fallback has no PickerGroup headers and no scope filter')
  } finally {
    owner?.dispose()
    diag.dispose()
    await renderer?.dispose()
    pane?.restore()
    await fixture.settle()
  }
})

test('DirectSessionReader: persisted subagent is excluded from native typed-match targets', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const parentId = 'persisted-parent'
  const childId = 'persisted-child'
  const fixture = await createDirectTspFixture(life, {
    persistedBlankSession: { id: parentId },
    persistedBlankSessions: [{
      id: childId,
      parentSession: parentId,
      origin: 'subagent',
      delegationDepth: 1,
    }],
  })
  const diag = createDiag({ stderrLevel: 'off' })
  let owner: ReturnType<typeof createSessionBrowserReadOwner> | undefined
  try {
    const directReader = new DirectSessionReader(fixture.ctx, undefined, {
      durableProjectionForSession: (): ReturnType<DurableModelSelectionReader['durableProjectionForSession']> => ({
        lastUsed: null,
        next: null,
      }),
    })
    const directRows = await directReader.list(undefined)
    assert.ok(directRows)
    const child = directRows.find((entry) => entry.id === childId)
    assert.equal(child?.origin, 'subagent')
    assert.equal(child?.parentSession, parentId)
    assert.equal(findSessionMatch(directRows, childId)?.id, childId,
      'the unfiltered official corpus contains a match, but Native TSP admission is main-row-only')

    const snapshots: SessionBrowserReadSnapshot[][] = []
    const closed: boolean[] = []
    const presentation: SessionBrowserPresentation = {
      open: () => {
        const index = snapshots.length
        snapshots.push([])
        closed.push(false)
        return {
          isDisposed: () => closed[index]!,
          setSnapshot: (snapshot) => { if (!closed[index]) snapshots[index]!.push(snapshot) },
          close: () => { closed[index] = true },
        }
      },
      notify() {},
    }
    const intents: SessionBrowserResumeIntent[] = []
    owner = createSessionBrowserReadOwner({
      reader: directReader,
      presentation,
      captureSubject: () => ({
        subject: { currentSessionId: undefined, currentCwd: fixture.workRoot, isCurrent: () => true },
        scope: { sessionId: undefined } as SessionScope,
      }),
      diag,
      sessionId: () => parentId,
      onResumeIntent: (intent, _scope, settle) => { intents.push(intent); settle({ kind: 'cancelled' }) },
    })
    const browse = owner.open()
    assert.deepEqual(await browse.settlement, { kind: 'ready' })
    assert.deepEqual(snapshots[0]?.at(-1)?.rows.map((entry) => entry.id), [parentId],
      'the same real Direct list hides the persisted subagent from visible Browser rows')
    browse.close()

    const direct = owner.open({ directMatch: { query: childId, find: findSessionMatch } })
    assert.deepEqual(await direct.settlement, { kind: 'ready' })
    assert.deepEqual(intents, [], 'the hidden persisted child cannot emit a Native TSP Resume intent')
    assert.equal(snapshots[1]?.at(-1)?.query, childId, 'a hidden child ID falls back to the main-only Browser query')
    assert.deepEqual(snapshots[1]?.at(-1)?.rows.map((entry) => entry.id), [parentId])
  } finally {
    owner?.dispose()
    diag.dispose()
    await fixture.settle()
  }
})

/** The SAME composer field the production renderer paints. */
function composerText(pane: Parameters<typeof pickerProps>[0]): string | undefined {
  const composer = wireNodes(pane).find((node) => node.id === 'dock.composer')
  return typeof composer?.p.text === 'string' ? composer.p.text : undefined
}

/** Submit one real composer line and wait for its exact text before Enter. */
async function submitCommand(
  pane: Parameters<typeof pickerProps>[0],
  line: string,
): Promise<void> {
  pane.input.type(line)
  await waitFor(`the composer receives ${line}`, () => composerText(pane) === line)
  pane.input.type('\r')
}

test('REAL_DIRECT_HEADLESS: production F3 pins and unpins the persisted runner Session through the official registry', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, { sessionBrowser: true })
  const { pane } = fixture
  const registry = fixture.ctx.get('workspaceRegistry') as unknown as {
    readonly pinnedSessionIds: readonly string[]
    readonly archivedSessionIds: readonly string[]
    list(): readonly { readonly id: string; readonly sessionIds: readonly string[] }[]
    pinSession(sessionId: string): Promise<void>
    unpinSession(sessionId: string): Promise<void>
    archiveSession(sessionId: string): Promise<void>
    unarchiveSession(sessionId: string): Promise<void>
  }
  const persistence = fixture.ctx.get('sessionPersistence') as unknown as {
    list(): Promise<readonly { readonly header: { readonly id: string } }[]>
    open(id: never, access: 'read'): Promise<{
      read(): Promise<{ readonly events: readonly { readonly type: string; readonly seq?: number }[] }>
      close(): Promise<void>
    }>
  }
  const agents = fixture.ctx.get('agents') as unknown as {
    list(): readonly AgentInfo[]
    resume(options: unknown): Promise<unknown>
    create(options: unknown): Promise<unknown>
  }
  const commands = fixture.ctx.get('commands') as unknown as {
    execute(agent: unknown, line: string, attachments: readonly unknown[], signal?: AbortSignal): Promise<unknown>
  }
  type AgentInfo = { readonly session: { readonly id: string } }
  const sessionIds = async (): Promise<string[]> =>
    (await persistence.list()).map(entry => entry.header.id)
  const waitForSessionCount = async (count: number): Promise<void> =>
    await waitForAsync(`the ${count} persisted Sessions`,
      async () => (await sessionIds()).length === count)
  const readEvents = async (sessionId: string): Promise<readonly { readonly type: string; readonly seq?: number }[]> => {
    const handle = await persistence.open(sessionId as never, 'read')
    try {
      return (await handle.read()).events
    } finally {
      await handle.close()
    }
  }
  const eventCut = async (sessionId: string): Promise<string> => {
    const events = await readEvents(sessionId)
    const last = events.at(-1)
    return `${events.length}:${last?.seq ?? last?.type ?? ''}`
  }
  const waitForTurnEnd = async (sessionId: string): Promise<void> =>
    await waitForAsync(`the ${sessionId} turn/end is durable`,
      async () => (await readEvents(sessionId)).some(event => event.type === 'turn/end'))
  const listRow = (sessionId: string): Record<string, unknown> | undefined =>
    (props(pane).items as Array<Record<string, unknown>>).find(item => item.id === `session:${sessionId}`)
  const badgeOf = (sessionId: string): readonly { readonly text?: unknown }[] => {
    const row = listRow(sessionId)
    return (row?.badges ?? []) as readonly { readonly text?: unknown }[]
  }
  // A narrow test-local call-through over the REAL agents service: the /new
  // acquisition below is the positive control; no mutation verb may acquire,
  // retain or stop an Agent. Restore the exact original methods in finally.
  const originalResume = agents.resume
  const originalCreate = agents.create
  let setupAcquire = 0
  let mutationAcquire = 0
  let phase: 'setup' | 'mutation' = 'setup'
  const recordAcquire = async (
    receiver: unknown,
    original: (this: unknown, ...args: unknown[]) => Promise<unknown>,
    args: unknown[],
  ): Promise<unknown> => {
    if (phase === 'mutation') mutationAcquire += 1
    const value = await original.apply(receiver, args)
    if (phase === 'setup') setupAcquire += 1
    return value
  }
  agents.resume = function (this: unknown, ...args: unknown[]) { return recordAcquire(this, originalResume, args) }
  agents.create = function (this: unknown, ...args: unknown[]) { return recordAcquire(this, originalCreate, args) }

  try {
    await waitForInputDelivery(pane)
    // Seed B, then retire it by creating the current A: both are REAL durable
    // Sessions of the same Workspace, and A alone is the live Host Agent.
    await submitCommand(pane, 'seed the first persisted session')
    await waitFor('the first seed turn completes', () => fixture.modelCalls() === 1)
    await waitForSessionCount(1)
    const afterB = await sessionIds()
    assert.equal(afterB.length, 1)
    const sessionB = afterB[0]!
    await waitForTurnEnd(sessionB)
    await submitCommand(pane, '/new')
    await waitForSessionCount(2)
    assert.ok(setupAcquire > 0, 'the real /new path proves the recorder observes a live Agent acquisition')
    const afterNew = await sessionIds()
    const sessionA = afterNew.find(id => id !== sessionB)!
    await waitFor('the fresh Session owns its live Agent', () =>
      agents.list().some(agent => agent.session.id === sessionA))
    await waitForInputDelivery(pane)
    await submitCommand(pane, 'seed the current session')
    await waitFor('the second seed turn completes', () => fixture.modelCalls() === 2)
    await waitForTurnEnd(sessionA)
    const afterA = await sessionIds()
    assert.equal(afterA.length, 2)
    assert.deepEqual(agents.list().map(agent => agent.session.id), [sessionA],
      'A is the single live current owner; B is parked/persisted')
    const currentAgent = agents.list().find(agent => agent.session.id === sessionA)
    assert.ok(currentAgent, 'the live current Agent is observable')
    phase = 'mutation'
    const workspaceWith = (): { readonly id: string; readonly sessionIds: readonly string[] } | undefined =>
      registry.list().find(workspace => workspace.sessionIds.includes(sessionB) && workspace.sessionIds.includes(sessionA))
    const membersBefore = workspaceWith()
    assert.ok(membersBefore, 'A and B are members of one official Workspace')
    const memberOrder = [...membersBefore.sessionIds]
    const membersSnapshot = registry.list().map(workspace => [...workspace.sessionIds])

    const waitForRows = async (): Promise<void> => {
      await waitFor('both persisted Sessions are listed', () =>
        [sessionA, sessionB].every(id => listRow(id) !== undefined))
    }
    const openBrowser = async (): Promise<void> => {
      await submitCommand(pane, '/sessions')
      await waitFor('the production /sessions Browser opens', () => pickerNode(pane, BROWSER) !== undefined)
      await waitForRows()
    }
    const selectRow = async (sessionId: string): Promise<void> => {
      sendSelect(pane, `session:${sessionId}`, pickerNode(pane, BROWSER)!.id)
      await waitFor(`row ${sessionId} is selected`, () => props(pane).selected === `session:${sessionId}`)
    }
    const openActionsPage = async (): Promise<void> => {
      pane.key('\x1bOR')
      await waitFor('the native Actions page opens', () => props(pane).title === 'Session Actions')
    }
    const choose = async (id: string): Promise<void> => {
      const entry = (props(pane).items as Array<{ id?: string }>).find(item => item.id === id)
      assert.ok(entry, `no ${id} action in ${JSON.stringify((props(pane).items as Array<{ id?: string }>).map(item => item.id))}`)
      sendSelect(pane, id, pickerNode(pane, BROWSER)!.id)
      await waitFor(`the ${id} item is highlighted`, () => props(pane).selected === id)
      sendPickerAction(pane, 'select', BROWSER)
    }

    await openBrowser()
    assert.ok((props(pane).items as Array<{ id?: string }>).some(item => item.id === `workspace:${membersBefore.id}`),
      'the Browser paints the one official Workspace identity containing both Sessions')
    const cutB = await eventCut(sessionB)
    await selectRow(sessionB)
    await openActionsPage()
    assert.ok((props(pane).items as Array<{ id?: string }>).some(item => item.id === 'action:pin'),
      'the unpinned persisted row offers the explicit Pin action')
    await choose('action:pin')
    await waitFor('the official registry durably pins B', () => registry.pinnedSessionIds.includes(sessionB))
    await waitFor('the accepted root follow repaints B leading with the Pinned badge', () => {
      const b = listRow(sessionB)
      const a = listRow(sessionA)
      const items = props(pane).items as Array<Record<string, unknown>>
      return badgeOf(sessionB).some(badge => badge.text === 'Pinned')
        && b !== undefined && a !== undefined && items.indexOf(b) < items.indexOf(a)
    })
    assert.deepEqual(registry.list().map(workspace => [...workspace.sessionIds]), membersSnapshot,
      'pin never changes official membership or folder/session order')
    assert.deepEqual(agents.list().map(agent => agent.session.id), [sessionA],
      'pin acquires no Session writer, owner or navigation')
    assert.equal(fixture.modelCalls(), 2, 'pin dispatches no model/turn work')

    // Unpin through the SAME production F3 route; the official set drives the
    // ordinary order again.
    await selectRow(sessionB)
    await openActionsPage()
    assert.ok((props(pane).items as Array<{ id?: string }>).some(item => item.id === 'action:unpin'),
      'a pinned row offers exactly Unpin')
    assert.ok(!(props(pane).items as Array<{ id?: string }>).some(item => item.id === 'action:pin'),
      'the two pin verbs are never painted together')
    await choose('action:unpin')
    await waitFor('the official registry drops B from the pin set', () => registry.pinnedSessionIds.length === 0)

    // External official writes reach the open Browser through the ONE root
    // follow; the UI does not need a second read or a reopen.
    await registry.pinSession(sessionB)
    await waitFor('an external official pin repaints B with the badge', () =>
      badgeOf(sessionB).some(badge => badge.text === 'Pinned'))
    await registry.unpinSession(sessionB)
    await waitFor('an external official unpin retires the badge', () =>
      !badgeOf(sessionB).some(badge => badge.text === 'Pinned'))

    // Archive removes the pin through the official registry, and Unarchive
    // never restores it.
    await registry.pinSession(sessionB)
    await waitFor('the external pin is durable before the archive', () => registry.pinnedSessionIds.includes(sessionB))
    await registry.archiveSession(sessionB)
    await waitFor('archive clears the pin set', () => registry.pinnedSessionIds.length === 0
      && registry.archivedSessionIds.includes(sessionB))
    await waitFor('the archived row leaves the default Hide corpus', () => listRow(sessionB) === undefined)
    await assert.rejects(registry.pinSession(sessionB), (error: unknown) =>
      (error as { name?: unknown }).name === 'WorkspaceArchivedSessionPinError',
    'the Host archived-pin rejection is the official typed refusal')
    await registry.unarchiveSession(sessionB)
    await waitFor('unarchive restores B without any pin', () =>
      !registry.archivedSessionIds.includes(sessionB) && registry.pinnedSessionIds.length === 0)
    assert.equal(await eventCut(sessionB), cutB, 'B log/event cut is unchanged across pin/unpin/archive')
    assert.deepEqual(workspaceWith()?.sessionIds, memberOrder,
      'all official mutations leave the same Workspace membership and member order')

    // The actual Direct current Session still admits Pin even though its
    // Archive remains capability-limited. Open the Browser through the real
    // registered /sessions command while a nonempty composer draft is retained;
    // the command route deliberately does not touch the composer.
    pane.key('\x1b')
    await waitFor('the Browser closes before the current-draft segment', () => pickerNode(pane, BROWSER) === undefined)
    const draft = 'draft that must survive current pin'
    pane.input.type(draft)
    await waitFor('the composer retains the nonempty draft', () => composerText(pane)?.includes(draft) === true)
    const commandDonesBefore = (await readEvents(sessionA)).filter(event => event.type === 'command/done').length
    await commands.execute(currentAgent, '/sessions', [], new AbortController().signal)
    await waitFor('the registered /sessions entry opens the Browser with the draft retained', () =>
      pickerNode(pane, BROWSER) !== undefined)
    await waitForRows()
    await waitForAsync('the registered command/run + command/done pair is durable before the pin cut',
      async () => (await readEvents(sessionA)).filter(event => event.type === 'command/done').length > commandDonesBefore)
    const cutA = await eventCut(sessionA)
    await selectRow(sessionA)
    await openActionsPage()
    assert.ok((props(pane).items as Array<{ id?: string }>).some(item => item.id === 'action:pin'),
      'the Direct current row still admits the metadata Pin')
    assert.ok(!(props(pane).items as Array<{ id?: string }>).some(item => item.id === 'action:archive'),
      'the Direct current Archive limit is unchanged')
    await choose('action:pin')
    await waitFor('the current Session pins through the official registry', () =>
      registry.pinnedSessionIds.includes(sessionA))
    assert.equal(agents.list().find(agent => agent.session.id === sessionA), currentAgent,
      'pinning the current Session keeps the exact same Agent object')
    await selectRow(sessionA)
    await openActionsPage()
    await choose('action:unpin')
    await waitFor('the current Session unpins', () => registry.pinnedSessionIds.length === 0)
    assert.equal(mutationAcquire, 0, 'pin/unpin/archive never acquire, retain or stop an Agent')
    assert.equal(await eventCut(sessionA), cutA, 'A log/event cut is unchanged across current pin/unpin')
    assert.deepEqual(workspaceWith()?.sessionIds, memberOrder,
      'current pin/unpin leaves the same official Workspace membership and order')
    assert.equal(fixture.modelCalls(), 2, 'the whole pin/unpin/archive round trip dispatched no model work')
    pane.key('\x1b')
    await waitFor('the Browser closes', () => pickerNode(pane, BROWSER) === undefined)
    await waitFor('the retained draft survives the whole current-pin segment', () =>
      composerText(pane)?.includes(draft) === true)
    // A real post-pin turn on the SAME Agent is the positive control that pin
    // did not stop, replace, acquire or retain it. The draft is genuinely usable
    // and the event cut above already proved the metadata verbs did not append
    // a turn.
    const pinRoundEvents = (await readEvents(sessionA)).length
    pane.input.type('\r')
    await waitFor('the retained draft dispatches one real turn on the same current Agent', () =>
      fixture.modelCalls() === 3)
    await waitForAsync('the post-pin turn/end is durable on A', async () => {
      const events = await readEvents(sessionA)
      return events.slice(pinRoundEvents).some(event => event.type === 'turn/end')
    })
    assert.equal(mutationAcquire, 0, 'the post-pin turn reuses the Agent without any acquire/stop')
    assert.deepEqual(agents.list().map(agent => agent.session.id), [sessionA],
      'the post-pin turn leaves the same single live current Agent')
  } finally {
    agents.resume = originalResume
    agents.create = originalCreate
    await fixture.settle()
  }
})

test('REAL_DIRECT_HEADLESS: the selected action writes the current title and refuses a cold target before acquisition', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    officialServices: { sessionTitle: true },
    persistedBlankSession: { id: 'cold-selected' },
  })
  const diag = createDiag({ stderrLevel: 'off' })
  let owner: ReturnType<typeof createSessionBrowserReadOwner> | undefined
  try {
    await waitFor('the Direct runner owns its TSP pane', () => fixture.pane.output.text().includes('dock.composer'))
    const ctx = fixture.ctx as unknown as { get(name: string): unknown }
    const agents = ctx.get('agents') as {
      get(id: string): { readonly session: { readonly id: string }; readonly status: string } | undefined
      list(): readonly { readonly session: { readonly id: string }; readonly status: string }[]
    }
    const sessions = ctx.get('sessions') as { get(id: string): unknown; flush(session: unknown): Promise<void> }
    const persistence = ctx.get('sessionPersistence') as {
      list(): Promise<readonly { header: { id: string } }[]>
      open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown; seq?: number }[] }>; close(): Promise<void> }>
    }
    const readEvents = async (id: string): Promise<readonly { type: string; data?: unknown; seq?: number }[]> => {
      const handle = await persistence.open(id as never, 'read')
      try { return (await handle.read()).events } finally { await handle.close() }
    }
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('create the current selected target')
    await waitFor('the prompt reaches the composer', () => composerText(fixture.pane) === 'create the current selected target')
    fixture.pane.input.type('\r')
    await waitFor('the scripted turn starts', () => fixture.modelCalls() === 1)
    await waitFor('the current Agent finishes the scripted turn', () => agents.list()[0]?.status === 'idle')
    const a = agents.list()[0]!.session.id
    const b = (await persistence.list()).map(row => row.header.id).find(id => id !== a)!
    await sessions.flush(agents.get(a)!.session)

    const { DirectSelectedSessionTitle } = await import('../../src/runtime/direct/selected-session-title-direct.ts')
    const { SessionArchiveActionOwner } = await import('../../src/app/command/session-archive-action.ts')
    const selectedTitle = new DirectSelectedSessionTitle({
      titles: ctx.get('sessionTitle') as never,
      borrowedAgentFor: id => agents.get(id),
      liveAgentFor: id => agents.get(id),
      liveSessionFor: id => sessions.get(id) as { readonly id: string } | undefined,
      exactTitleFor: agent => exactProjection(agent.session.id),
      archiveEligibility: () => 'current',
    })
    const action = new SessionArchiveActionOwner({
      mutation: undefined,
      observation: { archiveState: () => 'current', revision: () => 0 } as never,
      hasUnresolvedContent: () => false,
      currentSessionId: () => a,
      selectedTitle,
      admitCurrent: sessionId => selectedTitle.admitCurrent(sessionId),
      currentRename: (intent, title, liveAdmission, expectedTitle) =>
        selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority, liveAdmission, expectedTitle),
      diag,
    })
    const directReader = new DirectSessionReader(
      ctx,
      {
        sessionOf: (id: never) => sessions.get(id as unknown as string),
        agentOf: (id: never) => agents.get(id as unknown as string),
      },
      { durableProjectionForSession: () => ({ lastUsed: null, next: null }) },
    )
    const exactProjection = (sessionId: string): { readonly title: string | null } | undefined => {
      const agent = agents.get(sessionId)
      if (agent === undefined) return undefined
      const projections = ctx.get('sessionProjections') as
        | { snapshot(session: unknown, keys: readonly string[]): { readonly values?: Readonly<Record<string, unknown>> } | undefined }
        | undefined
      const values = projections?.snapshot(agent.session, ['title'])?.values
      if (values === undefined || !Object.prototype.hasOwnProperty.call(values, 'title')) return undefined
      return values.title === null || typeof values.title === 'string' ? { title: values.title } : undefined
    }
    const exactFacts = {
      ...unconfiguredSessionWorkspaceFacts(),
      openInspector: (sessionId: string) => ({
        read: async () => {
          const exact = exactProjection(sessionId)
          if (exact === undefined) return { kind: 'unavailable' as const, message: 'exact title unavailable' }
          return {
            kind: 'ready' as const,
            data: {
              sessionId,
              asOfSeq: 0,
              titleKnown: true,
              ...(exact.title === null || exact.title === '' ? {} : { title: exact.title }),
            },
          }
        },
        dispose: () => {},
      }),
    }
    const snapshots: SessionBrowserReadSnapshot[] = []
    const probe = {
      open: (request: SessionBrowserPanelRequest) => {
        probeRequest = request
        return { isDisposed: () => false, setSnapshot: (snapshot: SessionBrowserReadSnapshot) => { snapshots.push(snapshot) }, close: () => {} }
      },
      notify: () => {},
    }
    let probeRequest: SessionBrowserPanelRequest | undefined
    owner = createSessionBrowserReadOwner({
      reader: directReader,
      presentation: probe,
      captureSubject: () => ({
        subject: { currentSessionId: a, currentCwd: fixture.workRoot, isCurrent: () => true },
        scope: { sessionId: a } as SessionScope,
      }),
      diag,
      sessionId: () => a,
      sessionWorkspaceFacts: exactFacts,
      onRenameAdmission: target => action.renameAdmission(target),
      onRenameSession: (intent, rawTitle, liveAdmission, exactTitle, signal) =>
        action.rename(intent, rawTitle, liveAdmission, exactTitle, signal),
    })
    owner.open()
    await waitFor('both persisted rows reach the read owner', () => {
      const ids = snapshots.at(-1)?.rows.map(row => row.id) ?? []
      return ids.includes(a) && ids.includes(b)
    })
    const rowB = snapshots.at(-1)!.rows.find(row => row.id === b)!
    assert.equal(rowB.formatStatus, 'current', 'the persisted cold target carries the official current-format fact')

    probeRequest!.onInspectorSelection?.({ sessionId: a, origin: 'browse' })
    await waitFor('the exact Inspector title is ready', () => snapshots.at(-1)?.inspector?.state === 'ready')
    const currentAdmission = probeRequest!.onRenameAdmission!({ sessionId: a, viewRevision: 0, formatStatus: 'current' })
    assert.equal(currentAdmission.kind, 'editable', JSON.stringify(currentAdmission))
    if (currentAdmission.kind !== 'editable') assert.fail('current read-owner admission')
    assert.deepEqual(action.renameAdmission({ sessionId: b, viewRevision: 0, formatStatus: 'current' }),
      { kind: 'open-required', notice: 'Open this session before renaming (Direct mode)' })
    const current = await probeRequest!.onRenameSession!(currentAdmission.intent, '  selected current title ')
    assert.deepEqual(current, { kind: 'renamed', title: 'selected current title', notice: 'Session renamed' })
    await sessions.flush(agents.get(a)!.session)
    const titles = (await readEvents(a)).filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal(titles.length, 1)
    assert.equal((titles[0]!.data as { title: string }).title, 'selected current title')
    assert.equal(agents.get(a)?.session.id, a, 'the current exact Agent survives the selected title write')
    await waitFor('the read owner refresh projects the accepted current title', () =>
      snapshots.at(-1)?.rows.find(row => row.id === a)?.title === 'selected current title')

    const coldEvents = await readEvents(b)
    assert.deepEqual(action.renameAdmission({ sessionId: b, viewRevision: 0, formatStatus: 'current' }),
      { kind: 'open-required', notice: 'Open this session before renaming (Direct mode)' })
    assert.equal(agents.get(b), undefined, 'the cold target acquires no Agent')
    assert.equal((await readEvents(b)).length, coldEvents.length, 'the cold refusal appends no title/turn event')
  } finally {
    owner?.dispose()
    diag.dispose()
    // bounded teardown window owned by the real Direct fixture
    await fixture.settle()
  }
})

test('REAL_DIRECT_HEADLESS: production Actions Rename uses the real Direct composition assembly', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    officialServices: { sessionTitle: true },
  })
  const diag = createDiag({ stderrLevel: 'off' })
  try {
    await waitFor('the Direct runner owns its TSP pane', () => fixture.pane.output.text().includes('dock.composer'))
    await submitCommand(fixture.pane, 'create the production rename target')
    await waitFor('the scripted turn starts', () => fixture.modelCalls() === 1)
    const ctx = fixture.ctx as unknown as { get(name: string): unknown }
    const agents = ctx.get('agents') as unknown as {
      list(): readonly { readonly session: { readonly id: string }; readonly status: string }[]
      get(id: string): { readonly session: { readonly id: string } } | undefined
    }
    const sessions = ctx.get('sessions') as unknown as {
      flush(session: unknown): Promise<void>
    }
    const persistence = ctx.get('sessionPersistence') as unknown as {
      open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>; close(): Promise<void> }>
    }
    await waitFor('the current Agent is idle', () => agents.list()[0]?.status === 'idle')
    const currentId = agents.list()[0]!.session.id
    const titleService = ctx.get('sessionTitle') as unknown as {
      rename(session: unknown, title: string): { readonly title: string; readonly eventSeq: number }
    }
    titleService.rename(agents.get(currentId)!.session, 'Production seed')
    await sessions.flush(agents.get(currentId)!.session)

    await submitCommand(fixture.pane, '/sessions')
    await waitFor('the production Browser opens', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    const entry = (props(fixture.pane).items as Array<{ id?: string }>).find(item => item.id === `session:${currentId}`)
    assert.ok(entry, JSON.stringify((props(fixture.pane).items as Array<{ id?: string }>).map(item => item.id)))
    sendSelect(fixture.pane, String(entry!.id), pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the current Session row is selected', () => props(fixture.pane).selected === `session:${currentId}`)
    await waitFor('the exact Inspector cut is painted in the current frame', () => {
      const preview = wireNodes(fixture.pane)
        .filter(node => node.id.includes('session-browser-preview'))
        .map(node => typeof node.p.text === 'string' ? node.p.text : JSON.stringify(node.p))
        .join(' ')
      return !preview.includes('Loading statistics') && preview.includes('Model & Context')
    })
    fixture.pane.key('\x1bOR')
    await waitFor('the production Actions page opens', () => String(props(fixture.pane).title) === 'Session Actions')
    assert.ok((props(fixture.pane).items as Array<{ label?: string }>).some(item => item.label === 'Rename session [R]'),
      JSON.stringify((props(fixture.pane).items as Array<{ label?: string }>).map(item => item.label)))
    sendSelect(fixture.pane, 'action:rename', pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the Rename action is highlighted', () => props(fixture.pane).selected === 'action:rename')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the production Rename editor opens', () => String(props(fixture.pane).title) === 'Rename session')
    assert.equal(props(fixture.pane).query, 'Production seed')
    await fixture.pane.input.type(' updated')
    await waitFor('the production editor receives the raw edit', () => props(fixture.pane).query === 'Production seed updated')
    fixture.pane.input.type('\r')
    await waitFor('the production editor closes after save', () => String(props(fixture.pane).title) !== 'Rename session')
    await sessions.flush(agents.get(currentId)!.session)
    const handle = await persistence.open(currentId as never, 'read')
    let events: readonly { type: string; data?: unknown }[] = []
    try { events = (await handle.read()).events } finally { await handle.close() }
    const titles = events.filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal((titles.at(-1)?.data as { title?: string } | undefined)?.title, 'Production seed updated')

    // An exact title change AFTER editor admission but from outside the editor
    // must be re-proved at the actual sink; the earlier accepted cut may be
    // cleared/refreshing by its own source invalidation.
    titleService.rename(agents.get(currentId)!.session, 'External changed before edit')
    await sessions.flush(agents.get(currentId)!.session)
    if (pickerNode(fixture.pane, BROWSER) === undefined) await submitCommand(fixture.pane, '/sessions')
    await waitFor('the Browser reopens for the exact-title change', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    sendSelect(fixture.pane, `session:${currentId}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the exact-title row is selected', () => props(fixture.pane).selected === `session:${currentId}`)
    await waitFor('the exact title is painted before the stale edit', () => {
      const preview = wireNodes(fixture.pane)
        .filter(node => node.id.includes('session-browser-preview'))
        .map(node => typeof node.p.text === 'string' ? node.p.text : JSON.stringify(node.p))
        .join(' ')
      return !preview.includes('Loading statistics') && preview.includes('Model & Context')
        && preview.includes('External changed before edit')
    })
    fixture.pane.key('\x1bOR')
    await waitFor('the stale-edit Actions page opens', () => String(props(fixture.pane).title) === 'Session Actions')
    sendSelect(fixture.pane, 'action:rename', pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the stale-edit Rename action is highlighted', () => props(fixture.pane).selected === 'action:rename')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the stale-edit editor opens on the old exact title', () => String(props(fixture.pane).title) === 'Rename session'
      && props(fixture.pane).query === 'External changed before edit')
    titleService.rename(agents.get(currentId)!.session, 'External changed while editing')
    await sessions.flush(agents.get(currentId)!.session)
    await fixture.pane.input.type(' must not write')
    await waitFor('the stale raw edit paints', () => props(fixture.pane).query === 'External changed before edit must not write')
    fixture.pane.input.type('\r')
    await waitFor('the stale exact-title Save leaves the editor', () => String(props(fixture.pane).title) !== 'Rename session')
    await sessions.flush(agents.get(currentId)!.session)
    const staleHandle = await persistence.open(currentId as never, 'read')
    let staleEvents: readonly { type: string; data?: unknown }[] = []
    try { staleEvents = (await staleHandle.read()).events } finally { await staleHandle.close() }
    const staleTitles = staleEvents.filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal((staleTitles.at(-1)?.data as { title?: string } | undefined)?.title, 'External changed while editing',
      'the stale editor write reaches no official title sink')
    assert.ok(!staleTitles.some(event => (event.data as { title?: string }).title === 'External changed before edit must not write'))

    // A fresh exact admission after the stale still writes normally.
    if (pickerNode(fixture.pane, BROWSER) === undefined) await submitCommand(fixture.pane, '/sessions')
    await waitFor('the Browser reopens after the stale', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    sendSelect(fixture.pane, `session:${currentId}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the fresh row is selected', () => props(fixture.pane).selected === `session:${currentId}`)
    await waitFor('the fresh exact title is painted', () => {
      const preview = wireNodes(fixture.pane)
        .filter(node => node.id.includes('session-browser-preview'))
        .map(node => typeof node.p.text === 'string' ? node.p.text : JSON.stringify(node.p))
        .join(' ')
      return !preview.includes('Loading statistics') && preview.includes('Model & Context')
        && preview.includes('External changed while editing')
    })
    fixture.pane.key('\x1bOR')
    await waitFor('the fresh Actions page opens', () => String(props(fixture.pane).title) === 'Session Actions')
    sendSelect(fixture.pane, 'action:rename', pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the fresh Rename action is highlighted', () => props(fixture.pane).selected === 'action:rename')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the fresh editor opens', () => String(props(fixture.pane).title) === 'Rename session')
    assert.equal(props(fixture.pane).query, 'External changed while editing')
    await fixture.pane.input.type(' recovered')
    await fixture.pane.input.type('\r')
    await waitFor('the fresh editor closes', () => String(props(fixture.pane).title) !== 'Rename session')
    await sessions.flush(agents.get(currentId)!.session)
    const freshHandle = await persistence.open(currentId as never, 'read')
    let freshEvents: readonly { type: string; data?: unknown }[] = []
    try { freshEvents = (await freshHandle.read()).events } finally { await freshHandle.close() }
    const freshTitles = freshEvents.filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal((freshTitles.at(-1)?.data as { title?: string } | undefined)?.title, 'External changed while editing recovered')
  } finally {
    diag.dispose()
    // bounded teardown window owned by the real Direct fixture
    await fixture.settle()
  }
})
