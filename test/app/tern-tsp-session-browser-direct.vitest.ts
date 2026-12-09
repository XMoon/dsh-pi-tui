/** A persisted main Session from the real Direct Reader reaches the production TSP Browser. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { test } from 'vitest'
import { SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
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
import { createDirectTspFixture, DIRECT_TSP_MODEL, DIRECT_TSP_PROVIDER, waitFor, waitForAsync, waitForInputDelivery } from '../support/direct-tsp-fixture.ts'
import { waitForEditableComposer, type ComposerProbeState } from '../support/tsp-composer-readiness.ts'
import { unconfiguredSessionWorkspaceFacts } from '../support/session-workspace-facts-fake.ts'
import { layerNodes, pickerNode, pickerProps, sf, sendActivate, sendPickerAction, sendSelect, wireNodes, type WireNode } from '../support/tsp-picker-wire.ts'

const BROWSER = 'session-browser-'
const props = (pane: TspPane): Record<string, unknown> => pickerProps(pane, BROWSER)

test('REAL_DIRECT_HEADLESS: persisted main Session → DirectSessionReader → production TSP Presenter', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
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
  const life = testLifecycle({ after: t.onTestFinished })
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
  const life = testLifecycle({ after: t.onTestFinished })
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

/** One folded observation of the controlled composer, for the shared probe. */
function composerState(pane: Parameters<typeof pickerProps>[0]): ComposerProbeState {
  const composer = wireNodes(pane).find((node) => node.id === 'dock.composer')
  return {
    text: typeof composer?.p.text === 'string' ? composer.p.text : '',
    cursor: Number(composer?.p.cursor ?? -1),
  }
}

/** The native Rename editor's ONE input node (same-layer `ui.input`), or
 *  `undefined` while it is not painted. */
const renameInput = (pane: Parameters<typeof pickerProps>[0]): WireNode | undefined =>
  layerNodes(pane, BROWSER).find((node) => node.k === 'input' && node.id.includes('session-browser-rename-'))
/** The raw title buffer the native Rename editor currently shows. */
const renameValue = (pane: Parameters<typeof pickerProps>[0]): string | undefined => {
  const value = renameInput(pane)?.p.text
  return typeof value === 'string' ? value : undefined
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
  const life = testLifecycle({ after: t.onTestFinished })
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
    // A persisted row and the live Agent both exist before the projection
    // commit. Wait for the old owner's retirement, then prove the composer
    // fence has lifted; a key typed inside it is dropped, not replayed.
    await waitFor('the fresh Session is the only live Agent', () =>
      agents.list().length === 1 && agents.list()[0]?.session.id === sessionA)
    await waitForEditableComposer(pane, () => composerState(pane))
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

test('REAL_DIRECT_HEADLESS: an ordinary persisted cold target refuses implicit Rename and explicitly opens', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('sb4b-cold-production-')
  const seededIds: string[] = []
  for (const prompt of ['seed ordinary A', 'seed ordinary B']) {
    const seed = await createDirectTspFixture(life, { workRoot })
    try {
      await waitForInputDelivery(seed.pane)
      seed.pane.input.type(prompt)
      await waitFor(`the seed prompt ${prompt} reaches the composer`, () => composerText(seed.pane) === prompt)
      seed.pane.input.type('\r')
      await waitFor(`the seed turn ${prompt} starts`, () => seed.modelCalls() === 1)
      const ctx = seed.ctx as unknown as { get(name: string): unknown }
      const seedAgents = ctx.get('agents') as {
        list(): readonly { readonly session: { readonly id: string }; readonly status: string }[]
      }
      await waitFor(`the seed Agent ${prompt} is idle`, () => seedAgents.list()[0]?.status === 'idle')
      seededIds.push(seedAgents.list()[0]!.session.id)
    } finally {
      // bounded teardown window owned by the real Direct seed fixture
      await seed.settle()
    }
  }
  const [a, b] = seededIds
  assert.ok(a && b && a !== b, 'the two seed runners produced distinct persisted ordinary Sessions')
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    officialServices: { sessionTitle: true },
    workRoot,
  })
  const ctx = fixture.ctx as unknown as { get(name: string): unknown }
  const agents = ctx.get('agents') as {
    get(id: string): { readonly session: { readonly id: string } } | undefined
    resume(this: unknown, options: unknown): Promise<unknown>
    create(this: unknown, options: unknown): Promise<unknown>
  }
  const persistence = ctx.get('sessionPersistence') as {
      open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>; close(): Promise<void> }>
    }
    const readEvents = async (id: string): Promise<readonly { type: string; data?: unknown }[]> => {
      const handle = await persistence.open(id as never, 'read')
      try { return (await handle.read()).events } finally { await handle.close() }
    }
  // A narrow test-local call-through over the REAL agents service (the same
  // technique as the Pin case in this file): the unbound originals are saved
  // and restored exactly, so every acquisition the refusal could cause is
  // observed at the real service seam.
  const originalResume = agents.resume
  const originalCreate = agents.create
  const acquisitions: Array<{ readonly verb: 'resume' | 'create'; readonly sessionId: string }> = []
  agents.resume = function (this: unknown, options: unknown) {
    acquisitions.push({ verb: 'resume', sessionId: String((options as { readonly resumeSessionId?: unknown })?.resumeSessionId) })
    return originalResume.call(this, options)
  }
  agents.create = function (this: unknown, options: unknown) {
    acquisitions.push({ verb: 'create', sessionId: String((options as { readonly sessionId?: unknown })?.sessionId) })
    return originalCreate.call(this, options)
  }
  try {
    await waitForInputDelivery(fixture.pane)
    const bEventsBefore = await readEvents(b)
    assert.equal(agents.get(b), undefined, 'the ordinary B is cold with no Agent')
    assert.ok(bEventsBefore.some(event => event.type === 'user/message'), 'B is a real nonblank persisted Session')

    await submitCommand(fixture.pane, '/sessions')
    await waitFor('the production Browser lists both persisted ordinary Sessions', () =>
      pickerNode(fixture.pane, BROWSER) !== undefined
      && (props(fixture.pane).items as Array<{ id?: string }>).some(item => item.id === `session:${a}`)
      && (props(fixture.pane).items as Array<{ id?: string }>).some(item => item.id === `session:${b}`))
    sendSelect(fixture.pane, `session:${b}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('B is selected as an ordinary current-format cold row', () => props(fixture.pane).selected === `session:${b}`)
    fixture.pane.key('\x1bOR')
    await waitFor('the ordinary cold Actions page opens', () => String(props(fixture.pane).title) === 'Session Actions')
    assert.ok((props(fixture.pane).items as Array<{ label?: string }>).some(item => item.label === 'Rename session [R]'),
      'the ordinary cold row offers Rename')
    const openRequiredNotice = 'Open this session before renaming (Direct mode)'
    const dockText = (): string => wireNodes(fixture.pane)
      .filter(node => node.id.includes('dock'))
      .map(node => typeof node.p.text === 'string' ? node.p.text : JSON.stringify(node.p))
      .join(' ')
    assert.equal(dockText().includes(openRequiredNotice), false,
      'the Open-required notice is not on screen before the Rename action')
    sendSelect(fixture.pane, 'action:rename', pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the ordinary cold Rename is highlighted', () => props(fixture.pane).selected === 'action:rename')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    // The terminal observation is the REAL notice the presenter publishes after
    // it returns to Browse; a missing picker or an ignored action cannot
    // satisfy it.
    await waitFor('the real Open-required notice is published after the action', () =>
      dockText().includes(openRequiredNotice))
    await waitFor('the refusal returns to Browse with the exact cold B still selected', () =>
      String(props(fixture.pane).title) !== 'Session Actions' && props(fixture.pane).selected === `session:${b}`)
    assert.equal(renameInput(fixture.pane), undefined, 'the refusal opens no writable editor')
    assert.equal(agents.get(b), undefined, 'cold Rename acquires no Agent')
    assert.equal(acquisitions.length, 0, 'the settled cold refusal performed zero resume and zero create')
    assert.deepEqual(await readEvents(b), bEventsBefore, 'cold Rename appends no title/turn/queue event')

    if (pickerNode(fixture.pane, BROWSER) === undefined) await submitCommand(fixture.pane, '/sessions')
    await waitFor('the Browser is available for explicit Open', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    sendSelect(fixture.pane, `session:${b}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('B remains selected for explicit Open', () => props(fixture.pane).selected === `session:${b}`)
    sendActivate(fixture.pane, `session:${b}`, pickerNode(fixture.pane, BROWSER)!.id)
    // The positive control: ordinary Open performs exactly one resume of B and
    // zero create, and B becomes the committed current subject.
    const resumesOfB = (): number => acquisitions.filter(call => call.verb === 'resume' && call.sessionId === b).length
    await waitFor('ordinary explicit Open resumes B exactly once and retires the Browser', () =>
      resumesOfB() === 1 && pickerNode(fixture.pane, BROWSER) === undefined)
    // The Browser retires only after the new generation is published; the
    // composer probe additionally proves its hydration fence has lifted.
    await waitForEditableComposer(fixture.pane, () => composerState(fixture.pane))
    // The currentness oracle is the REOPENED Browser's own current marker, not a
    // selected row or an output substring. The existing later step reopens the
    // Browser anyway; observe the marker there instead of opening a second one.
    assert.equal(acquisitions.length, 1, 'the whole segment performed exactly one acquisition')
    assert.equal(resumesOfB(), 1, 'ordinary explicit Open resumed B exactly once')
    assert.equal(acquisitions.filter(call => call.verb === 'create').length, 0, 'ordinary explicit Open created nothing')
    assert.equal(agents.get(b)?.session.id, b)

    // The current positive uses the same ordinary B and the real current writer.
    await submitCommand(fixture.pane, '/sessions')
    await waitFor('the current B Browser opens', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    await waitFor('the reopened Browser paints B as its own current row', () => {
      const current = props(fixture.pane).current
      return Array.isArray(current) && current.includes(`session:${b}`)
    })
    sendSelect(fixture.pane, `session:${b}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the current B row is selected', () => props(fixture.pane).selected === `session:${b}`)
    await waitFor('the current B exact Inspector is painted', () => {
      const preview = wireNodes(fixture.pane)
        .filter(node => node.id.includes('session-browser-preview'))
        .map(node => typeof node.p.text === 'string' ? node.p.text : JSON.stringify(node.p))
        .join(' ')
      return !preview.includes('Loading statistics') && preview.includes('Model & Context')
    })
    fixture.pane.key('\x1bOR')
    await waitFor('the current B Actions page opens', () => String(props(fixture.pane).title) === 'Session Actions')
    sendSelect(fixture.pane, 'action:rename', pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the current B Rename is highlighted', () => props(fixture.pane).selected === 'action:rename')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the current B editor opens', () => renameInput(fixture.pane) !== undefined)
    await fixture.pane.input.type(' ordinary Current Title ')
    await waitFor('the current raw title edit paints', () => renameValue(fixture.pane)?.endsWith(' ordinary Current Title ') === true)
    fixture.pane.input.type('\r')
    await waitFor('the current editor closes after Save', () => renameInput(fixture.pane) === undefined)
    await waitForAsync('the current B durable user title appears exactly once', async () => {
      const events = await readEvents(b)
      return events.filter(event => event.type === 'session/title'
        && (event.data as { source?: { kind?: string } }).source?.kind === 'user').length === 1
    })
    const currentTitles = (await readEvents(b)).filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    const normalized = (currentTitles.at(-1)?.data as { title?: string } | undefined)?.title
    assert.equal(normalized, 'ordinary Current Title', 'the official title sink normalizes the current Save')

    // An explicit same-title Save is still a real user operation, not a
    // title-value CAS: it appends one more official user-title event.
    if (pickerNode(fixture.pane, BROWSER) === undefined) await submitCommand(fixture.pane, '/sessions')
    await waitFor('the Browser reopens for the explicit same-title Save', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    sendSelect(fixture.pane, `session:${b}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the current B row is selected for the same-title Save', () => props(fixture.pane).selected === `session:${b}`)
    await waitFor('the current B exact Inspector is painted for the same-title Save', () => {
      const preview = wireNodes(fixture.pane)
        .filter(node => node.id.includes('session-browser-preview'))
        .map(node => typeof node.p.text === 'string' ? node.p.text : JSON.stringify(node.p))
        .join(' ')
      return !preview.includes('Loading statistics') && preview.includes('Model & Context')
    })
    fixture.pane.key('\x1bOR')
    await waitFor('the same-title Actions page opens', () => String(props(fixture.pane).title) === 'Session Actions')
    sendSelect(fixture.pane, 'action:rename', pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the same-title Rename is highlighted', () => props(fixture.pane).selected === 'action:rename')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the same-title editor prefills the accepted exact title', () => renameValue(fixture.pane) === 'ordinary Current Title')
    fixture.pane.input.type('\r')
    await waitFor('the same-title editor closes after Save', () => renameInput(fixture.pane) === undefined)
    await waitForAsync('the explicit same-title Save appends one more user-title event', async () => {
      const events = await readEvents(b)
      return events.filter(event => event.type === 'session/title'
        && (event.data as { source?: { kind?: string } }).source?.kind === 'user').length === 2
    })
    const sameTitleEvents = (await readEvents(b)).filter(event => event.type === 'session/title'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
    assert.equal((sameTitleEvents.at(-1)?.data as { title?: string } | undefined)?.title, 'ordinary Current Title',
      'explicit same-title Save writes the same normalized title, not a no-op/CAS')
  } finally {
    agents.resume = originalResume
    agents.create = originalCreate
    // bounded teardown window owned by the real Direct production fixture
    await fixture.settle()
  }
})

test('REAL_DIRECT_HEADLESS: production Actions Rename uses the real Direct composition assembly', async (t) => {
  const isUserTitle = (event: { type: string; data?: unknown }): boolean =>
    event.type === 'session/title' && (event.data as { source?: { kind?: string } }).source?.kind === 'user'
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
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
    const readCurrentEvents = async (): Promise<readonly { type: string; data?: unknown }[]> => {
      const handle = await persistence.open(currentId as never, 'read')
      try { return (await handle.read()).events } finally { await handle.close() }
    }
    const titleService = ctx.get('sessionTitle') as unknown as {
      rename(session: unknown, title: string): { readonly title: string; readonly eventSeq: number }
    }
    titleService.rename(agents.get(currentId)!.session, 'Production seed')
    await sessions.flush(agents.get(currentId)!.session)

    // The main composer draft is a SEPARATE owner from the Rename edit buffer:
    // the registered /sessions route opens the Browser with a nonempty draft
    // retained (the already-proven route in this file), and Rename Cancel and
    // Save must both leave it byte-exact and usable afterwards.
    const draft = 'draft kept across the selected rename'
    fixture.pane.input.type(draft)
    await waitFor('the composer holds the nonempty draft', () => composerText(fixture.pane) === draft)
    const commands = ctx.get('commands') as unknown as {
      execute(agent: unknown, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<unknown>
    }
    await commands.execute(agents.get(currentId), '/sessions', [], new AbortController().signal)
    await waitFor('the production Browser opens with the draft retained', () => pickerNode(fixture.pane, BROWSER) !== undefined)
    await waitFor('the Browser lists the current Session', () =>
      (props(fixture.pane).items as Array<{ id?: string }>).some(item => item.id === `session:${currentId}`))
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
    await waitFor('the production Rename editor opens', () => renameInput(fixture.pane) !== undefined)
    assert.equal(renameValue(fixture.pane), 'Production seed')
    // Cancel the edit: nothing is written and the main draft is untouched. The
    // baseline is captured BEFORE the Cancel so a Cancel write would be detected.
    const titlesBeforeCancel = (await readCurrentEvents()).filter(isUserTitle).length
    fixture.pane.key('\x1b')
    await waitFor('Cancel returns to the Actions page without an editor', () =>
      renameInput(fixture.pane) === undefined && props(fixture.pane).selected === 'action:rename')
    assert.equal(composerText(fixture.pane), draft, 'Rename Cancel leaves the main composer draft byte-exact')
    await sessions.flush(agents.get(currentId)!.session)
    assert.equal((await readCurrentEvents()).filter(isUserTitle).length, titlesBeforeCancel,
      'a settled Rename Cancel writes no title')
    // Re-enter and perform the real Save; the typed edit buffer is NOT the draft.
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the production Rename editor reopens', () => renameInput(fixture.pane) !== undefined)
    await fixture.pane.input.type(' updated')
    await waitFor('the production editor receives the raw edit', () => renameValue(fixture.pane) === 'Production seed updated')
    fixture.pane.input.type('\r')
    await waitFor('the production editor closes after save', () => renameInput(fixture.pane) === undefined)
    await sessions.flush(agents.get(currentId)!.session)
    const titles = (await readCurrentEvents()).filter(isUserTitle)
    assert.equal((titles.at(-1)?.data as { title?: string } | undefined)?.title, 'Production seed updated')
    assert.equal(titles.length, titlesBeforeCancel + 1, 'Cancel wrote nothing; Save appended exactly one user title')
    // Back out of Actions and close the Browser: the draft survives the whole
    // journey and is still a usable composer line.
    fixture.pane.key('\x1b')
    await waitFor('Back returns to Browse', () => String(props(fixture.pane).title) !== 'Session Actions')
    assert.equal(composerText(fixture.pane), draft, 'Rename Save leaves the main composer draft byte-exact')
    fixture.pane.key('\x1b')
    await waitFor('the Browser closes', () => pickerNode(fixture.pane, BROWSER) === undefined)
    assert.equal(composerText(fixture.pane), draft, 'the retained draft is still the composer line after Close')
    await waitForInputDelivery(fixture.pane)
    const callsBeforeUse = fixture.modelCalls()
    fixture.pane.input.type('\r')
    await waitFor('the retained draft dispatches one real turn', () => fixture.modelCalls() === callsBeforeUse + 1)

  } finally {
    diag.dispose()
    // bounded teardown window owned by the real Direct fixture
    await fixture.settle()
  }
})

test('REAL_DIRECT_HEADLESS: production Actions Fork publishes one exact child that explicitly opens', async (t) => {
  const isUserTitle = (event: { type: string; data?: unknown }): boolean =>
    event.type === 'session/title' && (event.data as { source?: { kind?: string } }).source?.kind === 'user'
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    officialServices: { sessionTitle: true },
  })
  const ctx = fixture.ctx as unknown as { get(name: string): unknown }
  const agents = ctx.get('agents') as {
    list(): readonly { readonly session: { readonly id: string }; readonly status: string }[]
    get(id: string): { readonly session: { readonly id: string } } | undefined
    create(this: unknown, options: unknown): Promise<unknown>
    resume(this: unknown, options: unknown): Promise<unknown>
  }
  const sessions = ctx.get('sessions') as unknown as {
    flush(session: unknown): Promise<void>
  }
  const persistence = ctx.get('sessionPersistence') as unknown as {
    open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>; close(): Promise<void> }>
  }
  const titles = ctx.get('sessionTitle') as unknown as {
    rename(session: unknown, title: string): { readonly title: string; readonly eventSeq: number }
  }
  const registry = ctx.get('workspaceRegistry') as unknown as {
    list(): readonly {
      readonly id: string
      readonly path: string
      readonly sessionIds: readonly string[]
      attachSession(id: unknown): Promise<void>
    }[]
  }
  const readEvents = async (id: string): Promise<readonly SessionEvent[]> => {
    const handle = await persistence.open(id as never, 'read')
    try { return (await handle.read()).events as readonly SessionEvent[] } finally { await handle.close() }
  }
  const items = (): Array<{ readonly id?: string; readonly label?: string }> =>
    props(fixture.pane).items as Array<{ readonly id?: string; readonly label?: string }>
  const sessionIds = (): string[] => items()
    .map(item => item.id)
    .filter((id): id is string => id !== undefined && id.startsWith('session:'))
    .map(id => id.slice('session:'.length))
  let originalCreate: typeof agents.create | undefined
  let originalResume: typeof agents.resume | undefined
  type ForkChildHandle = {
    readonly agent: { readonly session: { readonly id: string } }
    dispose(): Promise<void>
  }
  let childHandle: ForkChildHandle | undefined
  const requireChild = (): ForkChildHandle => {
    assert.ok(childHandle, 'the child came from the REAL agents.create, not a synthesized id')
    return childHandle
  }
  let childDisposals = 0
  let resumesOfChild = 0
  try {
    await waitFor('the Direct runner owns its TSP pane', () => fixture.pane.output.text().includes('dock.composer'))
    await submitCommand(fixture.pane, 'create the selected fork source A')
    await waitFor('A starts its scripted turn', () => fixture.modelCalls() === 1)
    await waitFor('A is idle', () => agents.list()[0]?.status === 'idle')
    const currentId = agents.list()[0]!.session.id
    titles.rename(agents.get(currentId)!.session, 'Topic (2)')
    await sessions.flush(agents.get(currentId)!.session)
    const workspace = registry.list().find(entry => entry.sessionIds.includes(currentId))
    assert.ok(workspace, 'A has one official Workspace membership')
    // The draft is the SAME Client composer state and must survive the fork.
    const draft = 'draft kept across the selected fork'
    fixture.pane.input.type(draft)
    await waitFor('the composer holds the nonempty draft', () => composerText(fixture.pane) === draft)

    // A real completed turn plus a real durable title, in the SAME Host ctx.
    const sourceId = SessionId('session-selected-fork-source')
    const source = await agents.create({
      sessionId: sourceId,
      meta: { cwd: workspace.path },
      agentOptions: { provider: DIRECT_TSP_PROVIDER, model: DIRECT_TSP_MODEL },
      setup: () => {},
    }) as unknown as {
      readonly agent: {
        readonly session: { readonly id: string }
        followup(message: unknown): void
        whenIdle(): Promise<void>
      }
      dispose(): Promise<void>
    }
    let sourceReleased = false
    try {
      source.agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'source B completed turn' }],
        source: { kind: 'user' },
      }))
      await source.agent.whenIdle()
      titles.rename(source.agent.session, 'Topic (1)')
      await sessions.flush(source.agent.session)
      await workspace.attachSession(sourceId)
      await source.dispose()
      sourceReleased = true
    } finally {
      if (!sourceReleased) await source.dispose()
    }
    const b = String(sourceId)
    assert.equal(agents.get(b), undefined, 'B is cold after its flush and dispose')
    const aBefore = await readEvents(currentId)
    const bBefore = await readEvents(b)
    assert.equal(foldSessionTitle(bBefore)?.title, 'Topic (1)')

    // Capture only the child this action creates; B was created above.
    originalCreate = agents.create
    originalResume = agents.resume
    agents.create = function (this: unknown, options: unknown) {
      return originalCreate!.call(this, options).then((handle: unknown) => {
        childHandle = handle as ForkChildHandle
        return handle
      })
    } as typeof agents.create
    agents.resume = function (this: unknown, options: unknown) {
      const id = String((options as { readonly resumeSessionId?: unknown })?.resumeSessionId)
      if (childHandle !== undefined && id === childHandle.agent.session.id) resumesOfChild += 1
      return originalResume!.call(this, options)
    } as typeof agents.resume

    // The retained draft is composer state; use the registered command route
    // directly instead of typing a slash line over it.
    const commands = ctx.get('commands') as unknown as {
      execute(agent: unknown, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<unknown>
    }
    await commands.execute(agents.get(currentId), '/sessions', [], new AbortController().signal)
    await waitFor('the production Browser lists both A and cold B', () =>
      pickerNode(fixture.pane, BROWSER) !== undefined
      && sessionIds().includes(currentId) && sessionIds().includes(b))
    const idsBefore = new Set(sessionIds())
    assert.equal(idsBefore.size, 2, 'exactly the two ordinary sources are listed before Fork')
    sendSelect(fixture.pane, `session:${b}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('B is the painted selected row', () => props(fixture.pane).selected === `session:${b}`)
    fixture.pane.key('\x1bOR')
    await waitFor('the production Actions page opens for B', () => String(props(fixture.pane).title) === 'Session Actions')
    const forkItem = items().find(item => item.label === 'Fork session [F]')
    assert.ok(forkItem, `the installed Fork action is painted: ${JSON.stringify(items().map(item => item.label))}`)
    sendSelect(fixture.pane, String(forkItem!.id), pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('the Fork action is highlighted', () => props(fixture.pane).selected === String(forkItem!.id))
    assert.equal(childHandle, undefined, 'highlighting dispatches no child publication')
    sendPickerAction(fixture.pane, 'select', BROWSER)
    await waitFor('the published child C appears in the roster', () => {
      const extra = sessionIds().filter(id => !idsBefore.has(id))
      return extra.length === 1 && String(props(fixture.pane).title) !== 'Session Actions'
    })
    const childIds = sessionIds().filter(id => !idsBefore.has(id))
    assert.equal(childIds.length, 1, 'selected Fork published exactly one new Session')
    const c = childIds[0]!
    const child = requireChild()
    assert.equal(child.agent.session.id, c, 'the reported catalogued id is the actual created identity')
    await sessions.flush(child.agent.session)
    const cEvents = await readEvents(c)
    assert.equal(foldSessionTitle(cEvents)?.title, 'Topic (3)',
      'the durable source title is incremented past the listed Topic (2)/(1)')
    assert.ok(cEvents.some(event => event.type === 'session/end-seed'
      && (event.data as { readonly inherited?: unknown } | undefined)?.inherited === true),
    'the child carries the official inherited end-seed marker')
    assert.deepEqual(cEvents.slice(0, bBefore.length), bBefore,
      'the child prefix is exactly the source completed prefix')
    assert.deepEqual(await readEvents(b), bBefore, 'B log is unchanged by Fork')
    // The /sessions command appends its own command/run/done to A; those are the
    // command's lifecycle, not Fork work. Every other A event must be unchanged.
    const withoutCommandLifecycle = (events: readonly { readonly type: string }[]) =>
      events.filter(event => event.type !== 'command/run' && event.type !== 'command/done')
    assert.deepEqual(withoutCommandLifecycle(await readEvents(currentId)), withoutCommandLifecycle(aBefore),
      'A Session history is unchanged by Fork')
    assert.equal(composerText(fixture.pane), draft, 'A composer draft is byte-exact after Fork')
    assert.ok(registry.list().find(entry => entry.sessionIds.includes(c)) !== undefined,
      'the child is a member of the source official Workspace')

    // Explicitly Open C through the SAME Browser: the parked owner is claimed,
    // not resumed, and the real Agent object identity is preserved.
    sendSelect(fixture.pane, `session:${c}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('C is the painted selected row', () => props(fixture.pane).selected === `session:${c}`)
    sendActivate(fixture.pane, `session:${c}`, pickerNode(fixture.pane, BROWSER)!.id)
    await waitFor('explicit Open commits C and retires the Browser', () =>
      pickerNode(fixture.pane, BROWSER) === undefined)
    assert.equal(resumesOfChild, 0, 'the parked child owner is claimed, never resumed')
    assert.equal(agents.get(c), child.agent, 'the real Agent object identity is preserved')
    assert.equal(childDisposals, 0, 'the child owner is still live before teardown')

    const realDispose = child.dispose.bind(child)
    child.dispose = async () => {
      childDisposals += 1
      await realDispose()
    }
  } finally {
    if (originalCreate !== undefined) agents.create = originalCreate
    if (originalResume !== undefined) agents.resume = originalResume
    // bounded teardown window owned by the real Direct fixture
    await fixture.settle()
  }
  assert.equal(childDisposals, 1, 'the teardown retires the committed child owner exactly once')
})

test('REAL_DIRECT_HEADLESS: production Folder Actions rename, move and remove registered Workspaces through the official Controller without touching their Sessions', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await createDirectTspFixture(life, { sessionBrowser: true, mountWorkspaceController: true })
  const { pane } = fixture
  const registry = fixture.ctx.get('workspaceRegistry') as unknown as {
    list(): readonly { readonly id: string; readonly path: string; readonly title: string; readonly sessionIds: readonly string[] }[]
    create(path: string): Promise<{ readonly id: string }>
    resolveByPath(path: string): Promise<{ readonly id: string } | undefined>
  }
  const persistence = fixture.ctx.get('sessionPersistence') as unknown as {
    list(): Promise<readonly { readonly header: { readonly id: string } }[]>
  }
  const agents = fixture.ctx.get('agents') as unknown as { list(): readonly AgentInfo[] }
  const commands = fixture.ctx.get('commands') as unknown as {
    execute(agent: unknown, line: string, attachments: readonly unknown[], signal?: AbortSignal): Promise<unknown>
  }
  type AgentInfo = { readonly session: { readonly id: string } }
  const sessionIds = async (): Promise<string[]> => (await persistence.list()).map(entry => entry.header.id)
  const listRow = (sessionId: string): Record<string, unknown> | undefined =>
    (props(pane).items as Array<Record<string, unknown>>).find(item => item.id === `session:${sessionId}`)
  const folderRow = (workspaceId: string): Record<string, unknown> | undefined =>
    (props(pane).items as Array<Record<string, unknown>>).find(item => item.id === `workspace:${workspaceId}`)
  const paneFolderIds = (): string[] => ((props(pane).items ?? []) as Array<{ id?: string }>)
    .filter(item => item.id?.startsWith('workspace:')).map(item => item.id!.slice('workspace:'.length))
  /** Wait for the asynchronously delivered pane frames to settle so the next
   *  event addresses the revision-tokened footer the user really sees. */
  const settleFrames = async (): Promise<void> => {
    let last = -1
    let stable = 0
    await waitFor('the Browser frames have settled', () => {
      stable = pane.frameCount() === last ? stable + 1 : 0
      last = pane.frameCount()
      return stable >= 2
    })
  }
  const selectFolder = async (workspaceId: string): Promise<void> => {
    await settleFrames()
    sendSelect(pane, `workspace:${workspaceId}`, pickerNode(pane, BROWSER)!.id)
    await waitFor(`the ${workspaceId} Folder is selected`, () => props(pane).selected === `workspace:${workspaceId}`)
  }
  const openFolderActions = async (workspaceId: string): Promise<void> => {
    await selectFolder(workspaceId)
    await settleFrames()
    pane.key('\x1bOR')
    await waitFor(`the Folder Actions page for ${workspaceId} opens`, () => props(pane).title === 'Folder Actions')
    await settleFrames()
  }
  const choose = async (id: string): Promise<void> => {
    const entry = (props(pane).items as Array<{ id?: string }>).find(item => item.id === id)
    assert.ok(entry, `no ${id} action in ${JSON.stringify((props(pane).items as Array<{ id?: string }>).map(item => item.id))}`)
    sendSelect(pane, id, pickerNode(pane, BROWSER)!.id)
    await waitFor(`the ${id} item is highlighted`, () => props(pane).selected === id)
    await settleFrames()
    sendPickerAction(pane, 'select', BROWSER)
  }
  const backToBrowse = async (): Promise<void> => {
    pane.key('\x1b')
    await waitFor('the Browser is back on Browse', () => props(pane).title === 'Sessions')
  }

  try {
    await waitForInputDelivery(pane)
    // B is the FIRST real non-empty Session and becomes NON-CURRENT once /new
    // publishes A; A is the live current owner and holds a real unsent draft.
    await submitCommand(pane, 'seed the non-current session B')
    await waitFor('the B seed turn completes', () => fixture.modelCalls() === 1)
    await waitForAsync('the B Session is durable', async () => (await sessionIds()).length === 1)
    const [sessionB] = await sessionIds()
    assert.ok(sessionB)
    await submitCommand(pane, '/new')
    await waitForAsync('the fresh Session A is durable', async () => (await sessionIds()).length === 2)
    const sessionA = (await sessionIds()).find(id => id !== sessionB)!
    assert.ok(sessionA)
    await waitFor('A alone owns the live Agent', () =>
      agents.list().length === 1 && agents.list()[0]!.session.id === sessionA)
    // The old owner is retired and the fresh subject is published, but the
    // composer still fences hydration: a key typed inside that window is
    // dropped, not replayed. Prove the live editor accepts one probe byte and
    // erases it before the first business line.
    await waitForEditableComposer(pane, () => composerState(pane))
    await submitCommand(pane, 'seed the current session A')
    await waitFor('the A seed turn completes', () => fixture.modelCalls() === 2)
    const agentsBefore = agents.list().map(agent => agent.session.id)
    assert.deepEqual(agentsBefore, [sessionA], 'A is the single live current owner; B is parked/persisted')
    const agentAIdentity = agents.list()[0]
    assert.ok(agentAIdentity, 'the real current Agent object is observable')
    // A real unsent draft on the current composer must survive every Folder verb.
    const draft = 'unsent draft that must survive folder management'
    pane.input.type(draft)
    await waitFor('the composer retains the real draft', () => composerText(pane)?.includes(draft) === true)
    const sessionFolder = registry.list().find(workspace => workspace.sessionIds.includes(sessionB))
    assert.ok(sessionFolder, 'the Folder owning the non-current B is registered')
    assert.ok(sessionFolder.sessionIds.includes(sessionA), 'A shares the same official Folder (one Direct cwd)')
    const gammaDir = join(fixture.workRoot, 'gamma')
    mkdirSync(gammaDir, { recursive: true })
    await registry.create(gammaDir)
    const sentinel = join(fixture.workRoot, 'sb-5-sentinel.txt')
    writeFileSync(sentinel, 'kept')
    const orderBefore = registry.list().map(workspace => workspace.id)
    assert.equal(orderBefore.length, 2, 'two official Folders exist before the moves')

    // The real unsent draft is retained: the registered /sessions command route
    // deliberately does not touch the composer.
    await commands.execute(agentAIdentity, '/sessions', [], new AbortController().signal)
    await waitFor('the production /sessions Browser opens with the draft retained', () => pickerNode(pane, BROWSER) !== undefined)
    await waitFor('both Folders are listed', () => paneFolderIds().length === 2)
    await waitFor('the current Session row is listed', () => listRow(sessionA) !== undefined)
    const gammaId = paneFolderIds().find(id => id !== sessionFolder.id)!
    assert.ok(gammaId, 'the surviving sibling Folder is listed')
    const gammaTitleBefore = registry.list().find(workspace => workspace.id === gammaId)?.title

    // RENAME the registered Folder that OWNS the non-current B through the real
    // Controller: the raw title reaches the official registry, the root follow
    // repaints the Folder label, and the Folder's OWN path and membership
    // (both Sessions) stay exactly as they were.
    await openFolderActions(sessionFolder.id)
    await choose('action:rename-workspace')
    await waitFor('the Folder Rename editor is painted', () =>
      layerNodes(pane, BROWSER).some(node => node.k === 'input' && node.id.includes('session-browser-rename-')))
    pane.input.type(' Renamed')
    pane.key('\r')
    const expectedTitle = `${sessionFolder.title ?? ''} Renamed`
    await waitForAsync('the Controller commits the renamed title on the occupied Folder', async () =>
      registry.list().find(workspace => workspace.id === sessionFolder.id)?.title === expectedTitle)
    await waitFor('the accepted root follow repaints the renamed Folder', () => {
      const row = folderRow(sessionFolder.id)
      return JSON.stringify(row ?? {}).includes('Renamed')
    })
    const renamedFolder = registry.list().find(workspace => workspace.id === sessionFolder.id)!
    assert.equal(renamedFolder.path, sessionFolder.path, 'rename keeps the occupied Folder path')
    assert.deepEqual(renamedFolder.sessionIds, sessionFolder.sessionIds, 'rename keeps BOTH Sessions (the non-current B included) in the Folder')
    assert.deepEqual(agents.list().map(agent => agent.session.id), [sessionA], 'rename acquired or stopped no Agent')
    assert.equal(registry.list().map(workspace => workspace.id).indexOf(gammaId), 0, 'rename changes no order')

    // MOVE the surviving sibling down through the real Controller: the raw
    // registry order changes and the Browse repaint follows it.
    const indexBeforeMove = registry.list().map(workspace => workspace.id).indexOf(gammaId)
    assert.equal(indexBeforeMove, 0, 'the sibling is the first Host Folder before the move')
    await openFolderActions(gammaId)
    assert.ok(String(props(pane).subtitle).includes('Host order: 1 / 2'), `the menu states the raw Host position: ${String(props(pane).subtitle)}`)
    await choose('action:move-down')
    await waitForAsync('the Controller commits the moved order', async () =>
      registry.list().map(workspace => workspace.id).indexOf(gammaId) === 1)
    // The settled Move keeps the SAME menu open (repeat-move contract); the
    // Browse repaint is observed after Back.
    await waitFor('the settled Move keeps the Folder menu with the re-derived order', () =>
      props(pane).title === 'Folder Actions' && String(props(pane).subtitle).includes('Host order: 2 / 2'))
    await backToBrowse()
    await waitFor('the Browser repaints the sibling after the Session Folder', () => {
      const order = paneFolderIds()
      return order.indexOf(gammaId) >= 0 && order.indexOf(sessionFolder.id) < order.indexOf(gammaId)
    })
    assert.equal(registry.list().length, 2, 'move keeps every registration')
    assert.equal(registry.list().find(workspace => workspace.id === gammaId)?.title, gammaTitleBefore,
      'move changes no title')
    assert.equal(registry.list().find(workspace => workspace.id === sessionFolder.id)?.title, expectedTitle,
      'the occupied Folder keeps its new title through the sibling move')
    assert.deepEqual(registry.list().find(workspace => workspace.id === sessionFolder.id)?.sessionIds,
      sessionFolder.sessionIds, 'move keeps the membership')

    // REMOVE the Folder that owns the NON-CURRENT B: Cancel first proves the
    // registry is intact, then the explicit Remove deletes only the
    // registration while the directory, both persisted Sessions and the
    // untouched sibling stay; the current Agent and its real draft are unchanged.
    await openFolderActions(sessionFolder.id)
    await choose('action:remove-workspace')
    await waitFor('the Remove confirmation is painted', () =>
      layerNodes(pane, BROWSER).some(node => node.k === 'button' && node.id.includes('session-browser-confirm-cancel-')))
    const cancelNode = layerNodes(pane, BROWSER).find(node => node.k === 'button' && node.id.includes('session-browser-confirm-cancel-'))!
    pane.event({ ev: 'action', sf: sf(pane), id: cancelNode.id, act: 'session-browser-confirm-cancel' })
    await waitFor('Cancel returns to the Folder Actions page', () => props(pane).title === 'Folder Actions')
    assert.equal(registry.list().length, 2, 'Cancel changed no registration')
    await choose('action:remove-workspace')
    await waitFor('the Remove confirmation is painted again', () =>
      layerNodes(pane, BROWSER).some(node => node.k === 'button' && node.id.includes('session-browser-confirm-remove-')))
    const removeNode = layerNodes(pane, BROWSER).find(node => node.k === 'button' && node.id.includes('session-browser-confirm-remove-'))!
    pane.event({ ev: 'action', sf: sf(pane), id: removeNode.id, act: 'session-browser-confirm-remove' })
    await waitForAsync('the Controller deletes the registration', async () =>
      registry.list().every(workspace => workspace.id !== sessionFolder.id))
    await waitFor('the Browser no longer lists the removed Folder', () => !paneFolderIds().includes(sessionFolder.id))
    assert.ok(existsSync(sessionFolder.path), 'the removed registration left its directory in place')
    assert.deepEqual((await sessionIds()).sort(), [sessionA, sessionB].sort(), 'both real Sessions are still persisted')
    assert.deepEqual(registry.list().map(workspace => workspace.id), [gammaId], 'only the sibling registration remains')
    assert.ok(existsSync(sentinel), 'the sentinel file is untouched')
    assert.deepEqual(agents.list().map(agent => agent.session.id), [sessionA],
      'no Folder verb acquired, stopped or replaced the current Agent')
    assert.equal(agents.list()[0], agentAIdentity, 'the SAME real Agent object still owns the current Session')
    await waitForInputDelivery(pane)
    assert.ok(composerText(pane)?.includes(draft) === true, 'the real unsent draft survived every Folder verb')
    assert.equal(fixture.modelCalls(), 2, 'the Folder verbs dispatched no model work')
    // The surviving Sessions re-project under the synthetic Unassigned group.
    await waitFor('the Sessions re-project under the synthetic Unassigned Folder', () =>
      paneFolderIds().includes('unassigned'))
    assert.ok(!paneFolderIds().includes(sessionFolder.id), 'the removed registration is not recreated from its directory')
  } finally {
    // reason: the bounded teardown window owned by the real Direct fixture
    await fixture.settle()
  }
})
