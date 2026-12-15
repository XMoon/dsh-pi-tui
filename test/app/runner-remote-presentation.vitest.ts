/**
 * M3-4 PR2 L6 Remote main-Session read/presentation qualification: the REAL
 * runner (`applyRunnerWithRuntime` with a pre-selected Remote aggregate)
 * over a REAL rc.2 Host Context → the official in-process carrier → a real
 * official Client → the real Remote application runtime — the same-Host
 * composition the M3-3A smoke proves, now driving the TUI surface.
 *
 * PRODUCTION PREREQUISITES REPRODUCED
 * - the real rc.2 Host services (the shared `remote-application-fixture`:
 *   persistence, storage, credentials, jobs + controller, gateway, loader,
 *   presets, userQuestions, workspace, filesystem, agent loop) plus the
 *   official projection rows the status/presentation reads consume
 *   (TokenMeter, tool-todo — the same rows the M3-3A smoke mounts)
 * - the official Client/Gateway path over the real in-process carrier
 * - the REAL runner composition root (`app/bootstrap.ts`) through the
 *   production selection seam (a pre-selected aggregate — the seam's
 *   `preselected` input), consuming the same presentation-source bundle
 *
 * TEST STAND-INS / SUBSTITUTIONS
 * - prompt serializer: the DEFAULT is an unsupported test double (the cases that
 *   only read echoes never serialize); the cases that submit a REAL Remote
 *   prompt (the writer-held PR5 cases and the
 *   request-zone L5 case) pass `productionSerializer: true` and therefore run
 *   the PRODUCTION Remote submission serializer, the real official
 *   `SessionFace.prompt()` and the real Host Session Controller
 * - `StubStreamingLlmAdapter`: a scripted real `LlmAdapter` whose `stream`
 *   yields one real text turn — the Host emits REAL `agent/assistant-stream`
 *   frames, the wire forwards them, and the Client eventSource produces REAL
 *   transient entries; the adapter is the LLM endpoint stand-in only
 * - the request-zone L5 case controls ONLY the Client runtime's reported zone:
 *   a no-argument `Intl.DateTimeFormat` construction reports the Client zone
 *   while the Host process zone and every explicit-`timeZone` construction stay
 *   real (the Host side never sees a stand-in)
 * - hand-provided `agentDefaultModel`/`attachments`/`webServer`: the minimal
 *   readiness inputs (identical to the shared fixture manifest)
 *
 * DELIBERATELY ABSENT
 * - a separate Host PROCESS/timezone and a real network transport: the official
 *   in-process carrier is this product's Remote path today, so the Host and the
 *   Client share one process; the Client-vs-Host zone control is therefore
 *   forged at the Client's `Intl` source (above), never by moving the Host
 * - a real single-tty terminal / Tern GUI: the painted result is read from the
 *   `VirtualTerminal`
 * - command catalog refresh / tool cards / permission cycle / rewind
 *   (the M3-4 command PR's ownership)
 * - secondary surfaces (Task Center rows, subagent viewer, Plugin Manager —
 *   M3-5)
 *
 * Remaining contracts: Remote composition, Session owner transitions, launch,
 * transport recovery, multi-key projection delivery, submission/writer admission
 * and command settlement. Ordinary transcript, status and pending-input
 * presentation evidence is owned by the adjacent native suites.
 *
 * @module @xmoon76/dsh-pi-tui/runner-remote-presentation.test
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TuiApp } from '../../src/tui-app.ts'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { mountBackendStartupPlane } from '../support/backend-startup-plane.ts'
import type { ClientReloadRequestResult } from '../../src/app/application-runtime.ts'
import type { LaunchWorkspaceVerdict } from '../../src/app/remote-process/local-workspace-equivalence.ts'
import type { ScheduleCatalogEntry } from '../../src/runtime/schedule-port.ts'
import { SessionTransitionGate } from '../../src/app/session/transition-gate.ts'
import { SESSION_WRITER_HELD_GUIDANCE } from '../../src/runtime/remote/write-failure.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import {
  testGate,
  waitForGate,
  patchHostSessionCreate,
  launchProof,
  hostEventTexts,
  mountedEditor,
  mountRemotePresentationHost,
  mountRemoteRunner,
  seedTurns,
  StubStreamingLlmAdapter,
  type RemoteRunnerFixture,
} from '../support/runner-remote-presentation-fixture.ts'

/** Observe the REAL official unary carrier after the Host has produced its
 * response. Tests may withhold that actual response; they never replace the
 * Host result with a fabricated Session identity. */
function observeSharedFetch(
  life: TestLifecycle,
  observe: (pathname: string, response: Response) => Promise<Response>,
): void {
  const original = HostConnectionService.prototype.createSharedFetchHandler
  HostConnectionService.prototype.createSharedFetchHandler = function patched(channel: '/api') {
    const shared = original.call(this, channel)
    return {
      ...shared,
      async fetch(request: Request, peer: never): Promise<Response> {
        const response = await shared.fetch(request, peer)
        return await observe(new URL(request.url).pathname, response)
      },
    }
  }
  life.defer(() => { HostConnectionService.prototype.createSharedFetchHandler = original })
}

/** A verified launch verdict whose Host Workspace proposal is intentionally
 *  refused by the real Host registry (the path does not exist). */
function refusedLaunchProof(path: string): LaunchWorkspaceVerdict {
  return {
    kind: 'verified',
    launchCwd: path,
    instanceId: 'in-process-fixture-host',
    hostPid: process.pid,
    device: '0',
    inode: '0',
    revalidate: async () => true,
  }
}

async function stagedPngBytes(): Promise<Uint8Array> {
  const require = createRequire(import.meta.url)
  const storeDir = dirname(require.resolve('@deepseek-ai/dsh-attachment-local/package.json'))
  const sharpPath = require.resolve('sharp', { paths: [storeDir] })
  const sharp = require(sharpPath) as { (input: unknown): { png(): { toBuffer(): Promise<Buffer> } } }
  return new Uint8Array(await sharp({
    create: { width: 1, height: 1, channels: 3, background: '#c0ffee' },
  }).png().toBuffer())
}

async function seedBlankWorkspaceSessions(
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionIds: readonly string[],
): Promise<void> {
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  for (const sessionId of sessionIds) {
    await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: host.anchorDir })
    await workspace.attachSession(SessionId(sessionId))
  }
}

async function mountOfficialPeer(
  life: TestLifecycle,
  fixture: RemoteRunnerFixture,
): Promise<Awaited<ReturnType<(typeof import('../support/m3-inprocess/client-runtime.ts'))['createRemoteClientRuntime']>>> {
  const { createRemoteClientRuntime } = await import('../support/m3-inprocess/client-runtime.ts')
  const peer = await createRemoteClientRuntime({ carrier: fixture.aggregate.wire.host.carrier })
  life.defer(() => peer.dispose())
  return peer
}

async function retainPeerSession(
  peer: Awaited<ReturnType<(typeof import('../support/m3-inprocess/client-runtime.ts'))['createRemoteClientRuntime']>>,
  sessionId: string,
) {
  const reference = peer.sessions.retain(SessionId(sessionId), { source: 'controllerOperation' })
  await reference.ready
  const binding = peer.sessions.binding(SessionId(sessionId))
  if (binding === undefined) throw new Error(`the official peer binding for ${sessionId} is absent`)
  return { reference, binding }
}



async function waitForHostText(
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionId: string,
  type: string,
  text: string,
): Promise<void> {
  await waitFor(`the official Host ${type} for ${text}`, () =>
    hostEventTexts(host, sessionId, type).some(value => value.includes(text)), 20_000)
}

function countOfficialSessionCalls(life: TestLifecycle, fixture: RemoteRunnerFixture): {
  readonly creates: unknown[]
  readonly retains: unknown[]
} {
  // RBS blank allocation: the Client no longer calls ClientSessions.create; the
  // ONE official create is delegated by the Host allocation service. Observe
  // the real official Host controller instance (same composition, same wire),
  // never a stub allocator. The private generated namespace is a traceable
  // Cordis proxy and deliberately not monkey-patchable, so a Client-side
  // failure is observed through its settled surface notice instead.
  const controller = fixture.host.ctx.get('sessionController') as unknown as {
    create(options?: unknown): Promise<unknown>
  }
  const sessions = fixture.aggregate.wire.client.sessions as unknown as {
    retain(target: unknown, options: unknown): unknown
  }
  const creates: unknown[] = []
  const retains: unknown[] = []
  const originalCreate = controller.create
  const originalRetain = sessions.retain
  controller.create = function countedCreate(this: unknown, options?: unknown): Promise<unknown> {
    creates.push(options)
    return originalCreate.call(this, options)
  }
  sessions.retain = function countedRetain(this: unknown, target: unknown, options: unknown): unknown {
    retains.push({ target, options })
    return originalRetain.call(this, target, options)
  }
  life.defer(() => {
    controller.create = originalCreate
    sessions.retain = originalRetain
  })
  return { creates, retains }
}



async function openCurrentWorkspace(fixture: RemoteRunnerFixture, draft: string): Promise<void> {
  const editor = mountedEditor(fixture)
  editor.setDraft('/sessions')
  editor.submitDraft()
  await waitFor('the real Session Workspace opens', () =>
    fixture.vt.getViewport().join('\n').includes('Sessions ·'), 20_000)
  editor.setDraft(draft)
  await fixture.vt.waitForRender()
}

async function activateCurrentFolderNew(fixture: RemoteRunnerFixture): Promise<void> {
  fixture.vt.sendInput('\x1b[H')
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\x1b[B')
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\x1b[C')
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\r')
  await fixture.vt.waitForRender()
}

async function waitForApp(fixture: RemoteRunnerFixture): Promise<TuiApp> {
  await waitFor('the real PiTui app is mounted', () => fixture.runnerApp() instanceof TuiApp, 20_000)
  return fixture.runnerApp() as TuiApp
}

test('a failed/fence-dropped hydrate under a LIVE generation retries once (behavioral witness)', { timeout: 90_000 }, async (t) => {
  // RFL-002 behavioral seam — the IMMEDIATE retry branch, not the
  // transport-absent listener: the official Connection generation IS live here
  // (the fixture's wire is mounted), the FIRST cold read answers undefined, so
  // `initLiveRemoteSession` returns undefined and the composition root's
  // identity-change retry runs once under that generation. The separate
  // transport-absent `armRemoteInitRetry` channel listener is covered by its
  // source lock only, and the same-id owner-commit cancellation of an armed
  // listener is static fence review — neither is exercised here.
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'm3-4-pr2-preset'
  const sessionId = 'm3-4-pr2-s3r0-retry'
  const host = await mountRemotePresentationHost(life, presetId)
  await host.harness.create(SessionId(sessionId), undefined, { cwd: host.anchorDir })
  const append = host.ctx.sessions.get(SessionId(sessionId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(append, 1, 1, 'retry')
  let failFirstRead = true
  let liveSubscriptions = 0
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: sessionId,
    host,
    beforeRunnerMount: (presentation) => {
      // Count the LIVE ingress subscriptions this composition installs.
      const ingress = presentation.liveIngress as unknown as {
        subscribe: (...args: never[]) => unknown
      }
      const realSubscribe = ingress.subscribe
      ingress.subscribe = function countedSubscribe(this: unknown, ...args: never[]) {
        liveSubscriptions += 1
        return (realSubscribe as (...a: never[]) => unknown).apply(this, args)
      }
      life.defer(() => { ingress.subscribe = realSubscribe })
      // The first cold read deliberately returns undefined at the reader
      // boundary (no real transport fence is triggered here) while the Connection
      // generation REMAINS live: the identity-change retry branch.
      const reader = presentation.presentationReader as unknown as {
        read: (id: string, signal?: AbortSignal) => Promise<unknown>
      }
      const realRead = reader.read
      reader.read = function failingOnce(this: unknown, id: string, signal?: AbortSignal) {
        if (failFirstRead) {
          failFirstRead = false
          return Promise.resolve(undefined)
        }
        return realRead.call(this, id, signal)
      }
      life.defer(() => { reader.read = realRead })
    },
  })
  await waitFor('the recovered transcript is painted', () => fixture.vt.getViewport().join('').includes('retry answer 1'), 20_000)
  assert.equal(failFirstRead, false, 'the first hydrate really failed (the identity-change retry ran)')
  assert.equal(liveSubscriptions, 1,
    'exactly ONE ingress subscription exists after the retry (the failed attempt installed none)')
  await fixture.dispose()
})

test('navigation: switch, same-id rollover and reconnect re-init the presentation without leaking the old subject', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const sessionA = 'm3-4-pr2-nav-a'
  const sessionB = 'm3-4-pr2-nav-b'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(SessionId(sessionA), undefined, { cwd: seedHost.anchorDir })
  await seedHost.harness.create(SessionId(sessionB), undefined, { cwd: seedHost.anchorDir })
  const appendOf = (id: string) => seedHost.ctx.sessions.get(SessionId(id)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(appendOf(sessionA), 1, 3, 'alpha')
  seedTurns(appendOf(sessionB), 1, 3, 'beta')
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: sessionA, host: seedHost })
  const app = await waitForApp(fixture) as unknown as { footerRenderRowsForTest(): readonly string[] }
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  await waitFor('session A hydrated', () => viewport().includes('alpha answer 3'), 20_000)
  assert.equal(viewport().includes('beta answer 3'), false, 'session B is not mounted yet')
  const bindingOf = (id: string): unknown =>
    fixture.aggregate.wire.client.sessions.binding(SessionId(id))
  const bindingAFirst = bindingOf(sessionA)
  assert.ok(bindingAFirst !== undefined, 'A is retained while it is the current subject')

  // PR4 §1.2: the TUI no longer registers its callbacks into the Host
  // commands service on the Remote branch, so /resume and /fork are driven
  // the way a real user drives them — a submit gesture through the MOUNTED
  // surface (the Client command registry executes the TUI built-in).
  const execute = (line: string): void => {
    const mounted = fixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void }
    mounted.setDraft(line)
    mounted.submitDraft()
  }

  // ── SWITCH A -> B: the same transition seam /resume uses.
  await execute(`/resume ${sessionB}`)
  await waitFor('session B hydrated', () => viewport().includes('beta answer 3'), 20_000)
  await waitFor('session A rows retired', () => viewport().includes('alpha answer 3') === false, 10_000)

  // ── SAME-ID ROLLOVER B: away and back — the same id, a NEW binding OBJECT.
  // The identity claim is asserted on the official binding, never inferred from
  // the test's own steps: the binding captured while A was current must be a
  // DIFFERENT object when the same id is retained again.
  await execute(`/resume ${sessionA}`)
  await waitFor('session A re-hydrated', () => viewport().includes('alpha answer 3'), 20_000)
  assert.equal(viewport().includes('beta answer 3'), false, 'B rows retired after the rollover back to A')
  const bindingASecond = bindingOf(sessionA)
  assert.ok(bindingASecond !== undefined, 'A is retained again after the rollover')
  assert.notStrictEqual(bindingASecond, bindingAFirst,
    'the same session id must come back as a REPLACED exact binding object (the identity the fences key on)')
  // A duplicate render would double the rendered row count for the last turn.
  const rowsForLastTurn = viewport().split('\n').filter(line => line.includes('alpha answer 3')).length
  assert.equal(rowsForLastTurn, 1, 'exactly ONE row for the last turn (no stale/duplicate frame)')

  // ── RECONNECT: NOT "the old screen stayed". The new facts are committed
  // SYNCHRONOUSLY after `reconnect()` aborted the previous generation and
  // before the next one can attach, so the dead generation could not have
  // delivered them: only the NEW generation's authoritative baseline (its
  // durable window AND its projection values) can put them on screen.

  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  seedTurns(appendOf(sessionA), 4, 4, 'offline')
  appendOf(sessionA).append('model/selection', { provider: 'smoke', model: 'offline-model' })
  assert.equal(viewport().includes('offline answer 4'), false,
    'the aborted generation never delivered the new turn')
  await waitFor('reconnected on a NEW generation', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== generationBefore
  }, 20_000)
  await waitFor('the authoritative baseline re-hydrated', () => viewport().includes('offline answer 4'), 20_000)
  assert.equal(viewport().includes('beta answer 3'), false, 'no other subject appears after the reconnect')
  await waitFor('the new generation projection value landed', () => {
    return (app as unknown as {
      statusStore: { snapshot(): { composition?: { model?: { id?: string } } } }
    }).statusStore.snapshot().composition?.model?.id === 'offline-model'
  }, 20_000)
  // History PR2-C supersedes the PR2-A process-global recall claim: the recall
  // list is now scoped to the current carrier+Session (proved by the dedicated
  // recall cases above), so this navigation case asserts only presentation.

  // ── /fork: the Host forks the current session at its latest completed
  // prefix and the TUI ADOPTS the child. The inherited prefix alone cannot
  // prove adoption, so the child is identified from the Host list and then
  // discriminated by a turn committed ONLY to the child (and a parent-only
  // turn that must NOT appear).
  const hostIdsBefore = new Set(seedHost.ctx.sessions.list().map(session => String(session.id)))
  await execute('/fork')
  await waitFor('a new Host session appeared', () => {
    return seedHost.ctx.sessions.list().some(session => !hostIdsBefore.has(String(session.id)))
  }, 20_000)
  const childId = seedHost.ctx.sessions.list()
    .map(session => String(session.id))
    .find(id => !hostIdsBefore.has(id))
  assert.ok(childId !== undefined, 'the fork created a child session')
  assert.notEqual(childId, sessionA, 'the child is a DIFFERENT session')
  const childHeader = (seedHost.ctx.sessions.get(SessionId(childId!)) as unknown as {
    header: { readonly parentSession?: string; readonly isSeeded?: boolean }
  }).header
  assert.equal(childHeader.parentSession, undefined,
    'rc.1 ordinary fork children are independent Sessions with no parent lineage')
  assert.equal(childHeader.isSeeded, true, 'the fork child must be seeded')
  assert.ok(bindingOf(childId!) !== undefined, 'the Client retained the adopted child')
  await waitFor('forked child hydrated', () => viewport().includes('alpha answer 3'), 20_000)
  assert.equal(viewport().includes('beta answer 3'), false,
    'the forked child carries only its own inherited prefix')
  assert.equal(viewport().split('\n').filter(line => line.includes('alpha answer 3')).length, 1,
    'the adoption paints the inherited rows exactly once')
  // The discriminator: a child-only turn must appear, and a parent-only turn
  // must NOT (a surface stuck on the parent would show the opposite).
  await waitFor('parent reference is retired', () => fixture.aggregate.wire.client.sessions.retainInfo(SessionId(sessionA)).getSnapshot().referenceCount === 0, 20_000)
  seedTurns(appendOf(sessionA), 91, 91, 'parent')
  seedTurns(appendOf(childId!), 90, 90, 'child')
  await waitFor('the child-only turn painted', () => viewport().includes('child answer 90'), 20_000)
  assert.equal(viewport().includes('child answer 90'), true,
    'the presentation belongs to the ADOPTED CHILD (its own turn is live)')
  assert.equal(viewport().includes('parent answer 91'), false,
    'a turn committed to the PARENT must not reach the adopted child surface')

  // ── /new: a fresh Remote session (the semantic lifecycle create); the
  // surface re-initializes onto the new subject with no rows carried over.
  await execute('/new')
  await waitFor('new session surface', () => viewport().includes('alpha answer 3') === false, 20_000)
  assert.equal(viewport().includes('alpha answer 3'), false, 'the previous subject retires on /new')
  assert.equal(viewport().includes('beta answer 3'), false, 'and no older subject reappears')
  void app
})

test('explicit Remote New dispatches one Host create and keeps the current exact blank binding', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-same-binding-preset'
  const sessionId = 'rbs-1-same-binding-blank'
  const host = await mountRemotePresentationHost(life, presetId)
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: host.anchorDir })
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(sessionId))
  const listEntered = testGate()
  const listRelease = testGate()
  life.defer(listRelease.open)
  let holdList = false
  observeSharedFetch(life, async (pathname, response) => {
    if (holdList && pathname.endsWith('/session/list')) {
      holdList = false
      listEntered.open()
      await listRelease.promise
    }
    return response
  })
  const fixture = await mountRemoteRunner(life, { presetId, resumeSessionId: sessionId, host, productionSerializer: true })
  life.defer(listRelease.open)
  const sessions = fixture.aggregate.wire.client.sessions
  const bindingBefore = sessions.binding(SessionId(sessionId))
  assert.ok(bindingBefore !== undefined, 'the current blank Session has one official exact binding')
  const refsBefore = sessions.retainInfo(SessionId(sessionId)).getSnapshot().referenceCount
  const calls = countOfficialSessionCalls(life, fixture)
  const reader = fixture.override.presentation.presentationReader as unknown as {
    read(id: string, signal?: AbortSignal): Promise<unknown>
  }
  const originalRead = reader.read
  let hydrateReads = 0
  reader.read = function countedRead(this: unknown, id: string, signal?: AbortSignal): Promise<unknown> {
    hydrateReads += 1
    return originalRead.call(this, id, signal)
  }
  life.defer(() => { reader.read = originalRead })
  const editor = mountedEditor(fixture)
  const app = fixture.runnerApp() as unknown as {
    draftImageStoreForTest?: {
      add(input: { readonly recalledRef: { readonly attachmentId: string; readonly mediaType: 'image/png'; readonly bytes: number; readonly width: number; readonly height: number }; readonly mediaType: 'image/png'; readonly width: number; readonly height: number }): { readonly id: number; readonly placeholder: string }
      values(): readonly unknown[]
      remove(id: number): boolean
    }
    draftFileStoreForTest?: {
      add(input: { readonly name: string; readonly byteLength: number; readonly source: { readonly type: 'recalled'; readonly ref: { readonly attachmentId: string; readonly name: string; readonly bytes: number } } }): { readonly id: number; readonly placeholder: string }
      values(): readonly unknown[]
      remove(id: number): boolean
    }
  }
  assert.ok(app.draftImageStoreForTest !== undefined && app.draftFileStoreForTest !== undefined)
  const image = app.draftImageStoreForTest.add({
    recalledRef: { attachmentId: 'rbs-same-image', mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
    mediaType: 'image/png', width: 1, height: 1,
  })
  const file = app.draftFileStoreForTest.add({
    name: 'rbs-same.txt', byteLength: 3,
    source: { type: 'recalled', ref: { attachmentId: 'rbs-same-file', name: 'rbs-same.txt', bytes: 3 } },
  })
  const stagedDraft = `draft survives same-binding New ${image.placeholder} ${file.placeholder}`

  await openCurrentWorkspace(fixture, '')
  const recallBefore = editor.getInputHistory()
  holdList = true
  await activateCurrentFolderNew(fixture)
  await waitForGate(listEntered, 'the same-binding raw list response')
  editor.setDraft(stagedDraft)
  listRelease.open()
  try {
    await waitFor('same-binding New closes the Browser', () =>
      fixture.vt.getViewport().join('\n').includes('Sessions ·') === false, 20_000)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nlast frame:\n${fixture.vt.getViewport().join('\n')}`)
  }

  assert.equal(calls.creates.length, 1, 'same exact binding still goes through exactly one Host create')
  assert.equal(calls.retains.length, 1, 'the Host result is retained exactly once for the main surface')
  assert.equal(hydrateReads, 0, 'same owner performs no ordinary reset or hydrate')
  assert.strictEqual(sessions.binding(SessionId(sessionId)), bindingBefore, 'the official binding object is unchanged')
  assert.equal(sessions.retainInfo(SessionId(sessionId)).getSnapshot().referenceCount, refsBefore)
  assert.equal(editor.getDraft(), stagedDraft, 'the active draft stays byte-identical')
  assert.strictEqual(app.draftImageStoreForTest.values()[0], image, 'the staged image reference survives same-owner New')
  assert.strictEqual(app.draftFileStoreForTest.values()[0], file, 'the staged file reference survives same-owner New')
  assert.deepEqual(editor.getInputHistory(), recallBefore, 'the same recall scope is not reset')
  await waitFor('the same-owner live catalog is ready after official create', () =>
    fixture.aggregate.presentation.sessionFacts.sessionStatus(sessionId)?.preset === presetId, 20_000)

  app.draftImageStoreForTest.remove(image.id)
  app.draftFileStoreForTest.remove(file.id)
  editor.setDraft('next prompt on same binding')
  editor.submitDraft()
  await waitForHostText(host, sessionId, 'user/message', 'next prompt on same binding')
  assert.equal(hostEventTexts(host, sessionId, 'user/message').filter(value => value.includes('next prompt on same binding')).length, 1,
    'the mounted composer submits through the reused owner exactly once')
})

test('sessionless explicit Remote New commits the first actual owner through the mounted composer', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-first-owner-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const fixture = await mountRemoteRunner(life, { presetId, host, productionSerializer: true })
  await waitFor('the sessionless composer is mounted', () => fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
  const sessions = fixture.aggregate.wire.client.sessions
  const calls = countOfficialSessionCalls(life, fixture)
  const editor = mountedEditor(fixture)
  const app = fixture.runnerApp() as unknown as {
    draftImageStoreForTest?: {
      add(input: { readonly recalledRef: { readonly attachmentId: string; readonly mediaType: 'image/png'; readonly bytes: number; readonly width: number; readonly height: number }; readonly mediaType: 'image/png'; readonly width: number; readonly height: number }): { readonly id: number; readonly placeholder: string }
      values(): readonly unknown[]
      remove(id: number): boolean
    }
    draftFileStoreForTest?: {
      add(input: { readonly name: string; readonly byteLength: number; readonly source: { readonly type: 'recalled'; readonly ref: { readonly attachmentId: string; readonly name: string; readonly bytes: number } } }): { readonly id: number; readonly placeholder: string }
      values(): readonly unknown[]
      remove(id: number): boolean
    }
  }
  assert.ok(app.draftImageStoreForTest !== undefined && app.draftFileStoreForTest !== undefined)
  const image = app.draftImageStoreForTest.add({
    recalledRef: { attachmentId: 'rbs-first-image', mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
    mediaType: 'image/png', width: 1, height: 1,
  })
  const file = app.draftFileStoreForTest.add({
    name: 'rbs-first.txt', byteLength: 3,
    source: { type: 'recalled', ref: { attachmentId: 'rbs-first-file', name: 'rbs-first.txt', bytes: 3 } },
  })
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  let observedGate: SessionTransitionGate | undefined
  let observedIntents = 0
  const originalBeginIntent = SessionTransitionGate.prototype.beginIntent
  SessionTransitionGate.prototype.beginIntent = function observedBeginIntent(this: SessionTransitionGate) {
    observedGate = this
    observedIntents += 1
    return originalBeginIntent.call(this)
  }
  life.defer(() => { SessionTransitionGate.prototype.beginIntent = originalBeginIntent })
  editor.setDraft('/new')
  assert.equal(editor.getDraft(), '/new', 'the mounted editor retains the /new command draft before submission')
  editor.submitDraft()
  let actualId: string | undefined
  await waitFor('the first actual Session is mounted and settled', () => {
    if (observedIntents < 1 || observedGate === undefined || observedGate.pending) return false
    const created = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
    if (created === undefined) return false
    actualId = created
    return sessions.binding(SessionId(created)) !== undefined
      && fixture.aggregate.presentation.sessionFacts.sessionStatus(created)?.preset === presetId
  }, 20_000)
  assert.equal(observedIntents, 1, 'explicit sessionless /new registers one navigation intent')
  assert.ok(actualId !== undefined)
  assert.equal(calls.creates.length, 1)
  assert.deepEqual(calls.creates[0], { workspaceId: expectWorkspaceId(host, actualId), agentPreset: presetId },
    'a sessionless first owner creates without a fabricated candidate id')
  assert.equal(sessions.retainInfo(SessionId(actualId)).getSnapshot().referenceCount, 1)
  assert.strictEqual(app.draftImageStoreForTest.values()[0], image, 'first-owner New preserves the staged image reference')
  assert.strictEqual(app.draftFileStoreForTest.values()[0], file, 'first-owner New preserves the staged file reference')
  assert.equal(editor.getInputHistory().includes('/new'), false, 'the sessionless New command is not imported into Session recall')

  app.draftImageStoreForTest.remove(image.id)
  app.draftFileStoreForTest.remove(file.id)
  await waitFor('the first actual owner composer is ready', () =>
    fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
  editor.setDraft('first owner composer prompt')
  assert.equal(editor.getDraft(), 'first owner composer prompt', 'the mounted editor retains the first prompt after /new settlement')
  editor.submitDraft()
  await waitForHostText(host, actualId, 'user/message', 'first owner composer prompt')
  assert.equal(hostEventTexts(host, actualId, 'user/message').filter(value => value.includes('first owner composer prompt')).length, 1)
  assert.equal(host.ctx.sessions.list().filter(s => !before.has(String(s.id))).length, 1,
    'first prompt after /new reuses the committed Session without creating a second one')
  assert.equal(calls.creates.length, 1, 'first prompt after /new dispatches no second official create')
})

test('explicit Remote New adopts the actual Host id and closes pre-retain and hydrate-to-ingress gaps exactly once', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-actual-id-preset'
  const oldId = 'rbs-1-actual-id-old'
  const candidateId = 'rbs-1-actual-id-candidate'
  const adapter = new StubStreamingLlmAdapter()
  const host = await mountRemotePresentationHost(life, presetId, { llmAdapter: adapter })
  await host.harness.create(SessionId(oldId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: host.anchorDir })
  await host.harness.create(SessionId(candidateId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: host.anchorDir })
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(oldId))
  await workspace.attachSession(SessionId(candidateId))

  const listEntered = testGate()
  const listRelease = testGate()
  const createEntered = testGate()
  const createRelease = testGate()
  const hydrateEntered = testGate()
  const hydrateRelease = testGate()
  life.defer(listRelease.open)
  life.defer(createRelease.open)
  life.defer(hydrateRelease.open)
  let armList = false
  let armCreate = false
  let actualId: string | undefined
  observeSharedFetch(life, async (pathname, response) => {
    if (armList && pathname.endsWith('/session/list')) {
      armList = false
      listEntered.open()
      await listRelease.promise
    }
    if (armCreate && pathname.endsWith('/piTuiSessionAllocation/allocate')) {
      armCreate = false
      const envelope = await response.clone().json() as {
        readonly result?: { readonly ok?: boolean; readonly value?: { readonly sessionId?: unknown } }
      }
      const published = envelope.result?.value?.sessionId
      if (envelope.result?.ok !== true || typeof published !== 'string' || published === '') {
        throw new Error('the real allocation response did not name its published Session')
      }
      actualId = published
      createEntered.open()
      await createRelease.promise
    }
    return response
  })

  let hydrateTarget: string | undefined
  let hydrateArmed = false
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: oldId,
    host,
    productionSerializer: true,
    beforeRunnerMount: presentation => {
      const reader = presentation.presentationReader as unknown as {
        read(id: string, signal?: AbortSignal): Promise<unknown>
      }
      const realRead = reader.read
      reader.read = async function heldHydrate(this: unknown, id: string, signal?: AbortSignal): Promise<unknown> {
        const snapshot = await realRead.call(this, id, signal)
        if (hydrateArmed && id === hydrateTarget) {
          hydrateArmed = false
          hydrateEntered.open()
          await hydrateRelease.promise
        }
        return snapshot
      }
      life.defer(() => { reader.read = realRead })
    },
  })
  life.defer(() => { listRelease.open(); createRelease.open(); hydrateRelease.open() })
  await waitFor('the old owner is mounted', () => fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
  const sessions = fixture.aggregate.wire.client.sessions
  const oldBinding = sessions.binding(SessionId(oldId)) as unknown as {
    session: {
      getSnapshot(): { readonly running: boolean }
      prompt(content: readonly { readonly type: 'text'; readonly text: string }[], mode: 'queue' | 'steer'): Promise<unknown>
    }
  }
  assert.ok(oldBinding !== undefined)
  const releaseOldTurn = adapter.hold(oldId)
  life.defer(releaseOldTurn)
  await oldBinding.session.prompt([{ type: 'text', text: 'old turn stays busy' }], 'queue')
  await waitFor('the old Host turn is running', () => oldBinding.session.getSnapshot().running, 20_000)
  await waitFor('the old model request entered the selective hold', () => adapter.heldStreamCount >= 1, 20_000)

  const peer = await mountOfficialPeer(life, fixture)
  const calls = countOfficialSessionCalls(life, fixture)
  armList = true
  armCreate = true
  const editor = mountedEditor(fixture)
  editor.setDraft('/new')
  editor.submitDraft()

  await waitForGate(listEntered, 'the real raw list response before candidate dispatch')
  const candidateReference = await retainPeerSession(peer, candidateId)
  const candidatePrompt = await candidateReference.binding.session.prompt([{ type: 'text', text: 'candidate started after selection' }], 'queue')
  assert.equal((candidatePrompt as { readonly ok?: boolean }).ok, true, `the live blank candidate refused its peer prompt: ${JSON.stringify(candidatePrompt)}`)
  await waitForHostText(host, candidateId, 'user/message', 'candidate started after selection')
  listRelease.open()

  await waitForGate(createEntered, 'the real session/create response before main retain')
  assert.ok(actualId !== undefined)
  const publishedId = actualId
  assert.notEqual(publishedId, candidateId, 'the Host declined the now-started candidate and published another actual id')
  hydrateTarget = publishedId
  hydrateArmed = true
  const actualReference = await retainPeerSession(peer, publishedId)
  await actualReference.binding.session.prompt([{ type: 'text', text: 'peer event before main retain' }], 'queue')
  await waitForHostText(host, publishedId, 'user/message', 'peer event before main retain')
  await waitFor('the pre-retain peer turn settles', () =>
    actualReference.binding.session.getSnapshot().running === false, 20_000)
  createRelease.open()

  await waitFor('the actual Host id is retained by the main Client', () =>
    sessions.binding(SessionId(publishedId)) !== undefined, 20_000)
  await waitForGate(hydrateEntered, 'the actual-id hydrate snapshot before ingress subscription')
  await actualReference.binding.session.prompt([{ type: 'text', text: 'peer event during hydrate gap' }], 'queue')
  await waitForHostText(host, publishedId, 'user/message', 'peer event during hydrate gap')
  await waitFor('the hydrate-gap peer turn settles', () =>
    actualReference.binding.session.getSnapshot().running === false, 20_000)
  hydrateRelease.open()

  const renderedCount = (text: string): number => fixture.vt.getViewport().join('\n').split('\n')
    .filter(line => line.trimStart().startsWith('❯ ') && line.includes(text)).length
  await waitFor('the pre-retain event paints', () => renderedCount('peer event before main retain') >= 1, 20_000)
  await waitFor('the hydrate-gap event paints', () => renderedCount('peer event during hydrate gap') >= 1, 20_000)
  assert.equal(renderedCount('peer event before main retain'), 1,
    `the pre-retain event is rendered exactly once\n${fixture.vt.getViewport().join('\n')}`)
  assert.equal(renderedCount('peer event during hydrate gap'), 1,
    `the hydrate-gap event is rendered exactly once\n${fixture.vt.getViewport().join('\n')}`)
  assert.equal(hostEventTexts(host, publishedId, 'user/message').filter(value => value.includes('peer event before main retain')).length, 1,
    'the pre-retain peer event is durable exactly once')
  assert.equal(hostEventTexts(host, publishedId, 'user/message').filter(value => value.includes('peer event during hydrate gap')).length, 1,
    'the hydrate-gap peer event is durable exactly once')
  assert.equal(calls.creates.length, 1, 'the real Host decision comes from exactly one create dispatch')
  assert.deepEqual(calls.creates[0], { workspaceId: expectWorkspaceId(host, oldId), sessionId: candidateId, agentPreset: presetId })
  assert.equal(sessions.retainInfo(SessionId(oldId)).getSnapshot().referenceCount, 0,
    'the old Client reference is released only after the actual child commits')
  assert.equal(sessions.retainInfo(SessionId(publishedId)).getSnapshot().referenceCount, 1,
    'the main Client owns one reference to the actual id')
  assert.equal(peer.sessions.retainInfo(SessionId(publishedId)).getSnapshot().referenceCount, 1,
    'the independent official peer owns its separate reference to the actual id')
  assert.equal((host.ctx.get('agents') as unknown as { get(id: unknown): { status: string } | undefined }).get(SessionId(oldId))?.status, 'running',
    'the busy old Host owner is never cancelled')
  assert.equal(hostEventTexts(host, oldId, 'turn/end').length, 0, 'the old Host turn has no durable end')
  assert.ok(host.ctx.sessions.get(SessionId(oldId)), 'detach keeps the old Host Session alive')

  candidateReference.reference.release()
  actualReference.reference.release()
  editor.setDraft('next prompt on actual id')
  editor.submitDraft()
  await waitForHostText(host, publishedId, 'user/message', 'next prompt on actual id')
  assert.equal(hostEventTexts(host, publishedId, 'user/message').filter(value => value.includes('next prompt on actual id')).length, 1)
})

test('a generation rollover inside the mapped-owner handoff releases the actual-id acquisition without adoption or stale notice', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-post-retain-rollover-preset'
  const oldId = 'rbs-1-post-retain-old'
  const candidateId = 'rbs-1-post-retain-candidate'
  const host = await mountRemotePresentationHost(life, presetId)
  await host.harness.create(SessionId(oldId), undefined, { cwd: host.anchorDir })
  await seedBlankWorkspaceSessions(host, [candidateId])
  const oldSession = host.ctx.sessions.get(SessionId(oldId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(oldSession, 1, 1, 'old owner remains after rollover')
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(oldId))
  await workspace.attachSession(SessionId(candidateId))
  const fixture = await mountRemoteRunner(life, { presetId, resumeSessionId: oldId, host, productionSerializer: true })
  await waitFor('the old owner hydrates before the controlled rollover', () =>
    fixture.vt.getViewport().join('\n').includes('old owner remains after rollover'), 20_000)
  const sessions = fixture.aggregate.wire.client.sessions
  const calls = countOfficialSessionCalls(life, fixture)
  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const owners = fixture.aggregate.selected.owners
  const originalFromHandle = owners.fromHandle
  let armRollover = false
  let rolled = false
  owners.fromHandle = function countedFromHandle(this: unknown, handle: Parameters<typeof originalFromHandle>[0]): ReturnType<typeof originalFromHandle> {
    const owner = originalFromHandle.call(this, handle)
    if (armRollover && handle.session.id === candidateId) {
      armRollover = false
      connection.reconnect()
      rolled = true
    }
    return owner
  }
  life.defer(() => { owners.fromHandle = originalFromHandle })
  const generationBefore = connection.generation.getSnapshot()?.id
  const editor = mountedEditor(fixture)
  const noticeBefore = editor.notifyTextForTest()
  armRollover = true
  editor.setDraft('/new')
  editor.submitDraft()
  await waitFor('the official Client generation rolls over after retain', () => {
    const id = connection.generation.getSnapshot()?.id
    return rolled && id !== undefined && id !== generationBefore
  }, 20_000)
  await waitFor('the uncommitted actual-id reference is released', () =>
    sessions.retainInfo(SessionId(candidateId)).getSnapshot().referenceCount === 0, 20_000)
  assert.equal(calls.creates.length, 1)
  assert.deepEqual(calls.creates[0], { workspaceId: expectWorkspaceId(host, oldId), sessionId: candidateId, agentPreset: presetId })
  assert.equal(calls.retains.length, 1)
  assert.ok(sessions.binding(SessionId(oldId)) !== undefined, 'the prior exact owner remains the mounted Client owner')
  assert.ok(fixture.vt.getViewport().join('\n').includes('old owner remains after rollover'), 'no stale actual-id adoption replaces the visible owner')
  await waitFor('the superseded /new command settles without a notice', () =>
    editor.getDraft() === '' && editor.notifyTextForTest() === noticeBefore, 20_000)
  assert.doesNotMatch(editor.notifyTextForTest(), /superseded|failed|Session ready|Session committed/u,
    'a locally superseded actual-id commit must not surface a stale error or ownership claim')
})

test('a real raw Session-list response loss cannot authorize create from the ready Client snapshot', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-raw-list-failure-preset'
  const oldId = 'rbs-1-raw-list-failure-old'
  const blankId = 'rbs-1-raw-list-failure-blank'
  const host = await mountRemotePresentationHost(life, presetId)
  await host.harness.create(SessionId(oldId), undefined, { cwd: host.anchorDir })
  const append = host.ctx.sessions.get(SessionId(oldId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(append, 1, 1, 'old raw-list owner')
  await seedBlankWorkspaceSessions(host, [blankId])
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(oldId))

  let failList = false
  observeSharedFetch(life, async (pathname, response) => {
    if (failList && pathname.endsWith('/session/list')) {
      failList = false
      throw new Error('controlled raw Session-list response loss after the Host answered')
    }
    return response
  })
  const fixture = await mountRemoteRunner(life, { presetId, resumeSessionId: oldId, host, productionSerializer: true })
  await waitFor('the old owner hydrates before the raw-read negative', () =>
    fixture.vt.getViewport().join('\n').includes('old raw-list owner answer 1'), 20_000)
  const sessions = fixture.aggregate.wire.client.sessions
  const oldBinding = sessions.binding(SessionId(oldId))
  const calls = countOfficialSessionCalls(life, fixture)
  const editor = mountedEditor(fixture)

  failList = true
  await openCurrentWorkspace(fixture, 'draft survives raw-list failure')
  await activateCurrentFolderNew(fixture)
  await waitFor('the real raw-list failure is visible', () =>
    fixture.vt.getViewport().join('\n').includes('Host Session list is unavailable'), 20_000)
  assert.equal(calls.creates.length, 0, 'a cached ready list never authorizes create after the raw read fails')
  assert.strictEqual(sessions.binding(SessionId(oldId)), oldBinding, 'the prior exact owner remains current')
  assert.equal(editor.getDraft(), 'draft survives raw-list failure')
  assert.ok(fixture.vt.getViewport().join('\n').includes('Sessions ·'), 'the failed Folder New leaves the Browser open')


  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('the Client reaches a fresh generation', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== generationBefore
  }, 20_000)
  await waitFor('the official Client list is ready again', () =>
    sessions.list.getSnapshot().phase === 'ready', 20_000)
  await openCurrentWorkspace(fixture, '')
  await activateCurrentFolderNew(fixture)
  try {
    await waitFor('the fresh user gesture adopts the eligible blank', () =>
      sessions.binding(SessionId(blankId)) !== undefined, 20_000)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\ncreates=${JSON.stringify(calls.creates)}\nnotice=${editor.notifyTextForTest()}\nlast frame:\n${fixture.vt.getViewport().join('\n')}`)
  }
  assert.equal(calls.creates.length, 1, 'only the deliberate post-reconnect gesture dispatches create')
  assert.deepEqual(calls.creates[0], { workspaceId: expectWorkspaceId(host, oldId), sessionId: blankId, agentPreset: presetId })
})

test('a controlled create response loss is indeterminate, never replayed on reconnect, and a new gesture may reuse the published blank', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-create-response-loss-preset'
  const oldId = 'rbs-1-create-response-loss-old'
  const blankId = 'rbs-1-create-response-loss-blank'
  const host = await mountRemotePresentationHost(life, presetId)
  await host.harness.create(SessionId(oldId), undefined, { cwd: host.anchorDir })
  const append = host.ctx.sessions.get(SessionId(oldId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(append, 1, 1, 'old response-loss owner')
  await seedBlankWorkspaceSessions(host, [blankId])
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(oldId))

  let loseCreateResponse = false
  let publishedWitness: string | undefined
  observeSharedFetch(life, async (pathname, response) => {
    if (loseCreateResponse && pathname.endsWith('/piTuiSessionAllocation/allocate')) {
      loseCreateResponse = false
      const envelope = await response.clone().json() as {
        readonly result?: { readonly ok?: boolean; readonly value?: { readonly sessionId?: unknown; readonly requestedSessionId?: unknown } }
      }
      const published = envelope.result?.value?.sessionId
      if (envelope.result?.ok !== true || typeof published !== 'string' || published === '') {
        throw new Error('the real allocation response did not name its published Session')
      }
      // The actual published identity is the oracle; the requested candidate is
      // correlation only and must never substitute for it.
      publishedWitness = published
      // Shape the post-dispatch loss exactly like the official Gateway's
      // cancellation after rpc.call: the Host already published the Session, so
      // this response must stay indeterminate, never a definite cancellation.
      const cancelled = new Error('controlled post-publication gateway cancellation') as Error & { code?: string }
      cancelled.code = 'gateway/cancelled'
      throw cancelled
    }
    return response
  })
  const fixture = await mountRemoteRunner(life, { presetId, resumeSessionId: oldId, host, productionSerializer: true })
  await waitFor('the old owner hydrates before the create-loss negative', () =>
    fixture.vt.getViewport().join('\n').includes('old response-loss owner answer 1'), 20_000)
  const sessions = fixture.aggregate.wire.client.sessions
  const oldBinding = sessions.binding(SessionId(oldId))
  const calls = countOfficialSessionCalls(life, fixture)
  const editor = mountedEditor(fixture)

  await waitFor('the real New command is installed', () =>
    (editor as unknown as { commandCompletionsForTest(): readonly { readonly name?: string }[] }).commandCompletionsForTest()
      .some(command => command.name === 'new'), 20_000)
  loseCreateResponse = true
  editor.setDraft('/new')
  editor.submitDraft()
  await waitFor('the Client settles the lost allocation reply as indeterminate', () =>
    fixture.vt.getViewport().join('').includes('do not retry')
    || editor.notifyTextForTest().includes('do not retry'), 20_000)
  assert.equal(publishedWitness, blankId, 'the real Host published/reused the actual blank identity before its reply was lost')
  assert.equal(calls.creates.length, 1, 'the lost reply causes no automatic second create')
  assert.strictEqual(sessions.binding(SessionId(oldId)), oldBinding, 'the prior owner is not replaced by an unproven result')
  assert.equal(sessions.binding(SessionId(blankId)), undefined, 'the Client never guesses adoption from the Host-side witness')
  assert.ok(host.ctx.sessions.get(SessionId(blankId)) !== undefined, 'the authoritative Host Session really exists')

  const allocationService = host.ctx.get('piTuiSessionAllocation') as unknown as {
    recordOf(pid: number): { readonly claims: ReadonlyMap<number, string> } | undefined
  }
  assert.equal([...(allocationService.recordOf(process.pid)?.claims.values() ?? [])].includes(publishedWitness!), true,
    'the Host committed the actual published identity as the un-adopted claim')

  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('the Client reaches a fresh generation after the lost reply', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== generationBefore
  }, 20_000)
  await waitFor('the official Client list is ready after reconnect', () =>
    sessions.list.getSnapshot().phase === 'ready', 20_000)
  assert.equal(calls.creates.length, 1, 'reconnect alone never replays the indeterminate create')
  // The same-Host reconnect sync removes the token the Client never adopted:
  // the Host must observe the blank as unoccupied again before the next
  // deliberately retried gesture can reuse it.
  await waitFor('the reconnect sync revokes the un-adopted claim', () =>
    ![...(allocationService.recordOf(process.pid)?.claims.values() ?? [])].includes(publishedWitness!), 20_000)

  await waitFor('the main composer is ready for the deliberate retry', () =>
    fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
  editor.setDraft('/new')
  editor.submitDraft()
  await waitFor('a new user gesture adopts the already-published blank', () =>
    sessions.binding(SessionId(blankId)) !== undefined, 20_000)
  assert.equal(calls.creates.length, 2, 'the second dispatch belongs only to the deliberate new gesture')
  assert.deepEqual(calls.creates[1], { workspaceId: expectWorkspaceId(host, oldId), sessionId: blankId, agentPreset: presetId })
  const recoveredRows = await fixture.aggregate.selected.backend.sessionReader.list(undefined)
  assert.ok(recoveredRows !== undefined)
  assert.equal(recoveredRows.filter(row => row.id === blankId).length, 1,
    'the recovered blank is one official row, not a duplicate Session')
})

function expectWorkspaceId(host: Awaited<ReturnType<typeof mountRemotePresentationHost>>, sessionId: string): string {
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    list(): readonly { readonly id?: unknown; readonly sessionIds: readonly unknown[] }[]
  }
  const workspace = registry.list().find(item => item.sessionIds.some(id => String(id) === sessionId))
  assert.ok(workspace !== undefined, `the official Workspace containing ${sessionId} exists`)
  return String(workspace.id)
}

test('a real Remote ordinary submit carries the Client-sampled request zone — not the Host zone — into the Host source and its time-context injection', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-request-zone'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset, { llmAdapter: new StubStreamingLlmAdapter() })
  await seedHost.harness.create(
    SessionId(mainId),
    { provider: 'smoke', model: 'smoke-model' } as never,
    { cwd: seedHost.anchorDir },
  )
  // The HOST side carries its own zone: the process zone is Amsterdam and the
  // official request-clock row is mounted with an explicit New York display
  // fallback (the Host-owned fallback the request zone must outrank).
  const previousTz = process.env.TZ
  process.env.TZ = 'Europe/Amsterdam'
  life.defer(() => {
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  })
  const timeContext = await import('@deepseek-ai/dsh-time-context')
  await seedHost.ctx.plugin(timeContext as never, { timeZone: 'America/New_York' } as never)
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    resumeSessionId: mainId,
    host: seedHost,
    productionSerializer: true,
  })
  // The CLIENT side is independently controlled: the official
  // `resolvedClientTimeZone()` samples `new Intl.DateTimeFormat()` with no
  // arguments, so a no-argument construction reports the Client runtime's zone
  // (Paris) while every explicit-`timeZone` construction — the Host's own
  // canonicalization and the plugin's formatters — keeps the real behaviour.
  const originalDateTimeFormat = Intl.DateTimeFormat
  let clientZone: string | undefined = 'Europe/Paris'
  const patched = function patchedDateTimeFormat(
    this: unknown,
    ...args: unknown[]
  ): Intl.DateTimeFormat {
    const formatter = Reflect.construct(originalDateTimeFormat, args) as Intl.DateTimeFormat
    if (args.length === 0 && clientZone !== undefined) {
      const resolved = formatter.resolvedOptions.bind(formatter)
      formatter.resolvedOptions = () => ({ ...resolved(), timeZone: clientZone! })
    }
    return formatter
  }
  // Keep the real prototype/static surface (instanceof and
  // `supportedLocalesOf` still resolve) — only the no-argument zone is replaced.
  patched.prototype = originalDateTimeFormat.prototype
  Object.setPrototypeOf(patched, originalDateTimeFormat)
  ;(Intl as { DateTimeFormat: unknown }).DateTimeFormat = patched
  life.defer(() => { (Intl as { DateTimeFormat: unknown }).DateTimeFormat = originalDateTimeFormat })
  const app = await waitForApp(fixture)
  const editor = fixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void }
  // The Host's authoritative log for the resumed Session (the JSONL projection
  // flushes on retirement, so the live log is the readback that exists during
  // the turn — it is the same event stream persistence stores).
  const hostUsers = (): readonly {
    readonly source: { readonly kind?: string; readonly rpcId?: unknown; readonly clientTimeZone?: unknown }
    readonly content: readonly { readonly text?: string }[]
  }[] => {
    const agent = seedHost.ctx.agents.get(SessionId(mainId)) as unknown as {
      session: { snapshotEvents(): ReadonlyArray<{ type: string; data: unknown }> }
    }
    return agent.session.snapshotEvents()
      .filter(event => event.type === 'user/message')
      .map(event => event.data as never)
  }
  const humanMessages = (): ReturnType<typeof hostUsers> => hostUsers().filter(message => message.source.kind === 'user')
  const baseline = humanMessages().length
  try {
    assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, 'Europe/Paris',
      'the Client runtime must report the controlled zone while the Host process zone stays Amsterdam')
    editor.setDraft('remote request zone')
    editor.submitDraft()
    assert.ok(app !== undefined)
    await waitFor('the Remote turn to complete on the Host', () =>
      fixture.vt.getViewport().join('\n').includes('remote reply'), 25_000)
    await waitFor('the Host user message', () => humanMessages().length === baseline + 1, 20_000)

    const human = humanMessages()
    assert.equal(typeof human[baseline]!.source.rpcId, 'string', 'the official identified prompt kept its request id')
    assert.equal(human[baseline]!.source.clientTimeZone, 'Europe/Paris',
      'the CLIENT zone crossed the official SessionFace → generated Remote → Host source (never the Host zone)')
    const injected = hostUsers().filter(message => message.source.kind === 'time-context')
    assert.equal(injected.length, 1, 'the mounted official plugin injected one request-clock snapshot')
    const text = injected[0]!.content.map(part => part.text ?? '').join('\n')
    assert.match(text, /Browser time zone for this request: Europe\/Paris\./u,
      'the model-visible request zone is the Client value, not the Host process zone or the configured fallback')
    assert.equal(text.includes('Amsterdam'), false, 'the Host process zone must never appear as the request zone')
    assert.equal(text.includes('New_York'), false, 'the Host display fallback must never appear as the request zone')

    // L6: the SAME durable reading reaches the mounted surface through the
    // selected Remote Application → official Client event source →
    // RemoteLiveIngress → SessionPresentation → TranscriptFolder path — not by
    // handing Host events to the folder directly. The Context card's producer
    // badge is the row identity; the body carries the request-zone policy.
    const painted = (): string => fixture.vt.getViewport()
      .map(line => line.replace(/\x1b\[[0-9;]*m/gu, '')).join('\n')
    // The ambient card is collapsed by default, so the PAINTED identity is the
    // header/badge; the folded body is read from the same app transcript.
    await waitFor('the time-context Context card paints through the live ingress', () =>
      painted().includes('Context') && painted().includes('time-context'), 20_000)
    const foldedContext = ((app as unknown as {
      messages?: readonly {
        kind?: string
        text?: string
        contextPresentation?: { sourceKind?: string }
      }[]
    }).messages ?? []).filter(message =>
      message.kind === 'system' && message.contextPresentation?.sourceKind === 'time-context')
    assert.equal(foldedContext.length, 1,
      'exactly one time-context row reached the presentation through the live ingress')
    assert.match(foldedContext[0]!.text ?? '',
      /Browser time zone for this request: Europe\/Paris\./u,
      'the folded Context body is the official durable reading, not a rebuilt value')

    // Per-submit sampling: the NEXT send samples the Client runtime again, and it
    // never rewrites the earlier message's stored zone.
    clientZone = 'UTC'
    editor.setDraft('second request zone')
    editor.submitDraft()
    await waitFor('the second Host user message', () => humanMessages().length === baseline + 2, 20_000)
    assert.deepEqual(humanMessages().map(message => message.source.clientTimeZone).slice(baseline),
      ['Europe/Paris', 'UTC'],
      'each human submit carries the zone sampled at ITS OWN send point')
  } finally {
    await fixture.dispose()
  }
})

test('ONE real Host event updates MULTIPLE Client projection faces, and the reconnect baseline reverts a poisoned value', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-projection-multikey'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(
    SessionId(mainId),
    { provider: 'smoke', model: 'smoke' } as never,
    { cwd: seedHost.anchorDir },
  )
  const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(session, 1, 2, 'multi')
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  const app = await waitForApp(fixture)
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(mainId) as never) as {
    session: {
      readonly projections: {
        faceOf(key: string): { getSnapshot(): unknown }
        apply(key: string, value: unknown, seq: number): void
        seqOf(key: string): number | undefined
      }
    }
  } | undefined
  assert.ok(binding !== undefined, 'the retained binding serves the official projection faces')
  const statusStore = (app as unknown as {
    statusStore: { snapshot(): { usage?: { tokens?: { input?: number; output?: number } } } }
  }).statusStore
  /** The official Host projection registry: its per-event change listener is
   *  the SAME change set the wire frame carries (the Client's control frame is
   *  `{seq, changes[]}`), so the keys/seq below are observed, never invented. */
  const projections = seedHost.ctx.get('sessionProjections') as unknown as {
    onEventChanged(listener: (session: unknown, changes: readonly { readonly key: string }[], seq: unknown) => void): () => void
    snapshot(session: unknown, keys: readonly string[]): { readonly values: Readonly<Record<string, unknown>> }
  }
  const frames: Array<{ readonly keys: string[]; readonly seq: number }> = []
  const unsubscribe = projections.onEventChanged((changedSession, changes, seq) => {
    if (changedSession !== session) return
    frames.push({ keys: changes.map(change => change.key), seq: Number(seq) })
  })
  life.defer(unsubscribe)
  // The baseline painted the seeded lifetime usage (2 turns x 1 token) through
  // the official tokenUsage projection — the consumer state a stale frame must
  // not survive.
  await waitFor('the seeded tokenUsage baseline painted', () => {
    const tokens = statusStore.snapshot().usage?.tokens
    return tokens?.input === 2 && tokens?.output === 2
  }, 20_000)

  // ONE real committed event that changes MULTIPLE client-visible units. The
  // exact key set comes from the Host's own per-event change listener.
  session.append('assistant/message', {
    turn: 3,
    step: 0,
    message: {
      id: 'multi-key-assistant',
      role: 'assistant',
      content: [{ type: 'text', text: 'multi-key answer' }],
      source: { kind: 'model', provider: 'smoke', model: 'smoke' },
    },
    stream: [{ type: 'chunk', time: Date.now() - 1, chunk: { type: 'text-delta', index: 0, text: 'x' } }],
    usage: { inputTokens: 7, outputTokens: 11 },
  }, { surfaceOp: 'append' })
  await waitFor('a real MULTI-KEY Host projection frame', () =>
    frames.some(frame => frame.keys.length >= 2 && frame.keys.includes('tokenUsage')), 20_000)
  const frame = frames.find(entry => entry.keys.length >= 2 && entry.keys.includes('tokenUsage'))!
  const frameTruth = projections.snapshot(session, frame.keys)
  const facesMatch = (truth: Readonly<Record<string, unknown>>): boolean =>
    frame.keys.every(key => isDeepStrictEqual(binding.session.projections.faceOf(key).getSnapshot(), truth[key]))
  await waitFor('every changed key of the frame crossed the wire', () => facesMatch(frameTruth.values), 20_000)
  for (const key of frame.keys) {
    assert.deepEqual(binding.session.projections.faceOf(key).getSnapshot(), frameTruth.values[key],
      `the Client faceOf(${key}) equals the official session/projections readback in the SAME frame`)
  }
  const usageTruth = frameTruth.values.tokenUsage as {
    readonly uncachedInputTokens: number
    readonly outputTokens: number
  }
  await waitFor('the mounted consumer repaints the new tokenUsage truth', () => {
    const tokens = statusStore.snapshot().usage?.tokens
    return tokens?.input === usageTruth.uncachedInputTokens && tokens?.output === usageTruth.outputTokens
  }, 20_000)

  // POISON the pre-reconnect generation's Client store for one changed key: a
  // value the Host never produced, at a higher seq than the live frame.
  const poison = { uncachedInputTokens: 999_999, outputTokens: 888_888, cacheReadTokens: 0, cacheWriteTokens: 0 }
  binding.session.projections.apply('tokenUsage', poison, (binding.session.projections.seqOf('tokenUsage') ?? 0) + 1_000)
  assert.deepEqual(binding.session.projections.faceOf('tokenUsage').getSnapshot(), poison,
    'the pre-reconnect Client store now holds the poisoned value')

  // RECONNECT: the new generation's authoritative baseline must REVERT the
  // poisoned value and re-establish every key of the observed frame.

  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('reconnected on a NEW generation', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== generationBefore
  }, 20_000)
  await waitFor('the reconnect baseline reverts the poisoned tokenUsage face', () =>
    isDeepStrictEqual(binding.session.projections.faceOf('tokenUsage').getSnapshot(), frameTruth.values.tokenUsage), 20_000)
  await waitFor('the mounted consumer repaints the authoritative usage', () => {
    const tokens = statusStore.snapshot().usage?.tokens
    return tokens?.input === usageTruth.uncachedInputTokens && tokens?.output === usageTruth.outputTokens
  }, 20_000)
  const truthAfterReconnect = projections.snapshot(session, frame.keys)
  for (const key of frame.keys) {
    assert.deepEqual(binding.session.projections.faceOf(key).getSnapshot(), truthAfterReconnect.values[key],
      `the reconnect baseline re-established the official ${key} value`)
  }
})

/* ───────── §7.4-5 literal skill gesture + Host pre-step (review F8) ────── */

test('literal skill gesture over a mounted Remote surface: the Client delivers the ORIGINAL line, the HOST pre-step injects the body', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-skill-gesture'
  const hostPreset = 'm3-4-pr2-preset'
  const BODY_MARKER = 'PR4-HOST-INJECTED-SKILL-BODY'
  const host = await mountRemotePresentationHost(life, hostPreset)
  // The Host-side skill authority the official `dsh-tool-skill` pre-step
  // reads. The Client NEVER loads a body on this branch (its semantic
  // resolveSkill is explicitly unavailable), so the marker can only come
  // from the Host pre-step.
  // The fixture Host mounts the REAL official Skill registry; the fixture
  // skill is a real runtime contribution on it (the Host pre-step reads the
  // same authority a filesystem provider would supply).
  host.ctx.skills.register({
    name: 'pr4-skill',
    description: 'the fixture skill',
    content: BODY_MARKER,
    source: 'runtime',
    invocation: { userInvocable: true, modelInvocable: false },
  })
  const toolSkill = await import('@deepseek-ai/dsh-tool-skill')
  await host.ctx.plugin(toolSkill as never, undefined as never)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host, productionSerializer: true })
  const editor = fixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void; getDraft(): string }
  const eventsOf = (): Array<{ type: string; data: unknown }> => (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents()

  // Refresh the catalog explicitly (production `/reload`): installs the
  // snapshot that registers the skill wrapper for the gesture.
  editor.setDraft('/reload')
  editor.submitDraft()
  await waitFor('the catalog refresh applied with the skill', () =>
    fixture.vt.getViewport().join('').includes('skills'), 30_000)

  editor.setDraft('/pr4-skill do the thing')
  editor.submitDraft()

  // The gesture line travels VERBATIM as one ordinary user message (the SAME
  // transport-aware prepared-prompt pipeline an ordinary prompt uses) …
  await waitFor('the literal gesture line landed durably', () => eventsOf().some(event =>
    event.type === 'user/message' && JSON.stringify(event.data).includes('/pr4-skill do the thing')), 40_000)
  // … and the HOST pre-step injects the body.
  await waitFor('the Host pre-step injected the skill body', () => eventsOf().some(event =>
    event.type === 'user/message' && JSON.stringify(event.data).includes(BODY_MARKER)), 40_000)
  const literals = eventsOf().filter(event => event.type === 'user/message'
    && JSON.stringify(event.data).includes('/pr4-skill do the thing'))
  assert.equal(literals.length, 1, 'EXACTLY ONE literal user gesture (never duplicated)')
  const injected = eventsOf().filter(event => event.type === 'user/message'
    && JSON.stringify(event.data).includes(BODY_MARKER))
  assert.equal(injected.length, 1, 'exactly one injected body message')
  assert.ok(JSON.stringify(injected[0]!.data).includes('skill-invocation'),
    'the injection rides the official skill-invocation source kind')
})

/* ─────────── PR5 §12 Slice E: real-holder writer-held recovery ─────────── */

/** The two-process Session-writer holder (see test/support). */
const SESSION_WRITER_HOLDER = fileURLToPath(new URL('../support/session-writer-holder.mjs', import.meta.url))

interface WriterHolder {
  /** SIGKILL the holder and await its exit (idempotent). */
  kill(): Promise<void>
}

/** Start the holder against the fixture Host's shared persistence root and wait
 *  until it reports `holding`. */
async function startWriterHolder(
  life: TestLifecycle,
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionId: string,
): Promise<WriterHolder> {
  const child = spawn(process.execPath, [
    SESSION_WRITER_HOLDER,
    join(host.workRoot, 'persistence'),
    sessionId,
    host.anchorDir,
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk })
  const exited = new Promise<void>(resolve => { child.once('close', () => { resolve() }) })
  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
  life.defer(kill)
  await waitFor('the holder reports an acquired writer lease', () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('writer holder exited before acquiring the lease')
    return output.split('\n').includes('holding')
  }, 20_000)
  return { kill }
}

/** Read the durable events straight off the Host persistence root. */
async function readDurableEvents(
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionId: string,
): Promise<readonly { readonly type: string; readonly data?: unknown }[]> {
  const persistence = (host.ctx as unknown as {
    sessionPersistence: {
      open(id: unknown, mode: 'read'): Promise<{
        read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>
        close(): Promise<void>
      }>
    }
  }).sessionPersistence
  const handle = await persistence.open(SessionId(sessionId), 'read')
  try {
    const read = await handle.read()
    return read.events
  } finally {
    await handle.close()
  }
}

/** Read the durable event types straight off the Host persistence root. */
async function readDurableEventTypes(
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionId: string,
): Promise<readonly string[]> {
  return (await readDurableEvents(host, sessionId)).map(event => event.type)
}

test('card-less preset commands report their actual Session outcome without forging Host command events', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'm7-c-default'
  const alternate = 'm7-c-alternate'
  const host = await mountRemotePresentationHost(life, presetId, {
    presetProfile: [{ id: presetId }, { id: alternate }],
  })
  const fixture = await mountRemoteRunner(life, {
    host, presetId, productionSerializer: true, launchWorkspace: launchProof(host.anchorDir),
  })
  const editor = mountedEditor(fixture)
  const app = fixture.runnerApp() as TuiApp
  const notices: Array<{ text: string; kind: 'info' | 'error' }> = []
  const originalNotify = app.notify
  app.notify = function (text, kind = 'info') {
    notices.push({ text, kind })
    originalNotify.call(this, text, kind)
  }
  life.defer(() => { app.notify = originalNotify })
  const viewport = () => fixture.vt.getViewport().join('\n').replace(/\s+/gu, ' ')
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  const submit = (text: string) => { editor.setDraft(text); editor.submitDraft() }
  const report = async (command: string, expected: string, kind: 'info' | 'error' = 'info') => {
    const cut = notices.length
    submit(command)
    await waitFor(command + ' visible result', () => viewport().includes(expected), 20_000)
    const matching = notices.slice(cut).filter(notice => notice.text.includes(expected))
    assert.equal(matching.length, 1)
    assert.equal(matching[0]!.kind, kind, command + ': ' + JSON.stringify(matching))
  }
  await waitFor('sessionless composer', () => viewport().includes('❯'), 20_000)
  const defaultId = host.ctx.get('agentPresets')!.defaultId
  await report('/preset status', `preset: none · default: ${defaultId}`)
  await report('/preset default', `default preset: ${defaultId}`)
  await report('/preset missing-m7-c', 'not found', 'error')
  // A painted composer is usable before the Host Workspace preflight settles.
  // The clean pending-preset acknowledgement requires the confirmed directory,
  // otherwise the same successful selection legitimately reports degraded skills.
  await waitFor('sessionless Host directory confirmed', () => {
    const frame = viewport()
    return frame.includes('Host directory:') && !frame.includes('Checking Host directory:')
  }, 20_000)
  await report(`/preset ${alternate}`, `new sessions will start on preset ${alternate}`)
  assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 0)
  submit('/new')
  let id: string | undefined
  await waitFor('new Session uses pending preset', () => {
    id = host.ctx.sessions.list().map(session => String(session.id)).find(value => !before.has(value))
    return id !== undefined && fixture.aggregate.presentation.sessionFacts.sessionStatus(id)?.preset === alternate
  }, 20_000)
  assert.ok(id)
  const sessionId = id
  await report('/preset status', `preset: ${alternate} · default: ${defaultId}`)
  await report(`/preset ${presetId}`, `session preset switched to ${presetId}`)
  assert.equal(fixture.aggregate.presentation.sessionFacts.sessionStatus(sessionId)?.preset, presetId)
  submit('start the preset session')
  await waitFor('assistant turn settled', () => viewport().includes('remote reply')
    && host.ctx.agents.get(SessionId(sessionId))?.status === 'idle', 20_000)
  // Linux can exercise the actual terminal clipboard leg without touching
  // a developer's native clipboard. The Direct clipboard suite covers the
  // other delivery legs independently.
  if (process.platform === 'linux') {
    // /copy reads the Client's durable window, not the live stream or Host
    // Agent status. Wait for this Session's actual assistant message.
    await waitFor('the Client received the durable assistant reply', () =>
      fixture.aggregate.wire.client.sessions.binding(SessionId(sessionId))?.eventSource.getSnapshot().entries
        .some(entry => entry.type === 'event' && entry.event.type === 'assistant/message'
          && entry.event.data.message.content.some(block => block.type === 'text' && block.text === 'remote reply')) === true, 20_000)
    const writes: string[] = []
    const originalWrite = process.stdout.write
    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    const helperKeys = ['TMUX', 'DISPLAY', 'WAYLAND_DISPLAY'] as const
    const saved = helperKeys.map(key => [key, process.env[key]] as const)
    for (const key of helperKeys) delete process.env[key]
    process.stdout.write = ((chunk: string | Uint8Array) => {
      const value = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (value.includes('\x1b]52;c;')) {
        writes.push(value)
        return true
      }
      return originalWrite.call(process.stdout, chunk)
    }) as typeof process.stdout.write
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    try {
      await report('/copy', 'copied last assistant message')
      const payload = Buffer.from('remote reply', 'utf8').toString('base64')
      assert.equal(writes.filter(value => value.includes(`\x1b]52;c;${payload}\x07`)).length, 1,
        'one clipboard delivery carries the actual assistant text')
    } finally {
      process.stdout.write = originalWrite
      if (originalIsTTY === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY
      else Object.defineProperty(process.stdout, 'isTTY', originalIsTTY)
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
  await report(`/preset ${alternate}`, 'has already started', 'error')
  assert.equal(fixture.aggregate.presentation.sessionFacts.sessionStatus(sessionId)?.preset, presetId)
  await report(`/preset default ${alternate}`, `default preset set: ${alternate}`)
  assert.equal(host.ctx.get('agentPresets')!.defaultId, alternate)
  assert.match(readFileSync(join(host.workRoot, 'profile', 'cordis.patch.yml'), 'utf8'),
    new RegExp(`selectedDefault: ${alternate}`))
  await report('/preset status', `preset: ${presetId} · default: ${alternate}`)
  const committedSession = host.ctx.sessions.get(SessionId(sessionId))!
  const events = committedSession.snapshotEvents().map(event => event.type)
  assert.equal(events.filter(type => type === 'agent-preset/selected').length, 1)
  assert.ok(!events.some(type => type === 'command/run' || type === 'command/done'))
  const durable = await readDurableEventTypes(host, sessionId)
  assert.ok(!durable.some(type => type === 'command/run' || type === 'command/done'))
  assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 1)
})

test('a REAL two-process writer-held Remote Session — prompt, /title and /preset recover structurally, and an explicit retry commits after the holder exits', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const heldId = 'm3-5-pr5-writer-held'
  const hostPreset = 'm3-4-pr2-preset'
  const altPreset = 'm3-5-pr5-alt-preset'
  const promptText = 'a prompt against a held writer'
  const host = await mountRemotePresentationHost(life, hostPreset)
  let selectModelCalls = 0
  observeSharedFetch(life, async (pathname, response) => {
    if (pathname.endsWith('/session/selectModel')) selectModelCalls += 1
    return response
  })
  // FAIL-CLOSED PRECONDITION: another process owns the kernel write lease.
  const holder = await startWriterHolder(life, host, heldId)
  // The runner resumes the EXTERNALLY persisted cold Session: the read/open is
  // allowed, the write lease is not.
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    resumeSessionId: heldId,
    host,
    productionSerializer: true,
    extraPresetIds: [altPreset],
  })
  const editor = fixture.runnerApp() as unknown as {
    setDraft(text: string): void
    submitDraft(): void
    getDraft(): string
  }
  const viewport = (): string => fixture.vt.getViewport().join('')
  /** The displayed/current Session preset authority the runner reads on Remote
   *  (`SessionReader.sessionStatus(id).preset` — the same read `/preset status`
   *  and the picker's "← current" mark consume). */
  const displayedPreset = (sessionId: string): string | undefined =>
    fixture.aggregate.presentation.sessionFacts.sessionStatus(sessionId)?.preset
  /** The RENDERED welcome-card preset row — the real user-visible sink fed by
   *  `updateWelcomeCard()`/`app.setWelcomeCard(...)`. The box layout pads the
   *  label, so a restored `/preset <id>` editor line (one space) never matches. */
  const renderedPresetRow = (): string | undefined =>
    fixture.vt.getViewport().find(row => /\bpreset\s{2,}\S/u.test(row))

  // ---- E2: ordinary prompt source -> decision -> sink --------------------
  editor.setDraft(promptText)
  editor.submitDraft()
  await waitFor('the writer-held guidance rendered for the prompt', () =>
    viewport().includes('already in use'), 40_000)
  assert.equal(editor.getDraft(), promptText,
    'the human draft is restored EXACTLY once (a double restore would append it twice)')
  assert.ok(!viewport().includes('Submitting'), 'the optimistic submit row is terminally settled')
  assert.ok(!viewport().includes('submission failed'),
    'a proven refusal never takes the generic submission-failure path')
  assert.deepEqual(await readDurableEventTypes(host, heldId), ['turn/start', 'turn/end'],
    'the refused prompt appended NO durable user/message')
  assert.equal(host.ctx.agents.get(SessionId(heldId)), undefined,
    'the refused write never activated a Host Agent')

  // ---- E3: /title <name> (secondary surface) -----------------------------
  editor.setDraft('/title held-title')
  editor.submitDraft()
  await waitFor('the held /title restores the command with the guidance', () =>
    editor.getDraft() === '/title held-title' && viewport().includes('already in use'), 40_000)
  assert.ok(!viewport().includes('title set:'),
    'no fake title success notice on a refused rename')
  assert.deepEqual(await readDurableEventTypes(host, heldId), ['turn/start', 'turn/end'],
    'the refused rename mutated no durable title state')

  // ---- E4: /preset <id> (secondary surface) ------------------------------
  // The displayed/current preset baseline BEFORE the refused switch (an
  // intentionally ABSENT value is a real baseline here: the externally created
  // Session carries no preset row, so the guard is "it never becomes the
  // requested alternate"; the durable-log assertion below is the authoritative
  // proof that the switch never committed). BOTH the render-visible welcome
  // row and the projection read are compared before/after.
  const heldDisplayBefore = displayedPreset(heldId)
  const heldRenderedBefore = renderedPresetRow()
  assert.notEqual(heldDisplayBefore, altPreset,
    'the held Session must not already display the requested alternate preset')
  assert.ok(!(heldRenderedBefore ?? '').includes(altPreset),
    'the rendered welcome card must not already show the requested alternate preset')
  editor.setDraft(`/preset ${altPreset}`)
  editor.submitDraft()
  await waitFor('the held /preset restores the command with the guidance', () =>
    editor.getDraft() === `/preset ${altPreset}` && viewport().includes('already in use'), 40_000)
  assert.ok(!viewport().includes('preset switched to'),
    'no optimistic preset selection on a refused switch')
  assert.deepEqual(await readDurableEventTypes(host, heldId), ['turn/start', 'turn/end'],
    'the refused preset switch appended no agent-preset/selected')
  assert.equal(displayedPreset(heldId), heldDisplayBefore,
    'the refused switch did not repaint the displayed Session preset')
  assert.equal(renderedPresetRow(), heldRenderedBefore,
    'the refused switch did not repaint the rendered welcome-card preset row')

  // ---- E5: surviving model adapter against the SAME real holder ----------
  const models = fixture.aggregate.selected.backend.catalog.models
  await waitFor('the held Session retains its readable Client binding', () =>
    fixture.aggregate.wire.client.sessions.binding(SessionId(heldId)) !== undefined, 20_000)
  const heldBinding = fixture.aggregate.wire.client.sessions.binding(SessionId(heldId))!
  const selectionFaceBefore = heldBinding.session.projections.faceOf('modelSelection').getSnapshot()
  const selectionBefore = models.sessionSelection(heldId)
  const durableBeforeModel = await readDurableEvents(host, heldId)
  const modelOutcome = await models.selectSessionModel(heldId, { provider: 'smoke', model: 'smoke-alt' })
  assert.equal(modelOutcome.ownership, 'current')
  assert.equal(modelOutcome.outcome.kind, 'rejected',
    `the held model selection must be refused: ${modelOutcome.ownership}/${modelOutcome.outcome.kind}`)
  if (modelOutcome.outcome.kind === 'rejected') {
    assert.equal(modelOutcome.outcome.error.code, 'session/writer-held')
    assert.deepEqual(modelOutcome.outcome.error.details, { sessionId: heldId })
    assert.equal(modelOutcome.outcome.error.message, SESSION_WRITER_HELD_GUIDANCE)
  }
  assert.equal(selectModelCalls, 1, 'the exact model refusal dispatches ONE Host call and never retries')
  assert.deepEqual(models.sessionSelection(heldId), selectionBefore,
    'the refused model switch must not change the displayed selection')
  assert.deepEqual(heldBinding.session.projections.faceOf('modelSelection').getSnapshot(), selectionFaceBefore,
    'the official modelSelection projection stays unchanged')
  assert.deepEqual(await readDurableEvents(host, heldId), durableBeforeModel,
    'the refused model switch appends no durable model/selection event')

  // ---- D4: explicit recovery positive control ----------------------------
  await holder.kill()
  editor.setDraft('/title recovered-title')
  editor.submitDraft()
  const recoveredTitleRow = (): { readonly type: string; readonly data: unknown } | undefined =>
    (host.ctx.sessions.get(SessionId(heldId)) as unknown as {
      snapshotEvents(): Array<{ readonly type: string; readonly data: unknown }>
    } | undefined)?.snapshotEvents().find(event => event.type === 'session/title'
      && (event.data as { readonly title?: unknown } | undefined)?.title === 'recovered-title')
  await waitFor('the explicit retry commits the exact recovered title', () =>
    recoveredTitleRow() !== undefined, 40_000)
  assert.equal((recoveredTitleRow()!.data as { readonly source?: { readonly kind?: string } }).source?.kind, 'user',
    'the committed title is the real user rename, never a generated one')
  assert.notEqual(displayedPreset(heldId), altPreset,
    'the explicit recovery must not surface the refused alternate preset')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(editor.getDraft(), '',
    'the settled successful /title command is consumed, not restored')
})

test('a TRUE indeterminate Remote /preset <id> is consumed by the outer settlement and never restored', { timeout: 90_000 }, async (t) => {
  // The fact under test is the APPLICATION draft disposition after a genuine
  // indeterminate result, not Host writer ownership (plan §12 E5). The Remote
  // preset operation result is therefore controlled at the adapter port; the
  // handler, the command settlement owner and the TUI surface stay real, and
  // the gesture is driven through the real editor (`submitDraft`), never by
  // calling the handler directly.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-5-pr5-preset-indeterminate'
  const hostPreset = 'm3-4-pr2-preset'
  const committedPreset = 'm3-5-pr5-preset-a'
  const altPreset = 'm3-5-pr5-preset-b'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    extraPresetIds: [committedPreset, altPreset],
  })
  const editor = fixture.runnerApp() as unknown as {
    setDraft(text: string): void
    submitDraft(): void
    getDraft(): string
  }
  const sessionEvents = (): Array<{ readonly type: string }> =>
    (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): Array<{ readonly type: string }>
    }).snapshotEvents()
  /** The displayed/current Session preset authority (`/preset status`, the
   *  picker's "← current" mark). */
  const displayedPreset = (): string | undefined =>
    fixture.aggregate.presentation.sessionFacts.sessionStatus(mainId)?.preset
  /** The RENDERED welcome-card preset row — the real user-visible sink fed by
   *  `updateWelcomeCard()`/`app.setWelcomeCard(...)`, independently of the
   *  projection read above. */
  const renderedPresetRow = (): string | undefined =>
    fixture.vt.getViewport().find(row => /\bpreset\s{2,}\S/u.test(row))
  const viewport = (): string => fixture.vt.getViewport().join('')

  // A REAL, committed switch first: it gives the displayed/current preset a
  // DEFINED authoritative baseline (the guard below is then non-trivial) AND
  // makes the rendered welcome-card preset row observable.
  editor.setDraft(`/preset ${committedPreset}`)
  editor.submitDraft()
  await waitFor('the real preset switch commits', () => displayedPreset() === committedPreset, 40_000)
  await waitFor('the rendered welcome card shows the committed preset', () =>
    (renderedPresetRow() ?? '').includes(committedPreset), 30_000)
  const baselinePreset = displayedPreset()
  assert.equal(baselinePreset, committedPreset,
    'the live Session displays its authoritative committed preset before the indeterminate switch')
  assert.ok((renderedPresetRow() ?? '').includes(committedPreset),
    'the rendered welcome card is the authoritative baseline before the indeterminate switch')
  const commitsBefore = sessionEvents().filter(event => event.type === 'agent-preset/selected').length
  assert.equal(commitsBefore, 1, 'the real baseline switch committed exactly one durable selection')

  // Only now replace the Remote preset operation result with a TRUE
  // indeterminate one: the fact under test is the application draft
  // disposition, not Host writer ownership.
  const presets = fixture.aggregate.selected.backend.catalog.presets
  let dispatches = 0
  Object.assign(fixture.aggregate.selected.backend.catalog, {
    presets: {
      available: () => presets.available(),
      roster: (signal?: AbortSignal) => presets.roster(signal),
      resolve: (id?: string, signal?: AbortSignal) => presets.resolve(id, signal),
      defaultId: () => presets.defaultId(),
      selectSessionPreset: async () => {
        dispatches += 1
        return {
          ownership: 'current' as const,
          outcome: {
            kind: 'indeterminate' as const,
            error: { code: 'agent-preset/select-indeterminate', message: 'the recompose ran but the durable append failed' },
          },
        }
      },
    },
  })

  editor.setDraft(`/preset ${altPreset}`)
  editor.submitDraft()
  await waitFor('the indeterminate preset notice rendered', () =>
    fixture.vt.getViewport().join('').includes('do not retry'), 30_000)
  assert.equal(dispatches, 1, 'the switch dispatched exactly once — no automatic retry')
  assert.equal(editor.getDraft(), '',
    'a true indeterminate result must NOT restore the typed command as retry-ready intent')
  assert.ok(!fixture.vt.getViewport().join('').includes('preset switched to'),
    'no optimistic preset selection is presented')
  assert.equal(displayedPreset(), baselinePreset,
    'an indeterminate switch leaves the displayed/current Session preset at its authoritative value')
  assert.ok((renderedPresetRow() ?? '').includes(committedPreset),
    'the rendered welcome-card preset row still shows the authoritative preset')
  assert.ok(!viewport().includes(altPreset),
    'the requested alternate preset never reaches the rendered surface (the suppressed draft is empty)')
  assert.equal(sessionEvents().filter(event => event.type === 'agent-preset/selected').length, commitsBefore,
    'an indeterminate switch commits no durable preset selection')
})

test('a TRUE indeterminate Remote /title <name> is consumed by the outer settlement and surfaces the no-retry notice', { timeout: 90_000 }, async (t) => {
  // External review F5: the `/title` indeterminate branch suppresses the draft
  // disposition, but the Remote Client-owned command path renders no command
  // card either — so without its own notice the user saw the command vanish
  // with no explanation. As in the `/preset` E5 case, the fact under test is
  // the APPLICATION disposition/presentation, so only the Remote operation
  // result is controlled; the handler, the command settlement owner, the TUI
  // surface and the editor gesture stay real.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-5-pr5-title-indeterminate'
  const hostPreset = 'm3-4-pr2-preset'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
  })
  const editor = fixture.runnerApp() as unknown as {
    setDraft(text: string): void
    submitDraft(): void
    getDraft(): string
  }
  const sessionEvents = (): Array<{ readonly type: string }> =>
    (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): Array<{ readonly type: string }>
    }).snapshotEvents()

  // The COMPOSED Remote session writer is the /title handler's business owner:
  // replace only its operation result with a post-dispatch uncertainty.
  const writer = fixture.aggregate.selected.backend.sessionWriter
  let renames = 0
  Object.assign(writer, {
    rename: async () => {
      renames += 1
      return {
        kind: 'indeterminate' as const,
        error: { code: 'gateway/internal', message: 'the rename may have committed' },
      }
    },
  })

  editor.setDraft('/title indeterminate-title')
  editor.submitDraft()
  await waitFor('the indeterminate title notice is rendered', () =>
    fixture.vt.getViewport().join('').includes('do not retry'), 30_000)
  assert.equal(renames, 1, 'the rename dispatched exactly once — no automatic retry')
  assert.equal(editor.getDraft(), '',
    'an indeterminate title write must NOT restore the typed command as retry-ready intent')
  assert.ok(fixture.vt.getViewport().join('').includes('session title result is indeterminate'),
    'the user-visible notice names the indeterminate title settlement')
  assert.ok(!sessionEvents().some(event => event.type === 'session/title'),
    'the indeterminate rename committed no durable title row')
})

test('a Remote TSP /resume failure is visible once and an indeterminate outcome never restores the command', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'prc-remote-resume-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  await host.harness.create(SessionId('prc-current'), undefined, { cwd: host.anchorDir })
  await host.harness.create(SessionId('prc-target'), undefined, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, {
    host,
    presetId,
    resumeSessionId: 'prc-current',
    renderer: 'tsp',
    sessionBrowser: true,
  })
  const pane = fixture.pane
  assert.ok(pane, 'the Remote TSP pane must be mounted')
  const composerText = (): string | undefined => {
    const composer = wireNodes({ frames: () => pane.frames() }).find(node => node.id === 'dock.composer')
    return typeof composer?.p === 'object' && composer.p !== null && typeof (composer.p as { text?: unknown }).text === 'string'
      ? (composer.p as { text: string }).text
      : undefined
  }
  const clearComposer = async (): Promise<void> => {
    for (let index = 0; index < (composerText() ?? '').length; index += 1) pane.input.type('\x7f')
    await waitFor('the composer to clear', () => (composerText() ?? '') === '', 15_000)
  }
  const submit = async (line: string): Promise<void> => {
    pane.input.type(line)
    await waitFor(`the composer to hold ${line}`, () => composerText() === line, 15_000)
    pane.input.type('\r')
  }
  const lifecycle = fixture.override.selected.backend.sessionLifecycle as unknown as {
    open: (...args: never[]) => Promise<unknown>
  }
  const originalOpen = lifecycle.open
  life.defer(() => { lifecycle.open = originalOpen })
  try {
    lifecycle.open = async () => ({
      ownership: 'current',
      outcome: { kind: 'unavailable', message: 'session "prc-target" is lease-held' },
    })
    await submit('/resume prc-target')
    await waitFor('the Remote failure notice', () => pane.output.text().includes('lease-held'), 25_000)
    assert.equal(pane.output.text().split('lease-held').length - 1, 1,
      'the card-less Remote route publishes the /resume failure exactly once')
    assert.equal(composerText(), '/resume prc-target',
      'a real failure keeps the command draft retryable')
    await clearComposer()

    lifecycle.open = async () => ({
      ownership: 'superseded',
      outcome: { kind: 'opened', handle: { session: { id: 'prc-target' } } },
    })
    await submit('/resume prc-target')
    await waitFor('the Remote indeterminate notice', () => pane.output.text().includes('do not retry automatically'), 25_000)
    assert.equal(pane.output.text().split('do not retry automatically').length - 1, 1,
      'the indeterminate result is visible exactly once')
    assert.equal(composerText(), '',
      'an indeterminate open is not restored as a retryable command')
  } finally {
    lifecycle.open = originalOpen
  }
})

test('Schedule History navigates to the receipt Session, releasing only the old Client reference', { timeout: 90_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const source = 'schedule-source'
  const receipt = 'schedule-receipt-target'
  const taskTarget = 'schedule-current-target'
  const presetId = 'schedule-navigation-preset'
  const llm = new StubStreamingLlmAdapter()
  const release = llm.hold()
  life.defer(release)
  const host = await mountRemotePresentationHost(life, presetId, { llmAdapter: llm })
  await seedBlankWorkspaceSessions(host, [source, receipt, taskTarget])
  const receiptSession = host.ctx.sessions.get(SessionId(receipt)) as unknown as Parameters<typeof seedTurns>[0]
  seedTurns(receiptSession, 1, 1, 'receipt navigation')
  const entry: ScheduleCatalogEntry = {
    id: 'schedule-navigation' as never,
    kind: 'daily',
    title: 'Morning report',
    prompt: 'Current task prompt',
    time: '09:00:00',
    timeZone: 'UTC',
    scheduledAt: '2026-06-01T09:00:00.000Z',
    target: { kind: 'session', sessionId: taskTarget as never },
    lastDelivery: {
      scheduledAt: '2026-06-01T09:00:00.000Z',
      deliveredAt: '2026-06-01T09:01:00.000Z',
      messageId: 'receipt-message' as never,
      targetSessionId: receipt as never,
    },
    involvedSessionIds: [],
    status: 'active',
    updatedAt: '2026-06-01T08:00:00.000Z',
  }
  const fixture = await mountRemoteRunner(life, {
    host, presetId, resumeSessionId: source, productionSerializer: true,
    beforeRunnerMount: (_presentation, aggregate) => {
      const port = aggregate.selected.backend.schedule
      assert.ok(port)
      vi.spyOn(port, 'catalog').mockResolvedValue([entry])
      vi.spyOn(port, 'deliveryLimits').mockResolvedValue({ newSessionIntervalSeconds: 60 })
      vi.spyOn(port, 'list').mockResolvedValue({ items: [entry], shown: 1, total: 1, limit: 20, offset: 0 })
      vi.spyOn(port, 'view').mockResolvedValue(entry)
      vi.spyOn(port, 'history').mockResolvedValue({
        id: entry.id,
        records: [{ ...entry.lastDelivery!, prompt: 'Stored delivery instruction' }],
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
        retention: { days: 30, records: 200 },
      })
      vi.spyOn(port, 'onChanged').mockReturnValue(() => {})
    },
  })
  const editor = mountedEditor(fixture)
  const view = () => fixture.vt.getViewport().join('\n')
  const refs = (id: string) => fixture.aggregate.wire.client.sessions.retainInfo(SessionId(id)).getSnapshot().referenceCount
  const running = () => fixture.aggregate.presentation.sessionFacts.running(source)
  try {
    editor.setDraft('hold source turn')
    editor.submitDraft()
    await waitFor('source turn running', () => llm.heldStreamCount === 1 && running() === true, 20_000)
    assert.equal(refs(source), 1)
    editor.setDraft('/schedule')
    editor.submitDraft()
    await waitFor('Schedule catalog', () => view().includes('Morning report'), 20_000).catch(error => {
      throw new Error(view(), { cause: error })
    })
    fixture.vt.sendInput('\r')
    await waitFor('Schedule details', () => view().includes('Schedule · Details'), 20_000)
    fixture.vt.sendInput('h')
    await waitFor('receipt history', () => view().includes('Stored delivery instruction'), 20_000)
    fixture.vt.sendInput('\r')
    await waitFor('receipt transcript and composer painted after Schedule closes', () =>
      refs(receipt) === 1 && refs(source) === 0
      && !view().includes('Schedule ·')
      && view().includes('receipt navigation answer 1')
      && view().includes('❯'), 20_000)
    assert.equal(refs(taskTarget), 0)
    assert.equal(llm.heldStreamCount, 1)
    assert.equal(host.ctx.sessions.get(SessionId(source))!.snapshotEvents().some(e => e.type === 'turn/end'), false,
      'navigation did not stop the original Host turn')
  } finally {
    release()
  }
})

test('Remote TSP ordinary and accelerated input route busy delivery and preserve queued work on cancel', { timeout: 120_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const sessionId = SessionId('tsp-busy-cancel')
  const presetId = 'tsp-busy-preset'
  const llm = new StubStreamingLlmAdapter()
  const release = llm.hold()
  life.defer(release)
  const host = await mountRemotePresentationHost(life, presetId, { llmAdapter: llm })
  await host.harness.create(sessionId, { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, { host, presetId, resumeSessionId: String(sessionId), renderer: 'tsp', productionSerializer: true })
  const pane = fixture.pane
  assert.ok(pane)
  const composerText = () => wireNodes({ frames: () => pane.frames() }).find(node => node.id === 'dock.composer')?.p.text
  const submit = async (marker: string, gesture = '\r') => {
    await waitFor('composer clear', () => composerText() === '', 20_000)
    pane.input.type(marker)
    await waitFor(`composer accepts ${marker}`, () => composerText() === marker, 20_000)
    pane.input.type(gesture)
  }
  const events = () => host.ctx.sessions.get(sessionId)!.snapshotEvents()
  const occurrences = (marker: string) => events().flatMap(event =>
    event.type === 'agent/inbox/spliced' ? event.data.inserted
      .filter(row => row.content.some(part => part.type === 'text' && part.text === marker))
      .map(row => ({ target: event.data.target, rpcId: row.source && 'rpcId' in row.source ? row.source.rpcId : undefined, id: row.id })) : [])
  const messages = (marker: string) => events().filter(event => event.type === 'user/message'
    && event.data.content.some(part => part.type === 'text' && part.text === marker))
  const running = () => fixture.aggregate.presentation.sessionFacts.running(String(sessionId))
  try {
    await submit('held opener')
    await waitFor('held model stream', () => llm.heldStreamCount === 1 && running() === true, 20_000)
    const initial = occurrences('held opener')
    assert.equal(initial.length, 1)
    assert.ok(initial[0]!.rpcId)
    await submit('ordinary busy input')
    await waitFor('ordinary busy accepted', () => occurrences('ordinary busy input').length > 0, 20_000)
    await submit('accelerated busy input', '\u001b[13;5u')
    await waitFor('accelerated busy accepted', () => occurrences('accelerated busy input').length > 0, 20_000)
    const queue = occurrences('ordinary busy input')
    const steer = occurrences('accelerated busy input')
    assert.equal(queue.length, 1)
    assert.equal(steer.length, 1)
    assert.equal(queue[0]!.target, 'next-turn')
    assert.equal(steer[0]!.target, 'next-step')
    assert.ok(queue[0]!.rpcId && steer[0]!.rpcId)
    assert.equal(new Set([initial[0]!.rpcId, queue[0]!.rpcId, steer[0]!.rpcId]).size, 3)
    assert.equal(running(), true)
    await waitFor('composer clear before cancel', () => composerText() === '', 20_000)
    pane.input.type('\u001b')
    await waitFor('the held turn is canceled', () => running() === false && events().some(e => e.type === 'turn/end'), 20_000)
    const end = events().find(e => e.type === 'turn/end')
    assert.deepEqual(end?.data.reason, { kind: 'aborted', reason: { kind: 'user' } })
    await waitFor('preserved queue in official pending projection', () =>
      fixture.aggregate.selected.backend.pendingInputReader.snapshot(String(sessionId))?.items
        .some(item => JSON.stringify(item).includes('ordinary busy input')) === true, 20_000)
    assert.equal(events().filter(e => e.type === 'agent/inbox/spliced' && JSON.stringify(e.data).includes('"outcome":"canceled"')).length, 0)
    release()
    await submit('wake after cancel')
    await waitFor('preserved queue and wake settle durably', () =>
      messages('ordinary busy input').length === 1 && messages('wake after cancel').length === 1 && running() === false, 20_000)
    assert.equal(messages('ordinary busy input').length, 1)
    assert.equal(messages('wake after cancel').length, 1)
  } finally {
    release()
  }
})

// ── M4 PR4: the manual Client reload across the real composition ────────────

/** An LLM endpoint that counts REAL model requests (the negative witness). */
class CountingLlmAdapter extends StubStreamingLlmAdapter {
  streams = 0
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.streams += 1
    yield* super.stream(options)
  }
}

/**
 * The `/reload-client` command must ride the REAL production chain:
 * TuiApp input → the SubmissionController's existing line classifier → the
 * live Client registry → the composition root's Client-local safety gate →
 * the ONE process-owned capability injected through the internal startup
 * settlement. This suite proves the accepted and refused process decisions are
 * each reached EXACTLY once per bare command, that the fixed refusal notice is
 * the ONE visible outcome, and that neither path becomes a model prompt. The
 * Client-local safety reasons themselves are proven by the owner-level suites;
 * the real PTY/install/reload process proof is the two-package upgrade smoke
 * (U08).
 */
test('the live /reload-client command reaches the ONE process capability with its fixed notice', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const results: ClientReloadRequestResult[] = []
  let next: ClientReloadRequestResult = { kind: 'accepted' }
  const adapter = new CountingLlmAdapter()
  const fixture = await mountRemoteRunner(life, {
    llmAdapter: adapter,
    // The argued-line control below is an ORDINARY submission (a real Host
    // turn), so this suite mounts the production prompt serializer.
    productionSerializer: true,
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      requestClientReload: () => {
        results.push(next)
        return next
      },
    },
  })
  try {
    const app = fixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(request?: 'enter'): void }
    await waitFor('sessionless Remote surface', () => fixture.vt.getViewport().join('').length > 0, 20_000)
    const refusalNotice = 'Client reload failed: the installed replacement Client is unavailable or incompatible.'

    // 1. ACCEPTED: the live registry executes the bare command and the process
    //    capability is called exactly ONCE — with no duplicate notice and no
    //    model prompt.
    app.setDraft('/reload-client')
    app.submitDraft()
    await waitFor('accepted reload request', () => results.length === 1, 20_000)
    assert.deepEqual(results, [{ kind: 'accepted' }])
    assert.equal(adapter.streams, 0, 'the reload command became a model prompt')
    assert.doesNotMatch(fixture.vt.getViewport().join('\n'), /Client reload (blocked|failed|skipped)/u,
      'an accepted request published a redundant notice')

    // 2. REFUSED: the process decision's fixed notice is the ONE visible
    //    outcome and the same surface keeps accepting commands.
    next = { kind: 'refused', reason: 'target-invalid' }
    app.setDraft('/reload-client')
    app.submitDraft()
    await waitFor('refused reload request', () => results.length === 2, 20_000)
    await waitFor('refusal notice', () => fixture.vt.getViewport().join('\n').includes(refusalNotice), 20_000)
    assert.equal(fixture.vt.getViewport().join('\n').split(refusalNotice).length - 1, 1,
      'the refusal notice must be published exactly once')
    assert.equal(adapter.streams, 0, 'a refused reload became a model prompt')

    // 3. The ARGUED line is not an invocation: it never reaches the Client
    //    registry's reload handler (or the process capability) — it follows the
    //    ordinary submission route instead.
    app.setDraft('/reload-client anything')
    app.submitDraft()
    await waitFor('argued line became an ordinary submission', () => adapter.streams === 1, 20_000)
    assert.equal(results.length, 2, 'an argued /reload-client line reached the reload handler')
  } finally {
    await fixture.dispose()
  }
})

/** Seed one completed durable turn on a pre-mounted Host fixture. */
async function seedHostCompletedTurn(
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionId: string,
  prompt: string,
  response: string,
  cwd: string = host.anchorDir,
): Promise<void> {
  await host.harness.create(SessionId(sessionId), undefined, { cwd })
  const session = host.ctx.sessions.get(SessionId(sessionId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', {
    id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: `a-${sessionId}`, role: 'assistant',
      content: [{ type: 'text', text: response }],
      source: { kind: 'model', provider: 'smoke', model: 'smoke' },
    },
    stream: [], usage: { inputTokens: 10, outputTokens: 5 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

test('a preselected Remote runner resolves a unique prefix through the official Client roster and publishes the resumed owner', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const hostPreset = 'm3-4-pr2-preset'
  const target = 'abcdef12-remote-cli-target'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await seedHostCompletedTurn(host, target, 'remote cli prompt', 'remote cli resumed answer')
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    host,
    sessionLaunch: { kind: 'lookup', query: 'abcdef12' },
  })
  await waitFor('Remote CLI unique-prefix resume', () => fixture.vt.getViewport().join('\n').includes('remote cli resumed answer'), 20_000)
  const frame = fixture.vt.getViewport().join('\n')
  assert.ok(!frame.includes('type a message to start a session'), 'a resumed Session replaces the sessionless Welcome')
  assert.ok(!frame.includes('Back [Esc]'), 'a pre-mount resume never opens the Session Browser')
})

test('a Remote generation replacement between the Workspace baseline and the roster abandons -c', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const hostPreset = 'm3-4-pr2-preset'
  const target = 'remote-cli-generation-target'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await seedHostCompletedTurn(host, target, 'remote generation prompt', 'remote generation answer', process.cwd())
  const registry = host.ctx.get('workspaceRegistry') as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void>; detachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(process.cwd())
  await workspace.attachSession(SessionId(target))

  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    host,
    sessionLaunch: { kind: 'continue' },
    beforeRunnerMount: (_presentation, aggregate) => {
      const backend = aggregate.selected.backend as unknown as {
        sessionReader: { list(...args: unknown[]): Promise<unknown> }
      }
      const originalList = backend.sessionReader.list.bind(backend.sessionReader)
      let reconnected = false
      backend.sessionReader.list = async (...args: unknown[]) => {
        if (!reconnected) {
          reconnected = true
          const connection = aggregate.wire.client.connection as unknown as {
            generation: { getSnapshot(): { readonly id: number } | undefined }
            reconnect(): void
          }
          const before = connection.generation.getSnapshot()?.id
          connection.reconnect()
          await waitFor('a new Remote generation before the roster', () => {
            const id = connection.generation.getSnapshot()?.id
            return id !== undefined && id !== before
          }, 20_000)
          // The membership changes under the NEW generation: only a stale
          // baseline would still contain this Session, so pairing it with the
          // new roster would fabricate a candidate.
          await workspace.detachSession(SessionId(target))
        }
        return originalList(...args)
      }
    },
  })

  await waitFor('continue connection-change notice', () => fixture.vt.getViewport().join('\n')
    .includes('the Host connection changed while reading the workspace'), 20_000)
  const frame = fixture.vt.getViewport().join('\n')
  assert.ok(frame.includes('type a message to start a session'), 'the generation change keeps the sessionless Welcome')
  assert.ok(!frame.includes('Back [Esc]'), '-c never opens the Browser on a generation change')
  assert.ok(!frame.includes('remote generation answer'), 'no stale-membership owner was published')
})

test('a preselected Remote runner continues the confirmed Workspace member selected by the official Workspace facts', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const hostPreset = 'm3-4-pr2-preset'
  const target = 'remote-cli-continue-target'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await seedHostCompletedTurn(host, target, 'remote continue prompt', 'remote continue answer', process.cwd())
  // The Host Workspace membership is a Host fact: seed the official registry
  // row the same way the Host controller would for a Session created there.
  const registry = host.ctx.get('workspaceRegistry') as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(process.cwd())
  await workspace.attachSession(SessionId(target))
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    host,
    sessionLaunch: { kind: 'continue' },
  })
  await waitFor('Remote CLI continue resume', () => fixture.vt.getViewport().join('\n').includes('remote continue answer'), 20_000)
  const frame = fixture.vt.getViewport().join('\n')
  assert.ok(!frame.includes('No readable sessions in this Host workspace'), 'the official membership contains the seeded Session')
  assert.ok(!frame.includes('Back [Esc]'), '-c never opens the Session Browser')
})

test('an uncommitted Remote hydrate is diagnosed and keeps the committed Host owner', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-1-not-ready-hydrate-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const diagnosticsPath = join(host.workRoot, 'r2-f3-hydrate-diag.log')
  const previousLog = process.env.DSH_PI_TUI_LOG
  process.env.DSH_PI_TUI_LOG = diagnosticsPath
  life.defer(() => {
    if (previousLog === undefined) delete process.env.DSH_PI_TUI_LOG
    else process.env.DSH_PI_TUI_LOG = previousLog
  })
  const diagnosticsText = (): string => {
    try { return readFileSync(diagnosticsPath, 'utf8') } catch { return '' }
  }
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    beforeRunnerMount: presentation => {
      const reader = presentation.presentationReader as { read(sessionId: string, signal?: AbortSignal): Promise<unknown> }
      reader.read = async () => undefined
    },
  })
  await waitFor('the sessionless composer is mounted', () => fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  const editor = mountedEditor(fixture)
  editor.setDraft('/new')
  editor.submitDraft()
  let actualId: string | undefined
  await waitFor('the committed but non-ready first owner is published', () => {
    const created = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
    if (created === undefined) return false
    actualId = created
    return diagnosticsText().includes('remote live hydration was not committed')
  }, 20_000)
  assert.ok(actualId !== undefined)
  assert.equal(fixture.aggregate.wire.client.sessions.binding(SessionId(actualId)) !== undefined, true,
    'the committed Host identity is retained even though hydration was not committed')
})

for (const kind of ['failed', 'superseded'] as const) {
  test(`a ${kind} Remote catalog outcome is diagnosed and keeps the committed Host owner`, { timeout: 90_000 }, async (t) => {
    const life = testLifecycle({ after: t.onTestFinished })
    const presetId = `rbs-1-not-ready-${kind}-catalog-preset`
    const host = await mountRemotePresentationHost(life, presetId)
    const diagnosticsPath = join(host.workRoot, `r2-f3-${kind}-diag.log`)
    const previousLog = process.env.DSH_PI_TUI_LOG
    process.env.DSH_PI_TUI_LOG = diagnosticsPath
    life.defer(() => {
      if (previousLog === undefined) delete process.env.DSH_PI_TUI_LOG
      else process.env.DSH_PI_TUI_LOG = previousLog
    })
    const diagnosticsText = (): string => {
      try { return readFileSync(diagnosticsPath, 'utf8') } catch { return '' }
    }
    const fixture = await mountRemoteRunner(life, {
      presetId,
      host,
      productionSerializer: true,
      beforeRunnerMount: presentation => {
        const commandSource = presentation.commandSource as {
          captureTransportToken(sessionId: string): unknown
          isTransportTokenCurrent(sessionId: string, token: unknown): boolean
        }
        if (kind === 'failed') {
          commandSource.captureTransportToken = () => { throw new Error('controlled Remote catalog identity failure') }
        } else {
          commandSource.isTransportTokenCurrent = () => false
        }
      },
    })
    await waitFor('the sessionless composer is mounted', () => fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
    const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
    const editor = mountedEditor(fixture)
    editor.setDraft('/new')
    editor.submitDraft()
    let actualId: string | undefined
    await waitFor(`the committed first owner reports ${kind} catalog readiness`, () => {
      const created = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
      if (created === undefined) return false
      actualId = created
      return diagnosticsText().includes(`catalog refresh ${kind}`)
    }, 20_000)
    assert.ok(actualId !== undefined)
    assert.equal(fixture.aggregate.wire.client.sessions.binding(SessionId(actualId)) !== undefined, true,
      'a non-ready catalog must not roll back the committed Host identity')
  })
}

test('normal public Remote launch joins the first prompt while the model-directory consumer is pending', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-normal-launch-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const createEntered = testGate()
  const createRelease = testGate()
  const catalogEntered = testGate()
  const catalogRelease = testGate()
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  let officialCreateDispatches = 0
  try {
    const fixture = await mountRemoteRunner(life, {
      presetId,
      host,
      productionSerializer: true,
      startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
      launchWorkspace: launchProof(host.anchorDir),
      beforeRunnerMount: (_presentation, aggregate) => {
        patchHostSessionCreate(life, host, async () => {
          officialCreateDispatches += 1
          createEntered.open()
          await createRelease.promise
        })

        const models = aggregate.selected.backend.catalog.models
        const origLoadDirectory = models.loadDirectory
        models.loadDirectory = async function patchedModelDirectory(this: unknown, signal?: AbortSignal) {
          catalogEntered.open()
          await catalogRelease.promise
          return origLoadDirectory.call(this, signal)
        }
        life.defer(() => { models.loadDirectory = origLoadDirectory })
      },
    })
    await waitForGate(createEntered, 'activation create is held')
    await waitForGate(catalogEntered, 'model-directory consumer read is held')
    await waitFor('composer is painted while activation create and model-directory consumer are held', () =>
      fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
    assert.equal(host.ctx.sessions.list().filter(s => !before.has(String(s.id))).length, 0,
      'no Session or prompt exists while activation create and directory consumer are held')
    const editor = mountedEditor(fixture)
    editor.setDraft('early prompt during activation')
    assert.equal(editor.getDraft(), 'early prompt during activation', 'the mounted editor retains the early prompt')
    editor.submitDraft()
    assert.equal(host.ctx.sessions.list().filter(s => !before.has(String(s.id))).length, 0,
      'no Session or prompt exists while activation create is still held')

    createRelease.open()
    let actualId: string | undefined
    await waitFor('activation commits one Session and delivers the joined prompt before directory consumer settles', () => {
      const created = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
      if (created === undefined) return false
      actualId = created
      return hostEventTexts(host, created, 'user/message').some(value => value.includes('early prompt during activation'))
    }, 20_000)
    assert.equal(catalogRelease.entered(), false,
      'the joined first prompt must become durable before the model-directory consumer read settles')
    assert.ok(actualId !== undefined)
    assert.equal(host.ctx.sessions.list().filter(s => !before.has(String(s.id))).length, 1,
      'normal launch plus joined first prompt creates exactly one Session')
    assert.equal(fixture.aggregate.wire.client.sessions.retainInfo(SessionId(actualId)).getSnapshot().referenceCount, 1)
    assert.equal(hostEventTexts(host, actualId, 'user/message').filter(value => value.includes('early prompt during activation')).length, 1)
    assert.equal(officialCreateDispatches, 1, 'exactly one official create was dispatched across normal launch and joined first prompt')
    catalogRelease.open()
  } finally {
    createRelease.open()
    catalogRelease.open()
  }
})

test('normal public Remote launch activates an unselected workspace zero times and reuses an eligible blank on warm launch', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-warm-reuse-preset'

  // Negative control: unverified workspace never triggers automatic activation.
  const unselectedHost = await mountRemotePresentationHost(life, presetId)
  const beforeUnselected = new Set(unselectedHost.ctx.sessions.list().map(session => String(session.id)))
  const unselected = await mountRemoteRunner(life, {
    presetId,
    host: unselectedHost,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: { kind: 'unverified', reason: 'controlled unverified launch cwd' },
  })
  await waitFor('unselected composer paints', () => unselected.vt.getViewport().join('\n').includes('❯'), 20_000)
  assert.equal(unselectedHost.ctx.sessions.list().filter(s => !beforeUnselected.has(String(s.id))).length, 0,
    'unselected normal launch creates zero Sessions')
  await unselected.runnerFiber.dispose()
  await unselected.aggregate.selected.disposeTransport()

  // Warm normal launch in a Host Workspace with an existing eligible blank reuses it.
  const host = await mountRemotePresentationHost(life, presetId)
  const existingBlankId = 'rbs-2-existing-eligible-blank'
  await host.harness.create(SessionId(existingBlankId), { provider: 'smoke', model: 'smoke-model' } as never, { cwd: host.anchorDir })
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(existingBlankId))
  const beforeWarm = new Set(host.ctx.sessions.list().map(session => String(session.id)))

  const warmCreates: Array<{ readonly input: unknown; readonly result: unknown }> = []
  const warm = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: () => {
      const controller = host.ctx.get('sessionController') as unknown as {
        create(request: unknown): Promise<{ readonly sessionId: string }>
      }
      const original = controller.create
      controller.create = async function patched(this: unknown, request: unknown) {
        const result = await original.call(this, request)
        warmCreates.push({ input: request, result: result.sessionId })
        return result
      }
      life.defer(() => { controller.create = original })
    },
  })
  await waitFor('warm normal launch finishes its activation create', () => warmCreates.length > 0, 20_000)
  await waitFor('warm normal launch binds the existing eligible blank', () =>
    warm.aggregate.wire.client.sessions.binding(SessionId(existingBlankId)) !== undefined, 20_000)
  assert.equal(warmCreates.length, 1, 'warm normal launch dispatches one official create')
  assert.equal(warmCreates[0]?.result, existingBlankId, 'Host returns the reused eligible blank id')
  assert.deepEqual(
    host.ctx.sessions.list().map(session => String(session.id)).filter(id => !beforeWarm.has(id)),
    [],
    'warm normal launch reuses the eligible blank without creating a second Session',
  )
  assert.equal(hostEventTexts(host, existingBlankId, 'user/message').length, 0, 'activation starts zero user turns')
  // Prove the warm reused blank reached genuine readiness (not just binding):
  // a prompt submits directly to existingBlankId with zero second create.
  const warmEditor = mountedEditor(warm)
  warmEditor.setDraft('warm reused prompt')
  warmEditor.submitDraft()
  await waitFor('warm reused blank accepts prompt when ready', () =>
    hostEventTexts(host, existingBlankId, 'user/message').some(value => value.includes('warm reused prompt')), 20_000)
  assert.equal(warmCreates.length, 1, 'prompt on ready warm blank dispatches zero second creates')
})

test('normal public Remote launch holds live-only /plan until live catalog applies and executes on the Host', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-live-catalog-plan-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const planInvocations: Array<{ readonly sessionId: string; readonly rawInput: string }> = []
  const commandsService = host.ctx.get('commands') as unknown as {
    register(def: {
      name: string
      description: string
      handler: (inv: { agent: { session: { id: string } }; rawInput: string }) => { kind: 'success'; text: string }
    }, scope?: unknown): () => void
  }
  const agentsService = host.ctx.get('agents') as unknown as {
    get(id: unknown): unknown
  }
  const hostSessions = host.ctx.sessions as unknown as {
    list(): Array<{ id: unknown }>
  }
  const registeredPlanAgents = new Set<string>()
  const ensureHostScopedPlan = (sessionId: string): void => {
    if (registeredPlanAgents.has(sessionId)) return
    const agent = agentsService.get(SessionId(sessionId))
    if (agent === undefined) return
    registeredPlanAgents.add(sessionId)
    const dispose = commandsService.register({
      name: 'plan',
      description: 'Enter plan mode (live-only Host command)',
      handler: (inv) => {
        planInvocations.push({ sessionId: String(inv.agent.session.id), rawInput: inv.rawInput })
        return { kind: 'success', text: 'Plan mode enabled' }
      },
    }, agent)
    life.defer(dispose)
  }
  const catalogEntered = testGate()
  const catalogRelease = testGate()
  const before = new Set(hostSessions.list().map(session => String(session.id)))
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: (presentation) => {
      const commandSource = presentation.commandSource as {
        readCommands(sessionId: string, signal?: AbortSignal): Promise<unknown>
      }
      const origRead = commandSource.readCommands
      let heldOnce = false
      commandSource.readCommands = async function patchedRead(this: unknown, sessionId: string, signal?: AbortSignal) {
        ensureHostScopedPlan(sessionId)
        if (!heldOnce) {
          heldOnce = true
          catalogEntered.open()
          await catalogRelease.promise
        }
        return origRead.call(this, sessionId, signal)
      }
      life.defer(() => { commandSource.readCommands = origRead })
    },
  })
  life.defer(() => catalogRelease.open())
  await catalogEntered.promise
  const actualId = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
  assert.ok(actualId !== undefined, 'actual owner is already published while live catalog is held')
  assert.equal(fixture.aggregate.wire.client.sessions.binding(SessionId(actualId)) !== undefined, true)

  const editor = mountedEditor(fixture)
  editor.setDraft('/plan')
  editor.submitDraft()
  assert.equal(planInvocations.length, 0, 'live-only /plan waits for live catalog before dispatching')
  assert.equal(hostEventTexts(host, actualId, 'user/message').length, 0,
    'live-only /plan is not dispatched as a model prompt while catalog is pending')

  catalogRelease.open()
  await waitFor('live-only /plan executes on the Host after live catalog applies', () =>
    planInvocations.length === 1, 20_000)
  assert.deepEqual(planInvocations, [{ sessionId: actualId, rawInput: '' }])
  assert.equal(hostEventTexts(host, actualId, 'user/message').length, 0,
    '/plan executed as a Host command with zero model prompt leakage')
})

test('immediate /exit and global /keybindings bypass a pending normal Remote activation', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-immediate-controls-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const createEntered = testGate()
  const createRelease = testGate()
  const exits: number[] = []
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    onExit: (code) => { exits.push(code) },
    beforeRunnerMount: () => {
      patchHostSessionCreate(life, host, async () => {
        createEntered.open()
        await createRelease.promise
      })
    },
  })
  // Register AFTER mountRemoteRunner so LIFO teardown releases the gate BEFORE runnerFiber.dispose().
  life.defer(() => createRelease.open())
  await createEntered.promise
  await waitFor('composer paints while activation is held', () => fixture.vt.getViewport().join('\n').includes('❯'), 20_000)

  const editor = mountedEditor(fixture)
  editor.setDraft('/settings')
  editor.submitDraft()
  await waitFor('global /settings opens without waiting for activation create', () =>
    fixture.vt.getViewport().join('\n').includes('Settings'), 10_000)
  // Close the workspace via Esc, then verify /exit reaches ExitIntentCoordinator immediately.
  fixture.vt.sendInput('\x1b')
  await waitFor('composer returns after closing /settings', () => fixture.vt.getViewport().join('\n').includes('❯'), 10_000)

  editor.setDraft('/exit')
  editor.submitDraft()
  await waitFor('/exit commits through ExitIntentCoordinator without waiting for activation create', () =>
    exits.length > 0, 10_000)
  assert.deepEqual(exits, [0])
  // Release the held create so runnerFiber.dispose()'s retirement drain settles cleanly.
  createRelease.open()
})

test('competing explicit /new during a pending normal Remote launch supersedes the automatic activation', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-competing-new-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const firstEntered = testGate()
  const firstRelease = testGate()
  const createdIds: string[] = []
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: () => {
      const controller = host.ctx.get('sessionController') as unknown as {
        create(request: unknown): Promise<{ readonly sessionId: string }>
      }
      const original = controller.create
      let callIndex = 0
      controller.create = async function patched(this: unknown, request: unknown) {
        callIndex += 1
        if (callIndex === 1) {
          firstEntered.open()
          await firstRelease.promise
        }
        const result = await original.call(this, request)
        if (typeof result.sessionId === 'string') createdIds.push(result.sessionId)
        return result
      }
      life.defer(() => { controller.create = original })
    },
  })
  life.defer(() => firstRelease.open())
  await firstEntered.promise
  await waitFor('composer paints while initial activation is held', () => fixture.vt.getViewport().join('\n').includes('❯'), 20_000)

  const editor = mountedEditor(fixture)
  editor.setDraft('/new')
  editor.submitDraft()
  firstRelease.open()

  await waitFor('explicit /new completes and owns the surface', () =>
    createdIds.length >= 2
    && fixture.aggregate.wire.client.sessions.binding(SessionId(createdIds[createdIds.length - 1]!)) !== undefined, 20_000)
  const winnerId = createdIds[createdIds.length - 1]!
  assert.equal(fixture.aggregate.wire.client.sessions.retainInfo(SessionId(winnerId)).getSnapshot().referenceCount, 1,
    'explicit /new owns exactly one active reference')
})

test('explicit CLI launch intents and non-public launches do not eagerly activate a Remote Session', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-explicit-launch-negative-preset'

  // 1. Non-public / reexec launch (`normalPublicLaunch: false`) creates zero Sessions.
  const host1 = await mountRemotePresentationHost(life, presetId)
  const host1Sessions = host1.ctx.sessions as unknown as { list(): readonly { id: unknown }[] }
  let nonPublicCreates = 0
  const nonPublic = await mountRemoteRunner(life, {
    presetId,
    host: host1,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: false },
    launchWorkspace: launchProof(host1.anchorDir),
    beforeRunnerMount: () => {
      patchHostSessionCreate(life, host1, () => { nonPublicCreates += 1 })
    },
  })
  await waitFor('non-public composer paints', () => nonPublic.vt.getViewport().join('\n').includes('❯'), 20_000)
  assert.equal(nonPublicCreates, 0, 'non-public/reexec launch dispatches zero creates')
  assert.equal(host1Sessions.list().length, 0, 'non-public/reexec launch creates zero Sessions')
  await nonPublic.runnerFiber.dispose()

  // 2. Explicit `--session` browse (`sessionLaunch: { kind: 'browse' }`) creates zero Sessions.
  const host2 = await mountRemotePresentationHost(life, presetId)
  const host2Sessions = host2.ctx.sessions as unknown as { list(): readonly { id: unknown }[] }
  let browseCreates = 0
  const browseLaunch = await mountRemoteRunner(life, {
    presetId,
    host: host2,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    sessionLaunch: { kind: 'browse' },
    launchWorkspace: launchProof(host2.anchorDir),
    beforeRunnerMount: () => {
      patchHostSessionCreate(life, host2, () => { browseCreates += 1 })
    },
  })
  await waitFor('browse launch opens Session Browser', () => browseLaunch.vt.getViewport().join('\n').includes('Sessions'), 20_000)
  assert.equal(browseCreates, 0, 'explicit browse launch dispatches zero creates')
  assert.equal(host2Sessions.list().length, 0, 'explicit browse launch creates zero Sessions')
})

test('degraded live catalog during normal Remote activation rejects input with draft preserved and recovers without a second create', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-degraded-catalog-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const hostSessions = host.ctx.sessions as unknown as { list(): readonly { id: unknown }[] }
  const catalogEntered = testGate()
  const catalogRelease = testGate()
  const recoveredGate = testGate()
  let failCatalog = true
  const before = new Set(hostSessions.list().map(session => String(session.id)))
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: (presentation) => {
      const commandSource = presentation.commandSource as {
        readCommands(sessionId: string, signal?: AbortSignal): Promise<unknown>
        isTransportTokenCurrent(sessionId: string, token: unknown): boolean
      }
      const origRead = commandSource.readCommands
      const origCurrent = commandSource.isTransportTokenCurrent
      commandSource.readCommands = async function patchedRead(this: unknown, sessionId: string, signal?: AbortSignal) {
        if (failCatalog) {
          catalogEntered.open()
          await catalogRelease.promise
        }
        const result = await origRead.call(this, sessionId, signal)
        if (!failCatalog) recoveredGate.open()
        return result
      }
      commandSource.isTransportTokenCurrent = function patchedCurrent(this: unknown, sessionId: string, token: unknown) {
        if (failCatalog) return false
        return origCurrent.call(this, sessionId, token)
      }
      life.defer(() => {
        commandSource.readCommands = origRead
        commandSource.isTransportTokenCurrent = origCurrent
      })
    },
  })
  life.defer(() => catalogRelease.open())
  await catalogEntered.promise
  const actualId = hostSessions.list().map(session => String(session.id)).find(id => !before.has(id))
  assert.ok(actualId !== undefined, 'actual owner is published before catalog fails')

  const editor = mountedEditor(fixture)
  editor.setDraft('held during degraded catalog')
  editor.submitDraft()
  catalogRelease.open()

  await waitFor('degraded catalog rejects held prompt and surfaces not-ready notice', () =>
    /not\s+ready|is\s+active/i.test(fixture.vt.getViewport().join(' ')), 15_000)
  assert.ok(fixture.vt.getViewport().join('\n').includes('held during degraded catalog'),
    'rejected draft is preserved in the composer')
  assert.equal(hostEventTexts(host, actualId, 'user/message').length, 0, 'degraded catalog dispatches zero prompts')
  assert.equal(hostSessions.list().length, 1, 'degraded catalog triggers zero second creates')

  // Recover catalog via `/reload` and submit a fresh prompt: succeeds on the same actual owner, no replay.
  failCatalog = false
  editor.setDraft('/reload')
  editor.submitDraft()
  await waitFor('catalog refresh recovers the degraded owner', () =>
    recoveredGate.entered() && fixture.vt.getViewport().join('\n').includes('commands'), 10_000)

  editor.setDraft('fresh prompt after catalog recovery')
  editor.submitDraft()
  await waitFor('fresh prompt lands on the same actual owner', () =>
    hostEventTexts(host, actualId, 'user/message').some(entry => entry.includes('fresh prompt after catalog recovery')), 20_000)
  const userMessages = hostEventTexts(host, actualId, 'user/message')
  assert.equal(userMessages.some(entry => entry.includes('held during degraded catalog')), false,
    'old rejected draft is never auto-replayed')
  assert.equal(hostSessions.list().length, 1, 'recovery creates no second Session')
})

test('RBS-2 F3: no-owner prompt bound to an earlier connection supersedes on reconnect and never writes to the next Session', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-f3-queued-no-owner-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const hostSessions = host.ctx.sessions as unknown as { list(): readonly { id: unknown }[] }
  const resolveEntered = testGate()
  const resolveRelease = testGate()
  let heldOnce = false
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: (_presentation, aggregate) => {
      const lifecycle = aggregate.selected.backend.sessionLifecycle
      const origResolve = lifecycle.resolveWorkspace
      lifecycle.resolveWorkspace = async function patchedResolve(this: unknown, ...args: Parameters<typeof origResolve>) {
        if (!heldOnce) {
          heldOnce = true
          resolveEntered.open()
          await resolveRelease.promise
        }
        return origResolve.apply(this, args)
      }
      life.defer(() => { lifecycle.resolveWorkspace = origResolve })
    },
  })
  life.defer(() => resolveRelease.open())
  await resolveEntered.promise
  await waitFor('composer paints while activation resolve is held', () => fixture.vt.getViewport().join('\n').includes('❯'), 15_000)

  // Submit one accepted prompt while no owner exists yet.
  const editor = mountedEditor(fixture)
  editor.setDraft('stale no-owner prompt')
  editor.submitDraft()

  // Roll over the official Connection generation before the held resolve finishes.
  const connection = fixture.aggregate.wire.client.connection as unknown as { reconnect(): void }
  connection.reconnect()
  resolveRelease.open()

  await waitFor('superseded no-owner prompt restores draft and reports change', () =>
    /session\s+changed|try\s+again/i.test(fixture.vt.getViewport().join(' ')), 15_000)
  assert.ok(fixture.vt.getViewport().join('\n').includes('stale no-owner prompt'),
    'superseded no-owner draft is restored in the composer')
  assert.equal(hostSessions.list().length, 0, 'superseded pre-dispatch activation creates zero Sessions')

  // A fresh explicit prompt on the new connection creates a live owner and succeeds.
  editor.setDraft('fresh prompt on new connection')
  editor.submitDraft()
  let activeId: string | undefined
  await waitFor('fresh prompt after reconnect lands on a live Session', () => {
    for (const session of hostSessions.list()) {
      const id = String(session.id)
      if (hostEventTexts(host, id, 'user/message').some(m => m.includes('fresh prompt on new connection'))) {
        activeId = id
        return true
      }
    }
    return false
  }, 20_000)
  assert.ok(activeId !== undefined)
  assert.equal(hostEventTexts(host, activeId, 'user/message').some(m => m.includes('stale no-owner prompt')), false)
})

test('RBS-2 R3-F2: retained ingress recovers across a mid-activation Connection rollover via window refold ack without a second create', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-r3-f2-refold-recovery-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const hostSessions = host.ctx.sessions as unknown as { list(): readonly { id: unknown }[] }
  const catalogEntered = testGate()
  const catalogRelease = testGate()
  let heldOnce = false
  const before = new Set(hostSessions.list().map(session => String(session.id)))
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: (presentation) => {
      const commandSource = presentation.commandSource as {
        readCommands(sessionId: string, signal?: AbortSignal): Promise<unknown>
      }
      const origRead = commandSource.readCommands
      commandSource.readCommands = async function patchedRead(this: unknown, sessionId: string, signal?: AbortSignal) {
        if (!heldOnce) {
          heldOnce = true
          catalogEntered.open()
          await catalogRelease.promise
        }
        return origRead.call(this, sessionId, signal)
      }
      life.defer(() => { commandSource.readCommands = origRead })
    },
  })
  life.defer(() => catalogRelease.open())
  await catalogEntered.promise

  // Commit C + hydrate/ingress on Connection A have already completed; catalog A is held.
  const actualId = hostSessions.list().map(session => String(session.id)).find(id => !before.has(id))
  assert.ok(actualId !== undefined, 'actual owner is already published on Connection A')
  assert.equal(fixture.aggregate.wire.client.sessions.retainInfo(SessionId(actualId)).getSnapshot().referenceCount, 1)

  const editor = mountedEditor(fixture)
  editor.setDraft('held during rollover')
  editor.submitDraft()

  // Roll over the official Connection from A to B while catalog A is still held.
  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const genBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  catalogRelease.open()

  // Old joined input is rejected with draft preserved, zero dispatch, zero second create.
  await waitFor('mid-activation rollover rejects held prompt with draft preserved', () =>
    /not\s+ready|is\s+active/i.test(fixture.vt.getViewport().join(' ')), 15_000)
  assert.ok(fixture.vt.getViewport().join('\n').includes('held during rollover'),
    'rejected draft is preserved in the composer')
  assert.equal(hostEventTexts(host, actualId, 'user/message').length, 0,
    'rejected prompt dispatches zero messages')
  assert.equal(hostSessions.list().length, 1, 'rollover triggers zero second creates')
  assert.equal(fixture.aggregate.wire.client.sessions.retainInfo(SessionId(actualId)).getSnapshot().referenceCount, 1)

  // Wait for official Connection B to attach, republish/refold-ack the retained ingress, and apply catalog B.
  await waitFor('official Connection rolled over to generation B', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== genBefore
  }, 20_000)

  // Append a durable Host turn on Connection B and wait for the real
  // retained-ingress refold ack to paint generation B's authoritative baseline.
  const appendOf = (id: string) =>
    (host.ctx.sessions as unknown as { get(sid: unknown): { append(type: string, data: unknown): void } | undefined })
      .get(SessionId(id))!
  seedTurns(appendOf(actualId), 1, 1, 'refold-recovered')
  await waitFor('retained ingress refold painted generation B baseline', () =>
    fixture.vt.getViewport().join('\n').includes('refold-recovered answer 1'), 20_000)
  await waitFor('refold acknowledgement re-admits the exact current model display', () => {
    const app = fixture.runnerApp() as unknown as {
      statusStore: { snapshot(): { composition?: { model?: { provider?: string; id?: string } } } }
    }
    const model = app.statusStore.snapshot().composition?.model
    return model?.provider === 'smoke' && model.id === 'smoke'
  }, 20_000)

  // Now submit ONE fresh prompt: succeeds on the SAME actual owner via real
  // refold ack + B catalog (no /new, no /reload, no replay of the old prompt).
  editor.setDraft('fresh after refold recovery')
  editor.submitDraft()
  await waitFor('fresh prompt after retained-ingress refold recovery lands on the same actual owner', () =>
    hostEventTexts(host, actualId, 'user/message').some(m => m.includes('fresh after refold recovery')), 20_000)
  const userMessages = hostEventTexts(host, actualId, 'user/message')
  assert.equal(userMessages.filter(m => m.includes('fresh after refold recovery')).length, 1)
  assert.equal(userMessages.some(m => m.includes('held during rollover')), false,
    'old rejected prompt is never auto-replayed')
  assert.equal(hostSessions.list().length, 1, 'retained-ingress recovery creates zero second Sessions')
  assert.equal(fixture.aggregate.wire.client.sessions.retainInfo(SessionId(actualId)).getSnapshot().referenceCount, 1)
})

test('RBS-2 F4: normal AUTO launch whose create fails after workspace resolution recovers standing skill catalog without a second resolve', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-f4-standing-recovery-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const hostSessions = host.ctx.sessions as unknown as { list(): readonly { id: unknown }[] }
  let resolveCalls = 0
  let standingCalls = 0
  const standingCalled = testGate()
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
    beforeRunnerMount: (_presentation, aggregate) => {
      const lifecycle = aggregate.selected.backend.sessionLifecycle
      const origResolve = lifecycle.resolveWorkspace
      const origCreate = lifecycle.create
      lifecycle.resolveWorkspace = async function patchedResolve(this: unknown, ...args: Parameters<typeof origResolve>) {
        resolveCalls += 1
        return origResolve.apply(this, args)
      }
      lifecycle.create = async function patchedCreate() {
        return {
          ownership: 'current',
          outcome: { kind: 'rejected', error: { code: 'session/refused', message: 'controlled create refusal after resolve' } },
        }
      }
      const skills = aggregate.selected.backend.catalog.skills
      const origStanding = skills.standing
      skills.standing = async function patchedStanding(this: unknown, ...args: Parameters<typeof origStanding>) {
        if (args[1]?.kind === 'host-workspace') {
          standingCalls += 1
          standingCalled.open()
        }
        return origStanding.apply(this, args)
      }
      life.defer(() => {
        lifecycle.resolveWorkspace = origResolve
        lifecycle.create = origCreate
        skills.standing = origStanding
      })
    },
  })
  await standingCalled.promise
  await waitFor('create refusal notice appears while standing catalog recovers', () =>
    /controlled\s+create\s+refusal/i.test(fixture.vt.getViewport().join(' ')), 15_000)
  assert.equal(hostSessions.list().length, 0, 'refused create leaves zero live Sessions')
  assert.equal(resolveCalls, 1, 'standing recovery reuses the verified Workspace without a second resolve RPC')
  assert.equal(standingCalls >= 1, true, 'standing skill catalog runs with the confirmed host-workspace id')
})

test('ordinary Remote fork cuts completed prefix with standalone title before queued future input and continues under the Host default model', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const hostPreset = 'fork-boundary-host-preset'
  const sourcePreset = 'fork-boundary-source-preset'
  const sourceId = 'fork-boundary-source'
  const historyTitle = 'Fork boundary title'
  const futureInput = 'fork boundary queued future input'
  const childPrompt = 'fork child independent continuation'
  const host = await mountRemotePresentationHost(life, hostPreset)
  const agent = await host.harness.create(
    SessionId(sourceId),
    { provider: 'smoke', model: 'smoke-alt' } as never,
    { cwd: host.anchorDir },
  )
  const sourceSession = agent.session as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    snapshotEvents(): readonly { readonly type: string; readonly seq: number; readonly data?: unknown }[]
  }
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ readonly path: string; attachSession(id: unknown): Promise<void> }>
  }
  const workspace = await registry.create(host.anchorDir)
  await workspace.attachSession(SessionId(sourceId))
  sourceSession.append('agent-preset/selected', { agentPreset: sourcePreset })
  seedTurns(sourceSession as never, 1, 1, 'boundary')
  sourceSession.append('session/title', {
    title: historyTitle,
    messageSeqs: [],
    source: { kind: 'user' },
  })
  sourceSession.append('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [{
      id: 'fork-boundary-future-message',
      role: 'user',
      content: [{ type: 'text', text: futureInput }],
      source: { kind: 'user', rpcId: 'fork-boundary-future-rpc' },
    }],
  })
  const sourceBeforeFork = sourceSession.snapshotEvents()
  let forkCalls = 0
  observeSharedFetch(life, async (pathname, response) => {
    if (pathname.endsWith('/session/fork')) forkCalls += 1
    return response
  })
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    host,
    resumeSessionId: sourceId,
    productionSerializer: true,
    extraPresetIds: [sourcePreset],
  })
  const editor = mountedEditor(fixture)
  await waitFor('the source Session displays its recorded preset', () =>
    fixture.aggregate.presentation.sessionFacts.sessionStatus(sourceId)?.preset === sourcePreset, 20_000)
  editor.setDraft('/fork')
  editor.submitDraft()
  let childId: string | undefined
  await waitFor('the ordinary fork publishes one adopted child with the source preset', () => {
    const children = host.ctx.sessions.list().filter(session => String(session.id) !== sourceId)
    if (children.length !== 1) return false
    childId = String(children[0]!.id)
    return fixture.aggregate.wire.client.sessions.binding(SessionId(childId)) !== undefined
      && fixture.vt.getViewport().join('\n').includes('boundary answer 1')
  }, 20_000)
  assert.ok(childId !== undefined, 'the ordinary fork publishes a real child Session id')
  assert.equal(forkCalls, 1, 'the official fork dispatch happens exactly once')
  assert.equal(host.ctx.sessions.list().length, 2, 'the fork adds exactly one child Session')
  assert.deepEqual(sourceSession.snapshotEvents(), sourceBeforeFork, 'the fork leaves the source log unchanged')
  const child = host.ctx.sessions.get(SessionId(childId)) as unknown as {
    readonly header: { readonly isSeeded?: boolean; readonly parentSession?: unknown; readonly cwd?: string }
    snapshotEvents(): readonly { readonly type: string; readonly seq: number; readonly data?: unknown }[]
  }
  assert.equal(child.header.isSeeded, true, 'the ordinary fork child is seeded')
  assert.equal(child.header.parentSession, undefined, 'the ordinary fork child has no parent lineage')
  assert.equal(child.header.cwd, workspace.path, 'the fork child keeps the source Workspace directory')
  const childEvents = child.snapshotEvents()
  const seedIndex = childEvents.findIndex(event =>
    event.type === 'session/end-seed'
    && (event.data as { readonly inherited?: unknown } | undefined)?.inherited === true)
  assert.ok(seedIndex >= 0, 'the child carries the official inherited end-seed marker')
  const inherited = childEvents.slice(0, seedIndex)
  const titleEvent = inherited.find(event =>
    event.type === 'session/title'
    && (event.data as { readonly title?: unknown } | undefined)?.title === historyTitle)
  assert.ok(titleEvent !== undefined, 'the inherited prefix includes the standalone durable title')
  const lastTurnEnd = inherited.findLast(event => event.type === 'turn/end')
  assert.ok(lastTurnEnd !== undefined && titleEvent.seq > lastTurnEnd.seq,
    'the standalone title follows the completed turn in the inherited prefix')
  assert.equal(JSON.stringify(childEvents).includes(futureInput), false,
    'the inherited prefix excludes queued future input')
  assert.equal(JSON.stringify(childEvents).includes('agent/inbox/spliced'), false,
    'no queued inbox splice enters the child')
  assert.equal(fixture.aggregate.presentation.sessionFacts.sessionStatus(childId)?.preset, sourcePreset,
    'the child preserves the observed source preset')

  editor.setDraft(childPrompt)
  editor.submitDraft()
  await waitFor('the child completes its independent continuation', () => {
    const events = child.snapshotEvents()
    return events.some(event => event.type === 'user/message' && JSON.stringify(event.data).includes(childPrompt))
      && events.some(event => event.type === 'request/header')
      && events.filter(event => event.type === 'assistant/message').length >= 2
  }, 20_000)
  const childAfter = child.snapshotEvents()
  assert.equal(childAfter.filter(event =>
    event.type === 'user/message' && JSON.stringify(event.data).includes(childPrompt)).length, 1,
  'the child continuation is accepted exactly once')
  assert.equal(childAfter.filter(event => event.type === 'request/header').length, 1,
    'the child continuation issues one model request')
  const requestHeader = childAfter.find(event => event.type === 'request/header')
  const requestConfig = (requestHeader?.data as {
    readonly header?: { readonly config?: { readonly provider?: string; readonly model?: string } }
  } | undefined)?.header?.config
  assert.deepEqual(
    { provider: requestConfig?.provider, model: requestConfig?.model },
    { provider: 'smoke', model: 'smoke' },
    'the first child model request uses the current Host default, not the source agent options',
  )
  const continuationEvent = childAfter.find(event =>
    event.type === 'user/message' && JSON.stringify(event.data).includes(childPrompt))
  assert.ok(continuationEvent !== undefined && continuationEvent.seq > childEvents[seedIndex]!.seq,
    'the child continuation follows the inherited seed marker')
  assert.equal(hostEventTexts(host, sourceId, 'user/message')
    .some(text => text.includes(childPrompt)), false,
  'the child continuation never reaches the source Session')
  assert.deepEqual(sourceSession.snapshotEvents(), sourceBeforeFork,
    'the child continuation leaves the source log unchanged')
})

test('an attachment-bearing first-submit Workspace refusal keeps the exact placeholder and explicit Verify creates the blank before the deliberate Enter delivers the attachment once', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'f25-attachment-first-submit-preset'
  const refusedPath = `/dsh-pi-tui-f25-attachment-refused-${process.pid}-${Date.now()}`
  const host = await mountRemotePresentationHost(life, presetId)
  const validDir = join(host.workRoot, 'attachment-recovered-workspace')
  mkdirSync(validDir)
  const canonicalValidDir = realpathSync(validDir)
  const prematureCalls: string[] = []
  let observePremature = true
  // Observe completed unary responses on the shared fetch path: observeSharedFetch
  // runs this observer after `shared.fetch` has returned the Host response, so a
  // recorded path witnesses a completed create/prompt/upload response, not an
  // independent transport-side pre-dispatch attempt.
  observeSharedFetch(life, async (pathname, response) => {
    if (observePremature && (
      pathname.endsWith('/piTuiSessionAllocation/allocate')
      || pathname.endsWith('/session/prompt')
      || pathname.endsWith('/session/uploadFileBinary')
      || pathname.endsWith('/session/create')
    )) prematureCalls.push(pathname)
    return response
  })
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    launchWorkspace: refusedLaunchProof(refusedPath),
  })
  const editor = mountedEditor(fixture)
  const app = fixture.runnerApp() as unknown as {
    getDraft(): string
    setDraft(text: string): void
    submitDraft(): void
    draftImageStoreForTest?: import('../../src/client/media/image/draft-store.ts').DraftImageStore
  }
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  await waitFor('the launch Workspace refusal is visible before the first submit', () =>
    viewport().includes('Host directory unavailable') && viewport().includes(refusedPath), 20_000)
  assert.ok(app.draftImageStoreForTest !== undefined, 'the mounted app exposes its live image draft store')
  const store = app.draftImageStoreForTest
  const pngBytes = await stagedPngBytes()
  const staged = store.add({
    bytes: pngBytes,
    mediaType: 'image/png',
    width: 1,
    height: 1,
    name: 'f25-proof.png',
  })
  const promptText = `attachment first submit ${staged.placeholder}`
  app.setDraft(promptText)
  app.submitDraft()
  await waitFor('the refused first submit opens the existing inline Workspace chooser with the refused Host path', () =>
    viewport().includes('Host directory:') && viewport().includes(refusedPath), 20_000)
  assert.equal(app.getDraft(), promptText, 'the exact attachment-bearing draft and placeholder survive the refusal')
  const stagedAfterRefusal = store.values().find(entry => entry.placeholder === staged.placeholder)
  assert.ok(stagedAfterRefusal !== undefined, 'the original staged image reference stays readable in the draft store')
  assert.deepEqual(Buffer.from(stagedAfterRefusal.bytes).toString('hex'), Buffer.from(pngBytes).toString('hex'),
    'the staged bytes remain the original attachment bytes')
  assert.equal(stagedAfterRefusal.name, 'f25-proof.png')
  assert.deepEqual(prematureCalls, [], 'the refused first submit completed zero create/prompt/upload responses')
  assert.equal(host.ctx.sessions.list().length, 0, 'the refusal publishes zero Sessions')
  observePremature = false
  fixture.vt.sendInput('\x15')
  await fixture.vt.waitForRender()
  fixture.vt.sendInput(validDir)
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\r')
  await waitFor('Verify creates the authoritative blank owner after the real Host resolution', () => {
    const sessions = host.ctx.sessions.list()
    return sessions.length === 1
      && fixture.aggregate.wire.client.sessions.binding(SessionId(String(sessions[0]!.id))) !== undefined
  }, 20_000)
  const blankId = String(host.ctx.sessions.list()[0]!.id)
  const blankSession = host.ctx.sessions.get(SessionId(blankId)) as unknown as {
    readonly header: { readonly cwd?: string }
    snapshotEvents(): readonly { readonly type: string; readonly data?: unknown }[]
  }
  assert.equal(blankSession.header.cwd, canonicalValidDir, 'the verified Workspace is the authoritative blank directory')
  assert.equal(blankSession.snapshotEvents().some(event => event.type === 'user/message' || event.type === 'turn/start'), false,
    'Verify creates a blank Session with no prompt or Turn replay')
  const verifiedWorkspace = host.ctx.workspaceRegistry.list().find(workspace => workspace.path === canonicalValidDir)
  assert.ok(verifiedWorkspace !== undefined, 'the verified Host Workspace is registered')
  assert.deepEqual([...verifiedWorkspace.sessionIds].map(String), [blankId],
    'the authoritative blank belongs to the verified Workspace')
  assert.equal(app.getDraft(), promptText, 'the attachment-bearing draft is still exact after Verify')
  const stagedAfterVerify = store.values().find(entry => entry.placeholder === staged.placeholder)
  assert.ok(stagedAfterVerify !== undefined, 'the original staged attachment remains readable before deliberate Enter')
  assert.deepEqual(Buffer.from(stagedAfterVerify.bytes).toString('hex'), Buffer.from(pngBytes).toString('hex'),
    'the staged bytes remain unchanged after Verify')
  await waitFor('the restored composer paints the retained attachment placeholder', () =>
    viewport().includes(staged.placeholder), 20_000)
  app.submitDraft()
  await waitFor('the deliberate Enter delivers the retained attachment once', () => {
    const events = blankSession.snapshotEvents()
    return events.some(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes('attachment first submit')
      && JSON.stringify(event.data).includes('image'))
  }, 20_000)
  const userEvents = blankSession.snapshotEvents().filter(event => event.type === 'user/message') as Array<{ readonly data?: unknown }>
  const authored = userEvents.filter(event =>
    (event.data as { readonly source?: { readonly kind?: string } } | undefined)?.source?.kind === 'user')
  assert.equal(authored.length, 1, 'the deliberate Enter delivers one user-authored prompt message')
  const block = (authored[0]!.data as {
    readonly content?: Array<{
      readonly type: string
      readonly attachment?: { readonly attachmentId?: string; readonly mediaType?: string; readonly width?: number; readonly height?: number; readonly bytes?: number }
    }>
  }).content?.find(part => part.type === 'image')
  assert.ok(block?.attachment?.attachmentId !== undefined, 'the durable user row carries a Host attachment id')
  assert.equal(block.attachment.mediaType, 'image/png')
  assert.equal(block.attachment.width, 1)
  assert.equal(block.attachment.height, 1)
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(blankId)) as unknown as {
    readonly session: {
      readAttachment(attachment: unknown): Promise<{ readonly ok: boolean; readonly value?: { readonly data: Uint8Array } }>
    }
  }
  assert.ok(binding !== undefined, 'the delivered blank keeps its official Client binding')
  const read = await binding.session.readAttachment(block!.attachment)
  assert.ok(read.ok, 'the official authorized attachment read succeeds')
  if (read.ok) {
    assert.deepEqual(
      Buffer.from(read.value!.data).toString('hex'),
      Buffer.from(pngBytes).toString('hex'),
      'the delivered durable attachment bytes equal the original staged bytes',
    )
  }
  assert.equal(host.ctx.sessions.list().length, 1, 'the recovered blank is the only Session')
  await waitFor('the accepted attachment draft is consumed once', () => editor.getDraft() === '', 10_000)
})

test('a stale first-submit Workspace refusal after an ordinary Browser Add keeps the draft and the newer intent without a second chooser or wrong-target write', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'f25-stale-next-intent-preset'
  const refusedPath = `/dsh-pi-tui-f25-stale-refused-${process.pid}-${Date.now()}`
  const host = await mountRemotePresentationHost(life, presetId)
  const validDir = join(host.workRoot, 'stale-newer-workspace')
  mkdirSync(validDir)
  const canonicalValidDir = realpathSync(validDir)
  const resolveEntered = testGate()
  const resolveRelease = testGate()
  life.defer(resolveRelease.open)
  let holdNextResolve = false
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    launchWorkspace: refusedLaunchProof(refusedPath),
    beforeRunnerMount: (_presentation, aggregate) => {
      const lifecycle = aggregate.selected.backend.sessionLifecycle
      const origResolve = lifecycle.resolveWorkspace
      lifecycle.resolveWorkspace = async function patchedResolve(
        this: unknown,
        ...args: Parameters<typeof origResolve>
      ) {
        if (holdNextResolve) {
          holdNextResolve = false
          resolveEntered.open()
          await resolveRelease.promise
        }
        return origResolve.apply(this, args)
      }
      life.defer(() => { lifecycle.resolveWorkspace = origResolve })
    },
  })
  const originalOpenWorkspace = TuiApp.prototype.openSessionWorkspace
  let workspaceOpens = 0
  TuiApp.prototype.openSessionWorkspace = function patchedOpenWorkspace(
    this: TuiApp,
    ...args: Parameters<typeof originalOpenWorkspace>
  ) {
    workspaceOpens += 1
    return originalOpenWorkspace.apply(this, args)
  }
  life.defer(() => { TuiApp.prototype.openSessionWorkspace = originalOpenWorkspace })
  const app = fixture.runnerApp() as unknown as {
    getDraft(): string
    setDraft(text: string): void
    submitDraft(): void
    notifyTextForTest(): string
    events: { onSubmit(text: string, request?: 'enter'): void }
  }
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  await waitFor('the launch Workspace refusal is visible before the stale first submit', () =>
    viewport().includes('Host directory unavailable') && viewport().includes(refusedPath), 20_000)
  const promptText = 'stale first submit keeps its draft and the newer workspace intent'
  app.setDraft(promptText)
  holdNextResolve = true
  app.submitDraft()
  await waitForGate(resolveEntered, 'the first-submit resolve enters the real lifecycle gate')
  assert.equal(app.getDraft(), promptText, 'the held first submit keeps its exact draft')
  app.events.onSubmit('/sessions', 'enter')
  await waitFor('the ordinary read-only Browser opens during the held first submit', () =>
    viewport().includes('Sessions ·'), 20_000)
  fixture.vt.sendInput('\x1b[H')
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\r')
  await fixture.vt.waitForRender()
  await waitFor('the ordinary Browser Add opens the inline Host directory editor', () =>
    viewport().includes('Host directory:'), 20_000)
  fixture.vt.sendInput('\x15')
  await fixture.vt.waitForRender()
  fixture.vt.sendInput(validDir)
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\r')
  await waitFor('the ordinary Browser Add verifies the newer Host Workspace without creating a Session', () =>
    viewport().includes('Directory added:')
    && host.ctx.workspaceRegistry.list().some(workspace => workspace.path === canonicalValidDir), 20_000)
  assert.equal(workspaceOpens, 1, 'the ordinary Browser owns the one Workspace lease')
  assert.equal(host.ctx.sessions.list().length, 0, 'Browser Add creates no Session')
  assert.equal(app.getDraft(), promptText, 'Browser Add leaves the first-submit draft untouched')
  resolveRelease.open()
  await waitFor('the released old refusal settles as stale beside the newer intent', () =>
    app.notifyTextForTest().includes('the session changed while waiting for submission'), 20_000)
  assert.equal(workspaceOpens, 1, 'the stale refusal opens no second recovery Browser')
  assert.equal(app.getDraft(), promptText, 'the exact original draft survives the stale refusal')
  assert.equal(host.ctx.sessions.list().length, 0, 'the stale refusal dispatches zero Session create')
  assert.equal(host.ctx.workspaceRegistry.list().some(workspace => workspace.path === refusedPath), false,
    'the refused launch path was never registered')
  const newerWorkspace = host.ctx.workspaceRegistry.list().find(workspace => workspace.path === canonicalValidDir)
  assert.ok(newerWorkspace !== undefined, 'the newer Workspace survives the stale refusal')
  assert.deepEqual([...newerWorkspace.sessionIds].map(String), [], 'the stale refusal attaches no Session to the newer Workspace')
  assert.ok(viewport().includes('Sessions ·'), 'the existing Browser stays open; no stale chooser replaced it')
  fixture.vt.sendInput('\x1b')
  await fixture.vt.waitForRender()
  await waitFor('the Browser closes back to the retained composer draft', () =>
    !viewport().includes('Sessions ·') && viewport().includes('❯'), 20_000)
  assert.equal(app.getDraft(), promptText, 'the exact original draft remains editable after the Browser closes')
  app.submitDraft()
  let newSessionId: string | undefined
  await waitFor('the deliberate retry creates the Session in the newer confirmed Workspace', () => {
    const sessions = host.ctx.sessions.list()
    if (sessions.length !== 1) return false
    newSessionId = String(sessions[0]!.id)
    return host.ctx.sessions.get(SessionId(newSessionId))?.snapshotEvents()
      .some(event => event.type === 'user/message' && JSON.stringify(event.data).includes(promptText)) === true
  }, 20_000)
  assert.ok(newSessionId !== undefined)
  const newSession = host.ctx.sessions.get(SessionId(newSessionId))!
  assert.equal(newSession.header.cwd, canonicalValidDir,
    'the deliberate retry uses the newer verified Workspace, never the refused target')
  const finalWorkspace = host.ctx.workspaceRegistry.list().find(workspace => workspace.path === canonicalValidDir)
  assert.ok(finalWorkspace !== undefined)
  assert.deepEqual([...finalWorkspace.sessionIds].map(String), [newSessionId],
    'the new Session belongs to the newer Workspace')
  assert.equal(host.ctx.workspaceRegistry.list().some(workspace => workspace.path === refusedPath), false,
    'no wrong-target Workspace was ever created')
  assert.equal(hostEventTexts(host, newSessionId, 'user/message')
    .filter(text => text.includes(promptText)).length, 1,
  'the deliberate retry delivers the original prompt exactly once')
  assert.equal(workspaceOpens, 1, 'no stale second chooser ever opens')
})
