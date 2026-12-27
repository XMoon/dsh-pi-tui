/**
 * Native Client Host Schedule over the real official rc.5 wire.
 *
 * REAL: the shared remote-application Host fixture (real Session store,
 * persistence, workspace registry, official SessionController, storage domain
 * and the official ScheduleService), the shared official Client/Gateway
 * composition over its in-process carrier, and the production schedule DTO
 * mappers/operations. ABSENT: OS processes, a physical terminal, cron timers.
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  createRootSchedule,
  editRootSchedule,
  readRootSchedule,
  readRootScheduleCatalog,
  readRootScheduleDeliveryLimits,
  readRootScheduleHistory,
  readRootScheduleList,
  runRootSchedule,
  type NativeScheduleCatalogEntry,
  type NativeScheduleDeps,
  type NativeScheduleReadAdmission,
  type NativeScheduleReadOutcome,
  type NativeScheduleRemoteNamespace,
} from '../../src/app/remote-process/native-client-schedule.ts'
import type { NativeNotDispatchedFailure, NativeReadFailure } from '../../src/app/remote-process/native-client.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'
import { remoteFailureCode, remoteFailureMessage } from '../../src/runtime/remote/write-failure.ts'
import {
  createRemoteClientRuntime,
  type RemoteClientRuntime,
} from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

type Host = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>

interface ScheduleWire {
  readonly host: Host
  readonly client: RemoteClientRuntime
  readonly lifetime: AbortController
  readonly deps: NativeScheduleDeps
}

function scheduleReadFailure(error: unknown): NativeReadFailure {
  const code = remoteFailureCode(error)
  const failure = {
    code: code ?? 'NATIVE_READ_UNAVAILABLE',
    message: remoteFailureMessage(error),
  }
  return isRemoteBusinessRefusalCode(code)
    ? { kind: 'rejected', ...failure }
    : { kind: 'unavailable', ...failure }
}

async function createColdSession(host: Host, sessionId: string): Promise<void> {
  const handle = await host.ctx.agents.create({
    sessionId: SessionId(sessionId),
    meta: { cwd: host.anchorDir },
  })
  const flushed = await host.ctx.sessions.flush(handle.agent.session)
  assert.equal(flushed, true, 'the cold Session log flushed before its Agent was released')
  await handle.dispose()
  assert.equal(host.ctx.agents.list().length, 0, 'the persisted Session starts without a live Agent')
  assert.equal(host.ctx.sessions.get(SessionId(sessionId)), undefined, 'the persisted Session is cold')
}

/** Bind the real Connection generation and the shared root-read semantics to the real remote. */
function makeScheduleDeps(client: RemoteClientRuntime, lifetime: AbortController): NativeScheduleDeps {
  const generation = client.connection.generation
  return {
    admitRootRead: (signal?: AbortSignal): NativeScheduleReadAdmission | NativeReadFailure | NativeNotDispatchedFailure => {
      if (signal?.aborted === true) {
        return { kind: 'not-dispatched', code: 'NATIVE_READ_NOT_DISPATCHED', message: 'The read was cancelled before dispatch.' }
      }
      const current = generation.getSnapshot()
      if (current === undefined) {
        return { kind: 'unavailable', code: 'NATIVE_DISCONNECTED', message: 'No authenticated Host generation is current.' }
      }
      const invalidation = new AbortController()
      const unsubscribe = generation.subscribe(() => {
        if (!Object.is(current, generation.getSnapshot())) {
          invalidation.abort(new Error('native-client: read generation changed'))
        }
      })
      const combined = signal === undefined
        ? AbortSignal.any([lifetime.signal, invalidation.signal])
        : AbortSignal.any([lifetime.signal, signal, invalidation.signal])
      return {
        generation: current,
        signal: combined,
        callerAborted: () => signal?.aborted === true,
        release: unsubscribe,
      }
    },
    awaitRootRead: async <T>(
      _admission: NativeScheduleReadAdmission,
      call: () => Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }>,
    ): Promise<NativeScheduleReadOutcome<T>> => {
      try {
        return await call() as NativeScheduleReadOutcome<T>
      } catch (error) {
        return scheduleReadFailure(error) as NativeReadFailure
      }
    },
    rootReadCandidate: (outcome, map) => {
      if ('kind' in outcome) return outcome
      if (!outcome.ok) return scheduleReadFailure(outcome.error) as never
      try {
        return { kind: 'ok', value: map(outcome.value) }
      } catch {
        return {
          kind: 'unavailable',
          code: 'NATIVE_INVALID_RESPONSE',
          message: 'The official service returned an unusable response.',
        }
      }
    },
    finalizeRootRead: (admission, candidate) => {
      if (!Object.is(admission.generation, generation.getSnapshot())) {
        return {
          kind: 'stale',
          code: 'NATIVE_GENERATION_STALE',
          message: 'The result belongs to a replaced Connection generation.',
        }
      }
      if (admission.callerAborted()) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
          message: 'The read was cancelled by the caller.',
        }
      }
      return candidate
    },
    get closed() { return false },
    lifetime,
    generation,
    schedule: client.remote.schedule as unknown as NativeScheduleRemoteNamespace | undefined,
  }
}

async function mountScheduleWire(life: TestLifecycle, label: string): Promise<ScheduleWire> {
  const host = await createRemoteApplicationHostFixture(life, label)
  await host.ctx.plugin(ScheduleService, {})
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const lifetime = new AbortController()
  life.defer(() => lifetime.abort())
  return { host, client, lifetime, deps: makeScheduleDeps(client, lifetime) }
}

function revisionOf(entry: NativeScheduleCatalogEntry): string {
  assert.equal(typeof entry.updatedAt, 'string')
  return entry.updatedAt as string
}

async function persistedScheduledMessages(
  persistence: SessionPersistence,
  sessionId: string,
  messageId: string,
): Promise<ReadonlyArray<{ readonly id: string; readonly text: string }>> {
  const handle = await persistence.open(sessionId as Parameters<SessionPersistence['open']>[0], 'read')
  try {
    const { events } = await handle.read()
    const out: Array<{ readonly id: string; readonly text: string }> = []
    for (const raw of events) {
      const event = raw as {
        readonly type?: unknown
        readonly data?: {
          readonly inserted?: ReadonlyArray<{
            readonly id?: unknown
            readonly source?: { readonly kind?: unknown }
            readonly content?: ReadonlyArray<{ readonly text?: unknown }>
          } | undefined>
        }
      }
      if (event.type !== 'agent/inbox/spliced') continue
      for (const message of event.data?.inserted ?? []) {
        if (message === undefined) continue
        if (message.source?.kind !== 'schedule' || String(message.id) !== messageId) continue
        out.push({
          id: String(message.id),
          text: (message.content ?? [])
            .map(part => typeof part.text === 'string' ? part.text : '')
            .join(''),
        })
      }
    }
    return out
  } finally {
    await handle.close()
  }
}

async function archiveSession(host: Host, sessionId: string): Promise<void> {
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    archiveSession(id: unknown): Promise<void>
    archivedSessionIds: readonly unknown[]
  }
  await registry.archiveSession(SessionId(sessionId))
  assert.ok(registry.archivedSessionIds.includes(SessionId(sessionId)), 'the real registry lists the Session archived')
}

test('the real Host Schedule wire serves passive reads, edits, delivery and bounded history', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountScheduleWire(life, 'native-client-schedule-wire-lifecycle')
  const { host, deps } = wire

  const limits = await readRootScheduleDeliveryLimits(deps)
  assert.equal(limits.kind, 'ok')
  if (limits.kind !== 'ok') throw new Error('unreachable')
  assert.ok(limits.value.newSessionIntervalSeconds > 0, 'the Host reported a positive delivery interval')

  const targetSessionId = SessionId('native-schedule-wire-target')
  await createColdSession(host, targetSessionId)

  const created = await createRootSchedule(deps, {
    title: 'Native schedule wire',
    prompt: 'native schedule wire prompt',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'session', sessionId: targetSessionId },
  })
  assert.equal(created.kind, 'committed', JSON.stringify(created))
  if (created.kind !== 'committed') throw new Error('unreachable')
  const scheduleId = created.value.id
  assert.equal(created.value.kind, 'after')
  assert.equal(created.value.status, 'active')
  assert.equal(created.value.target.kind, 'session')
  assert.equal(created.value.target.kind === 'session' ? created.value.target.sessionId : '', targetSessionId)
  assert.equal(host.ctx.agents.list().length, 0, 'create does not activate its existing-session target')

  const catalog = await readRootScheduleCatalog(deps)
  assert.equal(catalog.kind, 'ok')
  if (catalog.kind !== 'ok') throw new Error('unreachable')
  assert.equal(catalog.value.some(entry => entry.id === scheduleId), true)

  const read = await readRootSchedule(deps, scheduleId)
  assert.equal(read.kind, 'ok')
  if (read.kind !== 'ok') throw new Error('unreachable')
  assert.deepEqual(read.value, created.value)

  const emptyHistory = await readRootScheduleHistory(deps, scheduleId, { limit: 10 })
  assert.equal(emptyHistory.kind, 'ok')
  if (emptyHistory.kind !== 'ok') throw new Error('unreachable')
  assert.equal(emptyHistory.value.records.length, 0)
  assert.equal(host.ctx.agents.list().length, 0, 'passive schedule reads never activate the target Session')

  // A second active schedule proves the official limit/offset page bounds.
  const second = await createRootSchedule(deps, {
    title: 'Native schedule wire second',
    prompt: 'second prompt',
    timing: { kind: 'after', after_seconds: 7200 },
    target: { kind: 'new_once' },
  })
  assert.equal(second.kind, 'committed')
  if (second.kind !== 'committed') throw new Error('unreachable')
  const firstPage = await readRootScheduleList(deps, { active: true, limit: 1, offset: 0 })
  assert.equal(firstPage.kind, 'ok')
  if (firstPage.kind !== 'ok') throw new Error('unreachable')
  assert.equal(firstPage.value.total, 2)
  assert.equal(firstPage.value.shown, 1)
  assert.equal(firstPage.value.limit, 1)
  assert.equal(firstPage.value.offset, 0)
  const secondPage = await readRootScheduleList(deps, { active: true, limit: 1, offset: 1 })
  assert.equal(secondPage.kind, 'ok')
  if (secondPage.kind !== 'ok') throw new Error('unreachable')
  assert.equal(secondPage.value.shown, 1)
  assert.equal(secondPage.value.total, 2)
  const pagedIds = new Set([firstPage.value.items[0]?.id, secondPage.value.items[0]?.id])
  assert.deepEqual([...pagedIds].sort(), [scheduleId, second.value.id].sort())
  assert.equal(new Set(pagedIds).size, 2, 'the two pages are distinct')

  // Atomic update with the real expectedUpdatedAt revision.
  const edited = await editRootSchedule(deps, scheduleId, {
    patch: { title: 'Native schedule renamed', prompt: 'native schedule edited prompt' },
    expectedUpdatedAt: revisionOf(created.value),
  })
  assert.equal(edited.kind, 'committed', JSON.stringify(edited))
  if (edited.kind !== 'committed') throw new Error('unreachable')
  assert.equal(edited.value.title, 'Native schedule renamed')
  assert.equal(edited.value.prompt, 'native schedule edited prompt')
  assert.notEqual(edited.value.updatedAt, created.value.updatedAt)

  const paused = await editRootSchedule(deps, scheduleId, {
    patch: { active: false },
    expectedUpdatedAt: revisionOf(edited.value),
  })
  assert.equal(paused.kind, 'committed')
  if (paused.kind !== 'committed') throw new Error('unreachable')
  assert.equal(paused.value.status, 'paused')
  const pausedActiveList = await readRootScheduleList(deps, { active: true })
  assert.equal(pausedActiveList.kind, 'ok')
  if (pausedActiveList.kind !== 'ok') throw new Error('unreachable')
  assert.equal(pausedActiveList.value.total, 1)
  assert.equal(pausedActiveList.value.items.some(entry => entry.id === scheduleId), false)
  const pausedInactiveList = await readRootScheduleList(deps, { active: false })
  assert.equal(pausedInactiveList.kind, 'ok')
  if (pausedInactiveList.kind !== 'ok') throw new Error('unreachable')
  assert.equal(pausedInactiveList.value.items.some(entry => entry.id === scheduleId), true)

  const resumed = await editRootSchedule(deps, scheduleId, {
    patch: { active: true },
    expectedUpdatedAt: revisionOf(paused.value),
  })
  assert.equal(resumed.kind, 'committed')
  if (resumed.kind !== 'committed') throw new Error('unreachable')
  assert.equal(resumed.value.status, 'active')

  // A stale revision is a value-level Host conflict and changes nothing.
  const beforeConflict = await readRootSchedule(deps, scheduleId)
  assert.equal(beforeConflict.kind, 'ok')
  if (beforeConflict.kind !== 'ok') throw new Error('unreachable')
  const conflict = await editRootSchedule(deps, scheduleId, {
    patch: { title: 'stale write must not land' },
    expectedUpdatedAt: revisionOf(created.value),
  })
  assert.equal(conflict.kind, 'rejected', JSON.stringify(conflict))
  if (conflict.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(conflict.code, 'schedule_conflict')
  const afterConflict = await readRootSchedule(deps, scheduleId)
  assert.equal(afterConflict.kind, 'ok')
  assert.deepEqual(afterConflict, beforeConflict, 'the conflicting edit preserved the stored record')

  // Manual delivery is one real durable Session inbox admission.
  const ran = await runRootSchedule(deps, scheduleId)
  assert.equal(ran.kind, 'accepted', JSON.stringify(ran))
  if (ran.kind !== 'accepted') throw new Error('unreachable')
  const firstReceipt = ran.value.lastDelivery
  assert.ok(firstReceipt !== undefined, 'runSchedule returned a real delivery receipt')
  assert.equal(firstReceipt.targetSessionId, targetSessionId)
  assert.equal(firstReceipt.messageId !== '', true)
  assert.equal(ran.value.prompt, 'native schedule edited prompt')
  const persistence = host.ctx.get('sessionPersistence') as unknown as SessionPersistence
  const persisted = await persistedScheduledMessages(persistence, targetSessionId, firstReceipt.messageId)
  assert.equal(persisted.length, 1, 'the target Session durably persisted the delivered inbox message')
  assert.equal(persisted[0]?.id, firstReceipt.messageId)
  assert.match(persisted[0]?.text ?? '', /native schedule edited prompt/u)

  const firstHistory = await readRootScheduleHistory(deps, scheduleId, { limit: 10 })
  assert.equal(firstHistory.kind, 'ok')
  if (firstHistory.kind !== 'ok') throw new Error('unreachable')
  assert.equal(firstHistory.value.records.length, 1)
  assert.equal(firstHistory.value.records[0]?.messageId, firstReceipt.messageId)
  assert.equal(firstHistory.value.records[0]?.prompt, 'native schedule edited prompt')
  assert.equal(firstHistory.value.retention.days > 0, true)

  // Wait for the delivered turn to reach whole-agent idle, then advance the
  // injected clock past the official 60s delivery floor for a second receipt.
  const deliveredAgent = host.ctx.agents.get(targetSessionId)
  assert.ok(deliveredAgent !== undefined, 'delivery activated the target Agent')
  await deliveredAgent.whenIdle()
  for (let turns = 0; turns < 200; turns += 1) {
    const probe = await readRootSchedule(deps, scheduleId)
    assert.equal(probe.kind, 'ok')
    if (probe.kind === 'ok' && probe.value.executionActive === undefined) break
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(Date.now() + 61_000))
    const ranAgain = await runRootSchedule(deps, scheduleId)
    assert.equal(ranAgain.kind, 'accepted', JSON.stringify(ranAgain))
    if (ranAgain.kind !== 'accepted') throw new Error('unreachable')
    const secondReceipt = ranAgain.value.lastDelivery
    assert.ok(secondReceipt !== undefined)
    assert.notEqual(secondReceipt.messageId, firstReceipt.messageId)

    const newestPage = await readRootScheduleHistory(deps, scheduleId, { limit: 1 })
    assert.equal(newestPage.kind, 'ok')
    if (newestPage.kind !== 'ok') throw new Error('unreachable')
    assert.equal(newestPage.value.records.length, 1)
    assert.equal(newestPage.value.records[0]?.messageId, secondReceipt.messageId)
    assert.equal(typeof newestPage.value.nextBefore, 'string')
    if (newestPage.value.nextBefore === undefined) throw new Error('unreachable')
    assert.equal(newestPage.value.nextBefore, newestPage.value.records[0]?.messageId)

    const olderPage = await readRootScheduleHistory(deps, scheduleId, {
      limit: 1,
      before: newestPage.value.nextBefore,
    })
    assert.equal(olderPage.kind, 'ok')
    if (olderPage.kind !== 'ok') throw new Error('unreachable')
    assert.equal(olderPage.value.records.length, 1)
    assert.equal(olderPage.value.records[0]?.messageId, firstReceipt.messageId)
    assert.equal(olderPage.value.nextBefore, undefined)

    const badCursor = await readRootScheduleHistory(deps, scheduleId, {
      limit: 1,
      before: 'message-missing-cursor',
    })
    assert.equal(badCursor.kind, 'rejected', JSON.stringify(badCursor))
    if (badCursor.kind !== 'rejected') throw new Error('unreachable')
    assert.equal(badCursor.code, 'delivery_cursor_not_found')
  } finally {
    vi.useRealTimers()
  }
})

test('the real Host Schedule wire keeps missing ids and an archived target as Host rejections', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountScheduleWire(life, 'native-client-schedule-wire-negative')
  const { host, deps } = wire
  const missingId = 'schedule-missing-wire'

  const missingView = await readRootSchedule(deps, missingId)
  assert.equal(missingView.kind, 'rejected')
  assert.equal(missingView.kind === 'rejected' ? missingView.code : undefined, 'schedule_not_found')

  const missingHistory = await readRootScheduleHistory(deps, missingId, { limit: 1 })
  assert.equal(missingHistory.kind, 'rejected')
  assert.equal(missingHistory.kind === 'rejected' ? missingHistory.code : undefined, 'schedule_not_found')

  const missingRun = await runRootSchedule(deps, missingId)
  assert.equal(missingRun.kind, 'rejected')
  assert.equal(missingRun.kind === 'rejected' ? missingRun.code : undefined, 'schedule_not_found')

  const missingEdit = await editRootSchedule(deps, missingId, { patch: { title: 'missing' } })
  assert.equal(missingEdit.kind, 'rejected')
  assert.equal(missingEdit.kind === 'rejected' ? missingEdit.code : undefined, 'schedule_not_found')

  const archivedSessionId = SessionId('native-schedule-wire-archived-target')
  await createColdSession(host, archivedSessionId)
  const created = await createRootSchedule(deps, {
    title: 'Native schedule archived target',
    prompt: 'archived target prompt',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'session', sessionId: archivedSessionId },
  })
  assert.equal(created.kind, 'committed')
  if (created.kind !== 'committed') throw new Error('unreachable')
  assert.equal(host.ctx.agents.list().length, 0, 'creating the schedule did not activate the target Session')
  const passiveRead = await readRootSchedule(deps, created.value.id)
  assert.equal(passiveRead.kind, 'ok')
  assert.equal(host.ctx.agents.list().length, 0, 'reading the schedule did not activate the target Session')

  const paused = await editRootSchedule(deps, created.value.id, {
    patch: { active: false },
    expectedUpdatedAt: revisionOf(created.value),
  })
  assert.equal(paused.kind, 'committed')
  await archiveSession(host, archivedSessionId)
  const archivedRun = await runRootSchedule(deps, created.value.id)
  assert.equal(archivedRun.kind, 'rejected', JSON.stringify(archivedRun))
  if (archivedRun.kind !== 'rejected') throw new Error('unreachable')
  assert.equal(archivedRun.code, 'schedule/target-archived')
})


test('the real Host Schedule wire preserves explicit Workspace membership and refuses both addresses', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'native-client-schedule-wire-workspace-target'
  const wire = await mountScheduleWire(life, presetId)
  const { host, deps } = wire
  const workspacePath = join(host.workRoot, 'schedule-workspace-target')
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    create(path: string): Promise<{ readonly id: unknown; readonly defaultEnvironmentId: unknown }>
  }
  const workspace = await registry.create(workspacePath)
  const workspaceId = String(workspace.id)

  const created = await createRootSchedule(deps, {
    title: 'Native schedule workspace target',
    prompt: 'workspace target prompt',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'new_once', create: { workspaceId, agentPreset: presetId } },
  })
  assert.equal(created.kind, 'committed', JSON.stringify(created))
  if (created.kind !== 'committed') throw new Error('unreachable')
  assert.equal(created.value.target.kind, 'new_once')
  if (created.value.target.kind !== 'new_once') throw new Error('unreachable')
  assert.equal(created.value.target.create.workspaceId, workspaceId)
  assert.equal(created.value.target.create.cwd, undefined)
  const scheduleId = created.value.id
  const stored = await readRootSchedule(deps, scheduleId)
  assert.equal(stored.kind, 'ok')
  if (stored.kind !== 'ok') throw new Error('unreachable')
  assert.deepEqual(stored.value, created.value, 'the exact Workspace ID round-trips through the official scheduler')

  const both = await createRootSchedule(deps, {
    title: 'Native schedule both addresses',
    prompt: 'must not be stored',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'new_once', create: { workspaceId, cwd: workspacePath } },
  })
  assert.equal(both.kind, 'rejected', JSON.stringify(both))
  assert.match(both.kind === 'rejected' ? both.message : '', /workspaceId or cwd, not both/u)

  const unknown = await createRootSchedule(deps, {
    title: 'Native schedule unknown workspace',
    prompt: 'must not be stored',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'new_once', create: { workspaceId: 'workspace-that-does-not-exist' } },
  })
  assert.equal(unknown.kind, 'rejected', JSON.stringify(unknown))
  assert.match(unknown.kind === 'rejected' ? unknown.message : '', /does not exist/u)

  const ux = await createRootSchedule(deps, {
    title: 'Native schedule cwd target',
    prompt: 'cwd target prompt',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'new_once', create: { cwd: workspacePath } },
  })
  assert.equal(ux.kind, 'committed', JSON.stringify(ux))
  if (ux.kind !== 'committed') throw new Error('unreachable')
  assert.equal(ux.value.target.kind, 'new_once')
  if (ux.value.target.kind === 'new_once') {
    assert.equal(ux.value.target.create.cwd, workspacePath)
    assert.equal(ux.value.target.create.workspaceId, undefined)
  }

  const ran = await runRootSchedule(deps, scheduleId)
  assert.equal(ran.kind, 'accepted', JSON.stringify(ran))
  if (ran.kind !== 'accepted') throw new Error('unreachable')
  const sessionId = ran.value.lastDelivery?.targetSessionId
  assert.ok(sessionId !== undefined, 'manual delivery created the reserved Session')
  const deadline = Date.now() + 5_000
  let member = false
  while (Date.now() < deadline) {
    const current = registry as unknown as { get(id: unknown): { readonly sessionIds: readonly unknown[] } | undefined }
    member = current.get(workspace.id)?.sessionIds.some(id => String(id) === sessionId) === true
    if (member) break
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(member, true, 'the created Session joins the explicit Workspace membership')
})
