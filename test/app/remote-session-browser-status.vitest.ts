/**
 * A REAL live removal of one Agent (the registry's OWNED handle) must revoke
 * the Client list and the incremental Activity observation's Running fact
 * truthfully. The owned handle is the supported removal capability; the model
 * route is `agentOptions` (never a bare `model` field).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { createRemoteApplicationHostFixture, testLifecycle, waitFor } from '../support/remote-application-fixture.ts'
import { createExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { RemoteSessionReader } from '../../src/runtime/remote/session-reader-remote.ts'
import { RemoteSessionWorkspaceFacts } from '../../src/runtime/remote/session-workspace-facts-remote.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import type {
  SessionBrowserPanelRequest,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
} from '../../src/app/command/session-browser-presentation.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { shortSessionId } from '../../src/tui/pickers/sessions.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const SESSION = 'session-live-status'
class ProbePresentation implements SessionBrowserPresentation {
  readonly requests: SessionBrowserPanelRequest[] = []
  readonly snapshots: SessionBrowserReadSnapshot[] = []
  readonly latest = (): SessionBrowserReadSnapshot | undefined => this.snapshots.at(-1)

  open(request: SessionBrowserPanelRequest): import('../../src/app/command/session-browser-presentation.ts').SessionBrowserPanelHandle {
    this.requests.push(request)
    return {
      isDisposed: () => false,
      setSnapshot: snapshot => { this.snapshots.push(snapshot) },
      close: () => { request.onClose() },
    }
  }

  notify(): void {}
}

/** A real turn that STAYS running until the Agent aborts it. */
class GatedAdapter extends LlmAdapter {
  release!: () => void
  private readonly gate = new Promise<void>((resolve) => { this.release = resolve })
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    await Promise.race([
      this.gate,
      new Promise<void>((_resolve, reject) => {
        const signal = options.signal
        if (signal === undefined) return
        const abort = (): void => { reject(signal.reason ?? new Error('the Agent was disposed')) }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      }),
    ])
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'released' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'released' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('a live owned-Agent removal revokes the Client and observation Running truthfully', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const adapter = new GatedAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'browser-agent-removal', { llmAdapter: adapter })
  // The registry's OWNED handle is the supported live-removal capability; the
  // model route is `agentOptions` (never a bare `model` field).
  const handle = await (host.ctx as any).agents.create({
    sessionId: SessionId(SESSION),
    agentOptions: { provider: 'smoke', model: 'smoke' },
    meta: { cwd: host.anchorDir },
  })
  let removedByTest = false
  life.defer(async () => { if (!removedByTest) await handle.dispose() })
  const agent = handle.agent
  const runtime = await createExperimentalRemoteRuntime({ hostContext: host.ctx, waitForHostPrerequisites: async () => {} })
  life.defer(() => runtime.dispose())
  const client = runtime.client as any
  const generation = client.connection.generation
  const forwarded = client.remote.$on.bind(client.remote)
  const statusEvents: Array<{ at: number; sessionId: string; running: boolean }> = []
  forwarded('api-session/status', ((sessionId: unknown, running: unknown) => {
    statusEvents.push({ at: Date.now(), sessionId: String(sessionId), running: running === true })
  }) as never)
  const removed: string[] = []
  forwarded('api-session/removed', ((sessionId: unknown) => { removed.push(String(sessionId)) }) as never)

  await waitFor('the Client list is ready', () => client.sessions.list.getSnapshot().phase === 'ready', 30_000)
  const reader = new RemoteSessionReader(client.sessions, generation)
  const facts = new RemoteSessionWorkspaceFacts({
    sessions: client.sessions,
    remote: { session: client.remote.session, workspace: client.remote.workspace },
    connection: { generation },
    events: { onSessionStatus: (listener: (sessionId: string, running: boolean) => void) => forwarded('api-session/status', listener as never) },
    workspaceStream: client.workspaceStream,
    initialGeneration: client.initialGeneration,
  })
  const presentation = new ProbePresentation()
  const diag = createDiag({ stderrLevel: 'off' })
  life.defer(() => { diag.dispose() })
  const owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: SESSION, currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: SESSION } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => SESSION,
    sessionWorkspaceFacts: facts,
  })
  life.defer(() => { owner.dispose() })

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hold the turn' }], source: { kind: 'user' } }))
  await waitFor('the official list proves Running', () => client.sessions.list.getSnapshot().byId[SESSION]?.running === true, 30_000)
  owner.open()
  await waitFor('the real presenter publishes Running', () =>
    presentation.latest()?.workspace?.activity?.some(fact => fact.sessionId === SESSION && fact.running === true) === true, 20_000)
  const statusBeforeDispose = statusEvents.length
  const removedBeforeDispose = removed.length
  await handle.dispose()
  removedByTest = true
  await waitFor('the removal reaches the official forwarded channel', () =>
    statusEvents.slice(statusBeforeDispose).some(entry => entry.sessionId === SESSION && entry.running === false)
    || removed.slice(removedBeforeDispose).includes(SESSION), 20_000)
  // The actual post-dispose official source event: the list's target Running
  // stops being true before the roster/observation are read.
  await waitFor('the official list no longer proves Running', () =>
    client.sessions.list.getSnapshot().byId[SESSION]?.running !== true, 20_000)
  await waitFor('the real presenter revokes Running after owned-Agent removal', () => {
    const fact = presentation.latest()?.workspace?.activity?.find(entry => entry.sessionId === SESSION)
    return fact !== undefined && fact.running !== true
  }, 20_000)
  const listAfter = client.sessions.list.getSnapshot()
  const factAfter = presentation.latest()?.workspace?.activity?.find(entry => entry.sessionId === SESSION)
  assert.notEqual(listAfter.byId[SESSION]?.running, true, 'the Client list no longer paints the removed Agent as Running')
  assert.notEqual(factAfter?.running, true, 'the production Browser presenter revokes the removed Agent Running fact')
})

test('real status transitions and a replacement generation reach the PiTUI Workspace panel', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const adapter = new GatedAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'browser-status-recovery', { llmAdapter: adapter })
  const handle = await (host.ctx as any).agents.create({
    sessionId: SessionId(SESSION),
    agentOptions: { provider: 'smoke', model: 'smoke' },
    meta: { cwd: host.anchorDir },
  })
  life.defer(() => handle.dispose())
  const agent = handle.agent
  const session = host.ctx.sessions.get(SessionId(SESSION)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', {
    id: 'paint-seed-user', role: 'user', content: [{ type: 'text', text: 'paint qualification seed' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'paint-seed-assistant', role: 'assistant', content: [{ type: 'text', text: 'seeded' }],
      source: { kind: 'model', provider: 'smoke', model: 'smoke' },
    },
    stream: [], usage: { inputTokens: 1, outputTokens: 1 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(SESSION))
  const runtime = await createExperimentalRemoteRuntime({ hostContext: host.ctx, waitForHostPrerequisites: async () => {} })
  life.defer(() => runtime.dispose())
  const client = runtime.client as any
  const forwarded = client.remote.$on.bind(client.remote)
  const statusEvents: Array<{ sessionId: string; running: boolean }> = []
  const removed: string[] = []
  forwarded('api-session/status', ((sessionId: unknown, running: unknown) => {
    statusEvents.push({ sessionId: String(sessionId), running: running === true })
  }) as never)
  forwarded('api-session/removed', ((sessionId: unknown) => { removed.push(String(sessionId)) }) as never)
  await waitFor('the Client list is ready', () => client.sessions.list.getSnapshot().phase === 'ready', 30_000)

  const vt = new VirtualTerminal(120, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  life.defer(() => app.dispose())
  app.start()
  let owner: ReturnType<typeof createSessionBrowserReadOwner> | undefined
  const view = (): string => stripTerminalSequences(vt.getViewport().join('\n'))
  const snapshots: SessionBrowserReadSnapshot[] = []
  const presentation: SessionBrowserPresentation = {
    open: request => {
      const panel = app.openSessionWorkspace({
        subject: request.subject,
        onQueryChange: request.onQueryChange,
        onResume: sessionId => request.onResumeIntent({
          sessionId, currentSessionId: request.subject.currentSessionId, source: 'enter',
        }),
        readMarkdown: async () => ({ kind: 'ready', markdown: '' }),
        onClose: request.onClose,
        initialMode: 'browse',
        initialBrowseScope: 'all',
      })
      return {
        isDisposed: () => panel.isDisposed(),
        setSnapshot: (snapshot, options) => { snapshots.push(snapshot); panel.setSnapshot(snapshot, options) },
        close: () => { panel.close() },
      }
    },
    notify: () => {},
  }
  const reader = new RemoteSessionReader(client.sessions, client.connection.generation)
  const facts = new RemoteSessionWorkspaceFacts({
    sessions: client.sessions,
    remote: { session: client.remote.session, workspace: client.remote.workspace },
    connection: { generation: client.connection.generation },
    events: { onSessionStatus: listener => forwarded('api-session/status', listener as never) },
    workspaceStream: client.workspaceStream,
    initialGeneration: client.initialGeneration,
  })
  const diag = createDiag({ stderrLevel: 'off' })
  life.defer(() => { diag.dispose() })
  owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: SESSION, currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: SESSION } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => SESSION,
    sessionWorkspaceFacts: facts,
  })
  life.defer(() => owner?.dispose())
  owner.open()
  try {
    await waitFor('the real PiTUI Browser paints the idle current Session', () =>
      view().includes(shortSessionId(SESSION)) && view().includes('Overview'), 30_000)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nlast frame:\n${view()}\nlist=${JSON.stringify(client.sessions.list.getSnapshot())}`)
  }

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hold the painted turn' }], source: { kind: 'user' } }))
  await waitFor('the real status=true publication repaints the compact Working status', () =>
    snapshots.at(-1)?.workspace?.activity?.some(fact => fact.sessionId === SESSION && fact.running === true) === true
    && view().includes(shortSessionId(SESSION)) && view().includes('‣ Working'), 30_000)
  const statusesBeforeCompletion = statusEvents.length
  adapter.release()
  await waitFor('the real status=false publication retires the compact Working status', () =>
    statusEvents.slice(statusesBeforeCompletion).some(entry => entry.sessionId === SESSION && entry.running === false)
    && snapshots.at(-1)?.workspace?.activity?.some(fact => fact.sessionId === SESSION && fact.running === false) === true
    && view().includes(shortSessionId(SESSION))
    && !view().includes('‣ Working'), 30_000)

  const activityRevisionBeforeReconnect = snapshots.at(-1)?.workspace?.activityRevision ?? 0
  const generationBefore = client.connection.generation.getSnapshot()
  client.connection.reconnect()
  await waitFor('the real Client reaches a replacement generation', () => {
    const generation = client.connection.generation.getSnapshot()
    return generation !== undefined && !Object.is(generation, generationBefore)
  }, 30_000)
  await waitFor('the replacement generation recovery repaints the real idle Activity sample', () =>
    client.sessions.list.getSnapshot().phase === 'ready'
    && (snapshots.at(-1)?.workspace?.activityRevision ?? 0) > activityRevisionBeforeReconnect
    && snapshots.at(-1)?.workspace?.activity?.some(fact => fact.sessionId === SESSION && fact.running === false) === true
    && view().includes(shortSessionId(SESSION))
    && !view().includes('‣ Working'), 30_000)
  assert.equal(removed.includes(SESSION), false, 'normal turn completion was misclassified as Session removal')
})
