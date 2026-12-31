/** Real Host/Client persistence-format refusal, failed owner publication and exact-owner cancellation.
 * Uses the released v1 artifact in official JSONL storage and an in-process
 * carrier. The model endpoint is controlled; no OS process or physical UI is
 * claimed by this suite.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { test } from 'vitest'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { RemoteSessionLifecycle } from '../../src/runtime/remote/session-lifecycle-remote.ts'
import { createExperimentalRemoteRuntime } from '../support/m3-inprocess/runtime.ts'
import { createRemoteSessionOwnerServices } from '../../src/app/remote/session-owners.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import {
  bindSessionRuntime,
  type SessionRuntimeSurface,
} from '../../src/app/session/runtime.ts'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import type { SessionOwnerRef } from '../../src/app/session/subject.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import {
  LifecycleError,
  requireOpened,
  type SessionHandle,
} from '../../src/runtime/session-lifecycle-port.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'

const FIXTURE_V1 = new URL('../fixtures/session-format/released-v1-real-shapes.jsonl', import.meta.url)
const CURRENT_SUFFIX = '.zstd'

/** Place one plain-JSONL artifact as the official physical generation: zstd
 *  frames [header line][body], exactly what the JSONL backend writes. */
function placeArtifact(target: string, plainJsonl: string): void {
  const newline = plainJsonl.indexOf('\n')
  assert.ok(newline > 0, 'the artifact needs a header line')
  writeFileSync(target, Buffer.concat([
    zstdCompressSync(Buffer.from(plainJsonl.slice(0, newline + 1))),
    zstdCompressSync(Buffer.from(plainJsonl.slice(newline + 1))),
  ]))
}

/** The single stored session directory materialized under one persistence root. */
function sessionDirOf(root: string): string {
  const projects = readdirSync(root)
  assert.equal(projects.length, 1, 'exactly one project directory')
  const dirs = readdirSync(join(root, projects[0]!))
  assert.equal(dirs.length, 1, 'exactly one session directory')
  return join(root, projects[0]!, dirs[0]!)
}

/** Seed one REAL session directory and replace its current generation with the
 *  released-v1 artifact, exactly as the official persistence layout stores it. */
async function seedMigrationArtifact(
  host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>,
): Promise<{ readonly id: ReturnType<typeof SessionId> }> {
  const fixtureText = readFileSync(FIXTURE_V1, 'utf8')
  const header = JSON.parse(fixtureText.slice(0, fixtureText.indexOf('\n'))) as { id: string; cwd?: string }
  const id = SessionId(header.id)
  const persistence = host.ctx.get('sessionPersistence') as SessionPersistence
  const seed = await persistence.create({
    id,
    createdAt: 1,
    version: SESSION_FORMAT_VERSION,
    cwd: header.cwd as string,
    isSeeded: false,
    delegationDepth: 0,
  })
  await seed.flush()
  await seed.close()
  const sessionDir = sessionDirOf(join(host.workRoot, 'persistence'))
  rmSync(join(sessionDir, `session.v${SESSION_FORMAT_VERSION}.jsonl${CURRENT_SUFFIX}`), { force: true })
  placeArtifact(join(sessionDir, 'session.v1.jsonl.zstd'), fixtureText)
  return { id }
}

test('released migration-required history refuses implicit fork and failed explicit open preserves the exact current owner and draft', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'failed-session-open')
  const { id: migrationId } = await seedMigrationArtifact(host)
  const runtime = await createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  life.defer(() => runtime.dispose())
  const sessions = runtime.client.sessions
  await sessions.refresh()
  assert.equal(sessions.list.getSnapshot().byId[migrationId]?.formatStatus, 'migration-required',
    'the target is the real migration-required artifact')

  const allocation = createSessionAllocationClient({
    remote: runtime.client.remote.piTuiSessionAllocation,
    generation: runtime.client.connection.generation,
  })
  life.defer(() => allocation.dispose())
  const lifecycle = new RemoteSessionLifecycle(
    sessions,
    runtime.client.connection.generation,
    runtime.client.remote.workspace,
    runtime.client.remote.session,
    allocation,
    () => 'current',
  )
  const forked = await lifecycle.fork({ sourceSessionId: String(migrationId) })
  assert.equal(forked.outcome.kind, 'rejected')
  if (forked.outcome.kind !== 'rejected') assert.fail('implicit migration through fork')
  assert.equal(forked.outcome.error.code, 'session/migration-required')
  await sessions.refresh()
  assert.equal(sessions.list.getSnapshot().byId[migrationId]?.formatStatus, 'migration-required',
    'the rejected fork cannot promote the persisted artifact')

  const capture = lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  const workspace = await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir }, undefined, capture)
  const created = await lifecycle.create({ workspaceId: workspace.workspaceId, capture })
  assert.equal(created.outcome.kind, 'created', `the current Session must be created: ${created.ownership}/${created.outcome.kind}`)
  if (created.outcome.kind !== 'created') throw new Error('unreachable')
  const handleA: SessionHandle = created.outcome.handle
  const currentId = handleA.session.id
  await waitFor('the current Session history opens', () =>
    sessions.binding(SessionId(currentId))?.session.getSnapshot().openState === 'open')

  const services = createRemoteSessionOwnerServices({
    binding: (id: string) => sessions.binding(SessionId(id)),
  }, runtime.client.connection.generation)
  const core = createSessionOwnershipCore({
    isSurfaceDisposed: () => false,
    resetForGeneration: () => {},
  })
  const events: string[] = []
  let draft = 'unsent draft survives'
  let unpinnedDraftsCleared = 0
  const surface: SessionRuntimeSurface = {
    warnRetirement: () => {},
    warnRetirementSkipped: () => {},
    isSurfaceDisposed: () => false,
    beginOpening: (sessionId) => { events.push(`opening:${sessionId}`); return sessionId },
    clearOpening: () => { events.push('clearOpening') },
    settlePendingQueueRecalls: (committed) => { events.push(`recalls:${committed}`) },
    settleLocalSubmitAck: () => {},
    resetSubmitLatency: () => {},
    setCompletionOwner: () => {},
    initLiveSession: async (owner: SessionOwnerRef) => { events.push(`init:${services.owners.sessionId(owner)}`) },
    refreshLiveCatalog: async () => {},
    reportSwitch: (from, to: SessionOwnerRef) => { events.push(`switch:${from ?? ''}->${services.owners.sessionId(to)}`) },
    clearUnpinnedDrafts: () => { unpinnedDraftsCleared += 1 },
    dropOutgoingActiveDraft: () => { draft = ''; events.push('dropDraft') },
    withdrawReplacedPresentation: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    reportSwitchFailure: (sessionId) => { events.push(`switchFailure:${sessionId}`) },
    warnCommittedDurability: (sessionId, error) => { events.push(`committedDurability:${sessionId}:${error}`) },
    launchComposition: async () => ({ composition: {} }),
    setResumeFailure: () => {},
    clearResumeFailure: () => {},
    reportFirstSessionCreateFailure: () => {},
    notifyResumeFailure: () => {},
    newSessionId: () => 'session-first',
    currentOpening: () => undefined,
    resetOpening: () => {},
  }
  const controller = new AbortController()
  const diag: Diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const sessionRuntime = bindSessionRuntime(core, {
    owners: services.owners,
    retirement: services.retirement,
    lifecycle,
    workspaceNextIntent: createWorkspaceNextIntentOwner(host.anchorDir, 'manual'),
    lifecycleSignal: controller.signal,
    surface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: core.currentSessionId() } as SessionScope),
    diag,
  })
  life.defer(async () => {
    controller.abort()
    await sessionRuntime.retireOwnedSession()
  })
  sessionRuntime.publishResumedOwner(handleA, () => undefined)
  assert.equal(core.currentSessionId(), currentId, 'the current Session is published before the failed switch')
  const oldOwner = core.owner()
  assert.ok(oldOwner !== undefined)

  // Record the exact release count of the failed target's reference. The
  // recorder calls the production retain with its real receiver and returns a
  // transparent wrapper; only release() is counted.
  const originalRetain = sessions.retain
  const releases = new Map<string, number>()
  const openErrors: string[] = []
  sessions.retain = function recordedRetain(
    this: unknown,
    target: Parameters<typeof originalRetain>[0],
    options: Parameters<typeof originalRetain>[1],
  ): ReturnType<typeof originalRetain> {
    const reference = originalRetain.call(sessions, target, options)
    const sessionIdText = reference.sessionId
    if (!releases.has(sessionIdText)) releases.set(sessionIdText, 0)
    return {
      get sessionId() { return reference.sessionId },
      get binding() { return reference.binding },
      get ready() { return reference.ready.then(binding => {
        if (sessionIdText === String(migrationId)) {
          const snapshot = binding.session.getSnapshot()
          if (snapshot.openState === 'error') openErrors.push(String(snapshot.openError?.message))
        }
        return binding
      }) },
      release: () => {
        releases.set(sessionIdText, (releases.get(sessionIdText) ?? 0) + 1)
        reference.release()
      },
    } as ReturnType<typeof originalRetain>
  } as typeof sessions.retain
  try {
    const result = await sessionRuntime.switchSession(String(migrationId))
    assert.equal(typeof result, 'string', 'the failed open returns a bounded error, never a success')
    assert.match(result!, /failed to open/u, result)
    assert.match(result!, /cannot acquire a system head|surface before first step/u,
      'the notice carries the official open failure')
    assert.equal(core.currentSessionId(), currentId, 'the current Session stays the visible owner')
    assert.equal(core.owner(), oldOwner, 'the exact current owner generation is untouched')
    assert.equal(draft, 'unsent draft survives', 'the active draft is not dropped by a failed switch')
    assert.equal(unpinnedDraftsCleared, 0, 'no per-session draft clear runs on a failed switch')
    assert.equal(events.some(event => event.startsWith('switch:')), false, 'no success switch is reported')
    assert.equal(events.some(event => event === `init:${String(migrationId)}`), false,
      'the failed target is never hydrated as the live Session')
    assert.equal(releases.get(String(migrationId)), 1, 'the failed target reference is released exactly once')
    assert.equal(sessions.binding(migrationId), undefined,
      'the failed target generation is gone, not leaked')
    assert.ok(openErrors.some(message => /cannot acquire a system head|surface before first step/u.test(message)),
      'the official failed-open snapshot is the actual source of the application refusal')

    // The `--session` startup and the post-fork adoption unwrap the SAME
    // lifecycle settlement through `requireOpened` (bootstrap.ts and
    // adoptFork). A second explicit attempt proves the startup boundary sees
    // the same unavailable settlement — never a false owner it could publish.
    const startupOpen = await lifecycle.open({ sessionId: String(migrationId) })
    assert.equal(startupOpen.outcome.kind, 'unavailable')
    assert.throws(
      () => requireOpened(startupOpen),
      (error: unknown) => error instanceof LifecycleError && error.settlement === 'unavailable',
      'the startup/adoption unwrap rejects instead of publishing a dead target',
    )
    assert.equal(releases.get(String(migrationId)), 2,
      'the startup attempt releases its own failed reference exactly once')
    assert.equal(sessions.binding(migrationId), undefined)
    await sessions.refresh()
    assert.equal(sessions.list.getSnapshot().byId[migrationId]?.formatStatus, 'migration-required')
  } finally {
    sessions.retain = originalRetain
  }
})

/** A real model-request stand-in: normal until `hold()`, then held until cancelled. */
class HeldWireLlmAdapter extends LlmAdapter {
  readonly aborts: string[] = []
  calls = 0
  private gate: Promise<void> | undefined

  hold(): void {
    this.gate = new Promise<void>(() => {})
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    const gate = this.gate
    if (gate === undefined) return
    await new Promise<never>((_resolve, reject) => {
      const signal = options.signal
      if (signal === undefined) return
      if (signal.aborted) { reject(new Error('cancelled')); return }
      signal.addEventListener('abort', () => {
        this.aborts.push('aborted')
        reject(new Error('cancelled'))
      }, { once: true })
      // A held stream never resolves on its own; the turn waits for the cancel.
    })
  }
}

/**
 * L5 official-wire positive for the PR-A Remote owner cancel: the REAL
 * Host/Client graph (real AgentLoop, Gateway, RemoteAccess, retrained Session
 * binding) receives `retirement.cancel(exactOwner)` and settles `committed`
 * on a genuinely running Host turn. The held LLM endpoint is the only
 * substitution; the Client → Gateway → Host cancel is the official wire.
 */
test('the Remote owner cancel reaches the real official Host and settles committed on a running turn', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const llm = new HeldWireLlmAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'remote-owner-cancel', { llmAdapter: llm })
  const runtime = await createExperimentalRemoteRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
  })
  life.defer(() => runtime.dispose())
  const sessions = runtime.client.sessions
  await sessions.refresh()
  const allocation = createSessionAllocationClient({
    remote: runtime.client.remote.piTuiSessionAllocation,
    generation: runtime.client.connection.generation,
  })
  life.defer(() => allocation.dispose())
  const lifecycle = new RemoteSessionLifecycle(
    sessions,
    runtime.client.connection.generation,
    runtime.client.remote.workspace,
    runtime.client.remote.session,
    allocation,
    () => 'current',
  )
  const capture = lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  const workspace = await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir }, undefined, capture)
  const created = await lifecycle.create({ workspaceId: workspace.workspaceId, capture })
  assert.equal(created.outcome.kind, 'created', `the official create must commit: ${created.ownership}/${created.outcome.kind}`)
  if (created.outcome.kind !== 'created') assert.fail('the cancellation target was not created')
  const handle = created.outcome.handle
  const id = handle.session.id
  assert.ok(handle.client !== undefined, 'the official create must carry its exact Client owner')

  // Start a REAL Host turn through the live Agent, then cancel through the
  // Client owner adapter (the exact production path under test).
  const agents = host.ctx.get('agents') as unknown as {
    get(id: SessionId): { followup(message: unknown): void } | undefined
  }
  const agent = agents.get(SessionId(id))
  assert.ok(agent, 'the Host Agent must be live for the created Session')
  llm.hold()
  const callsBefore = llm.calls
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'cancel over the official wire' }],
    source: { kind: 'user' },
  }))
  await waitFor('the held model request started', () => llm.calls > callsBefore, 15_000)
  const binding = sessions.binding(SessionId(id)) as unknown as {
    readonly session: { getSnapshot(): { readonly running: boolean } }
  } | undefined
  assert.ok(binding !== undefined, 'the retained exact binding must be observable')
  await waitFor('the real Host turn running', () => binding.session.getSnapshot().running === true)

  const services = createRemoteSessionOwnerServices({
    binding: (sessionId: string) => sessions.binding(SessionId(sessionId)) as never,
  }, runtime.client.connection.generation)
  const owner = services.owners.fromHandle(handle)
  assert.ok(owner, 'the created Client owner must map to the exact Remote owner')
  life.defer(() => services.retirement.retire(owner, 'shutdown'))

  assert.deepEqual(await services.retirement.cancel(owner), { kind: 'committed', value: undefined })
  assert.deepEqual(llm.aborts, ['aborted'], 'the official Host Agent observed the wire cancel')
  await waitFor('the Host turn idle after the wire cancel', () => binding.session.getSnapshot().running === false)
})
