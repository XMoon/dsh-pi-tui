import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  createRootSchedule,
  editRootSchedule,
  readRootSchedule,
  readRootScheduleCatalog,
  readRootScheduleDeliveryLimits,
  readRootScheduleHistory,
  readRootScheduleList,
  runRootSchedule,
  scheduleCatalogEntriesOf,
  scheduleCatalogEntryOf,
  scheduleDeliveryLimitsOf,
  scheduleHistoryPageOf,
  scheduleListResultOf,
  type NativeScheduleCreateInput,
  type NativeScheduleDeps,
  type NativeScheduleEditInput,
  type NativeScheduleRemoteNamespace,
} from '../../src/app/remote-process/native-client-schedule.ts'
import type { NativeReadFailure } from '../../src/app/remote-process/native-client.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'
import { remoteFailureCode, remoteFailureMessage } from '../../src/runtime/remote/write-failure.ts'

function clone<T>(value: T): T {
  return structuredClone(value)
}

function ok(value: unknown): RemoteResult<unknown> {
  return { ok: true, value }
}

function failed(code: string, message = `${code} message`): RemoteResult<unknown> {
  return { ok: false, error: { code, message } } as unknown as RemoteResult<unknown>
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'schedule-1',
    kind: 'after',
    title: 'Reminder',
    prompt: 'Ping me',
    afterSeconds: 120,
    scheduledAt: '2026-12-26T02:00:00.000Z',
    target: { kind: 'session', sessionId: 'session-1' },
    involvedSessionIds: ['session-1'],
    status: 'active',
    createdAt: '2026-12-25T22:00:00.000Z',
    updatedAt: '2026-12-25T22:00:00.000Z',
    lastDelivery: {
      scheduledAt: '2026-12-26T02:00:00.000Z',
      deliveredAt: '2026-12-26T02:00:01.000Z',
      messageId: 'message-1',
      targetSessionId: 'session-1',
    },
    ...overrides,
  }
}

function historyPage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'schedule-1',
    records: [{
      scheduledAt: '2026-12-26T02:00:00.000Z',
      deliveredAt: '2026-12-26T02:00:01.000Z',
      messageId: 'message-1',
      targetSessionId: 'session-1',
      prompt: 'Ping me',
    }],
    earlierRecordsUnavailable: false,
    earlierRecordsPruned: false,
    retention: { days: 30, records: 200 },
    ...overrides,
  }
}

function listResult(): Record<string, unknown> {
  return { items: [entry()], shown: 1, total: 1, limit: 10, offset: 0 }
}

interface HarnessState {
  closed: boolean
  generation: object | undefined
  callerAborted: boolean
  schedule: NativeScheduleRemoteNamespace | undefined
  onAwait: (() => void) | undefined
}

function makeHarness(options: {
  closed?: boolean
  generation?: object | undefined
  schedule?: NativeScheduleRemoteNamespace
} = {}) {
  const lifetime = new AbortController()
  const state: HarnessState = {
    closed: options.closed ?? false,
    generation: 'generation' in options ? options.generation : {},
    callerAborted: false,
    schedule: options.schedule,
    onAwait: undefined,
  }
  const calls = { admitted: 0, released: 0 }
  const deps: NativeScheduleDeps = {
    admitRootRead: signal => {
      calls.admitted += 1
      if (state.closed) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (signal?.aborted === true) {
        return { kind: 'not-dispatched', code: 'NATIVE_READ_NOT_DISPATCHED', message: 'The read was cancelled before dispatch.' }
      }
      if (state.generation === undefined) {
        return { kind: 'unavailable', code: 'NATIVE_DISCONNECTED', message: 'No authenticated Host generation is current.' }
      }
      return {
        generation: state.generation,
        signal: signal === undefined
          ? lifetime.signal
          : AbortSignal.any([lifetime.signal, signal]),
        callerAborted: () => state.callerAborted,
        release: () => { calls.released += 1 },
      }
    },
    awaitRootRead: async (_admission, call) => {
      state.onAwait?.()
      try {
        return await call()
      } catch (error) {
        const code = remoteFailureCode(error)
        const failure = {
          code: code ?? 'NATIVE_READ_UNAVAILABLE',
          message: remoteFailureMessage(error),
        }
        return isRemoteBusinessRefusalCode(code)
          ? { kind: 'rejected', ...failure }
          : { kind: 'unavailable', ...failure }
      }
    },
    rootReadCandidate: (outcome, map) => {
      if ('kind' in outcome) return outcome
      if (!outcome.ok) {
        const code = remoteFailureCode(outcome.error)
        const failure = {
          code: code ?? 'NATIVE_READ_UNAVAILABLE',
          message: remoteFailureMessage(outcome.error),
        }
        return isRemoteBusinessRefusalCode(code)
          ? { kind: 'rejected', ...failure }
          : { kind: 'unavailable', ...failure }
      }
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
      if (state.closed) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (!Object.is(admission.generation, state.generation)) {
        return {
          kind: 'stale',
          code: 'NATIVE_GENERATION_STALE',
          message: 'The result belongs to a replaced Connection generation.',
        }
      }
      if (state.callerAborted) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
          message: 'The read was cancelled by the caller.',
        }
      }
      return candidate
    },
    get closed() { return state.closed },
    lifetime,
    generation: { getSnapshot: () => state.generation },
    get schedule() { return state.schedule },
  }
  return { state, calls, deps, lifetime }
}

function readScheduleStub(counter: { value: number }): NativeScheduleRemoteNamespace {
  return {
    deliveryLimits: async () => { counter.value += 1; return ok({ newSessionIntervalSeconds: 60 }) },
    catalog: async () => { counter.value += 1; return ok([entry()]) },
    list: async () => { counter.value += 1; return ok(listResult()) },
    view: async () => { counter.value += 1; return ok(entry()) },
    history: async () => { counter.value += 1; return ok(historyPage()) },
  }
}

function writeScheduleStub(counter: { value: number }): NativeScheduleRemoteNamespace {
  return {
    create: async () => { counter.value += 1; return ok(entry()) },
    edit: async () => { counter.value += 1; return ok(entry()) },
    run: async () => { counter.value += 1; return ok(entry()) },
  }
}

type ReadKindResult = { readonly kind: string; readonly code?: string }

interface ReadCase {
  readonly name: string
  readonly method: 'deliveryLimits' | 'catalog' | 'list' | 'view' | 'history'
  readonly run: (deps: NativeScheduleDeps, signal?: AbortSignal) => Promise<ReadKindResult>
}

const READ_CASES: readonly ReadCase[] = [
  {
    name: 'readScheduleDeliveryLimits',
    method: 'deliveryLimits',
    run: (deps, signal) => readRootScheduleDeliveryLimits(deps, { signal }),
  },
  {
    name: 'scheduleCatalog',
    method: 'catalog',
    run: (deps, signal) => readRootScheduleCatalog(deps, { signal }),
  },
  {
    name: 'listSchedules',
    method: 'list',
    run: (deps, signal) => readRootScheduleList(deps, { signal }),
  },
  {
    name: 'readSchedule',
    method: 'view',
    run: (deps, signal) => readRootSchedule(deps, 'schedule-1', { signal }),
  },
  {
    name: 'readScheduleHistory',
    method: 'history',
    run: (deps, signal) => readRootScheduleHistory(deps, 'schedule-1', { limit: 1, signal }),
  },
]

interface WriteCase {
  readonly name: string
  readonly method: 'create' | 'edit' | 'run'
  readonly run: (deps: NativeScheduleDeps, signal?: AbortSignal) => Promise<ReadKindResult>
}

const WRITE_CASES: readonly WriteCase[] = [
  {
    name: 'createSchedule',
    method: 'create',
    run: (deps, signal) => createRootSchedule(deps, {
      title: 'Reminder',
      prompt: 'Ping me',
      timing: { kind: 'after', after_seconds: 120 },
      signal,
    }),
  },
  {
    name: 'editSchedule',
    method: 'edit',
    run: (deps, signal) => editRootSchedule(deps, 'schedule-1', { patch: { active: false }, signal }),
  },
  {
    name: 'runSchedule',
    method: 'run',
    run: (deps, signal) => runRootSchedule(deps, 'schedule-1', { signal }),
  },
]

function isInvalidInput(error: unknown): boolean {
  assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_INVALID_INPUT')
  return true
}

test('schedule reads validate their input synchronously before admission', async () => {
  const counter = { value: 0 }
  const harness = makeHarness({ schedule: readScheduleStub(counter) })
  const calls: Array<() => Promise<unknown>> = [
    () => readRootSchedule(harness.deps, ''),
    () => readRootSchedule(harness.deps, '   '),
    () => readRootScheduleHistory(harness.deps, '', { limit: 1 }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', null as never),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 0 }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 101 }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 1.5 }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: Number.NaN }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 1, before: '' }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 1, before: '   ' }),
    () => readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 1, before: 7 as never }),
    () => readRootScheduleList(harness.deps, null as never),
    () => readRootScheduleList(harness.deps, [] as never),
    () => readRootScheduleList(harness.deps, { active: 'yes' as never }),
    () => readRootScheduleList(harness.deps, { limit: 0 }),
    () => readRootScheduleList(harness.deps, { limit: -1 }),
    () => readRootScheduleList(harness.deps, { limit: 1.5 }),
    () => readRootScheduleList(harness.deps, { limit: Number.NaN }),
    () => readRootScheduleList(harness.deps, { limit: Number.POSITIVE_INFINITY }),
    () => readRootScheduleList(harness.deps, { limit: Number.MAX_SAFE_INTEGER + 1 }),
    () => readRootScheduleList(harness.deps, { offset: -1 }),
    () => readRootScheduleList(harness.deps, { offset: 0.5 }),
    () => readRootScheduleList(harness.deps, { offset: Number.NaN }),
  ]
  for (const call of calls) await assert.rejects(call, isInvalidInput)
  assert.equal(harness.calls.admitted, 0)
  assert.equal(counter.value, 0)
})

test('schedule writes validate their input synchronously before admission', async () => {
  const counter = { value: 0 }
  const harness = makeHarness({ schedule: writeScheduleStub(counter) })
  const validTiming = { kind: 'after', after_seconds: 120 } as const
  const calls: Array<() => Promise<unknown>> = [
    () => editRootSchedule(harness.deps, '', { patch: { title: 'x' } }),
    () => editRootSchedule(harness.deps, 'schedule-1', null as never),
    () => editRootSchedule(harness.deps, 'schedule-1', { patch: null as never }),
    () => editRootSchedule(harness.deps, 'schedule-1', { patch: [] as never }),
    () => editRootSchedule(harness.deps, 'schedule-1', { patch: {} }),
    () => editRootSchedule(harness.deps, 'schedule-1', { patch: { title: undefined } }),
    () => editRootSchedule(harness.deps, 'schedule-1', { patch: { title: 'x' }, expectedUpdatedAt: 1 as never }),
    () => runRootSchedule(harness.deps, ''),
    () => runRootSchedule(harness.deps, '   '),
    () => createRootSchedule(harness.deps, null as never),
    () => createRootSchedule(harness.deps, { title: 1, prompt: 'p', timing: validTiming } as never),
    () => createRootSchedule(harness.deps, { title: 't', prompt: 2, timing: validTiming } as never),
    () => createRootSchedule(harness.deps, { title: 't', prompt: 'p', timing: null } as never),
    () => createRootSchedule(harness.deps, { title: 't', prompt: 'p', timing: [] } as never),
    () => createRootSchedule(harness.deps, { title: 't', prompt: 'p', timing: validTiming, target: null } as never),
  ]
  for (const call of calls) await assert.rejects(call, isInvalidInput)
  assert.equal(harness.calls.admitted, 0)
  assert.equal(counter.value, 0)
})

test('schedule reads keep pre-dispatch state, closed and absent namespace/method truthful', async () => {
  for (const readCase of READ_CASES) {
    {
      const counter = { value: 0 }
      const harness = makeHarness({ closed: true, schedule: readScheduleStub(counter) })
      const result = await readCase.run(harness.deps)
      assert.equal(result.kind, 'closed', readCase.name)
      assert.equal(result.code, 'NATIVE_CLIENT_CLOSED')
      assert.equal(counter.value, 0, readCase.name)
    }
    {
      const counter = { value: 0 }
      const harness = makeHarness({ schedule: readScheduleStub(counter) })
      const abort = new AbortController()
      abort.abort(new Error('caller pre-abort'))
      const result = await readCase.run(harness.deps, abort.signal)
      assert.equal(result.kind, 'not-dispatched', readCase.name)
      assert.equal(result.code, 'NATIVE_READ_NOT_DISPATCHED')
      assert.equal(counter.value, 0, readCase.name)
    }
    {
      const counter = { value: 0 }
      const harness = makeHarness({ generation: undefined, schedule: readScheduleStub(counter) })
      const result = await readCase.run(harness.deps)
      assert.equal(result.kind, 'unavailable', readCase.name)
      assert.equal(result.code, 'NATIVE_DISCONNECTED')
      assert.equal(counter.value, 0, readCase.name)
    }
    {
      const harness = makeHarness({ schedule: undefined })
      const result = await readCase.run(harness.deps)
      assert.equal(result.kind, 'unsupported', readCase.name)
      assert.equal(result.code, 'NATIVE_SCHEDULE_UNSUPPORTED')
      assert.equal(harness.calls.released, 1, readCase.name)
    }
    {
      const counter = { value: 0 }
      const schedule = readScheduleStub(counter)
      delete schedule[readCase.method]
      const harness = makeHarness({ schedule })
      const result = await readCase.run(harness.deps)
      assert.equal(result.kind, 'unsupported', readCase.name)
      assert.equal(result.code, 'NATIVE_SCHEDULE_UNSUPPORTED')
      assert.equal(counter.value, 0, readCase.name)
      assert.equal(harness.calls.released, 1, readCase.name)
    }
  }
})

test('a missing schedule namespace never becomes an empty catalog', async () => {
  const harness = makeHarness({ schedule: undefined })
  const result = await readRootScheduleCatalog(harness.deps)
  assert.equal(result.kind, 'unsupported')
  assert.equal(result.code, 'NATIVE_SCHEDULE_UNSUPPORTED')
  assert.equal('value' in result, false)
})

test('schedule writes keep pre-dispatch state, closed and absent namespace/method truthful', async () => {
  for (const writeCase of WRITE_CASES) {
    {
      const counter = { value: 0 }
      const harness = makeHarness({ closed: true, schedule: writeScheduleStub(counter) })
      const result = await writeCase.run(harness.deps)
      assert.equal(result.kind, 'closed', writeCase.name)
      assert.equal(result.code, 'NATIVE_CLIENT_CLOSED')
      assert.equal(counter.value, 0, writeCase.name)
    }
    {
      const counter = { value: 0 }
      const harness = makeHarness({ schedule: writeScheduleStub(counter) })
      const abort = new AbortController()
      abort.abort(new Error('caller pre-abort'))
      const result = await writeCase.run(harness.deps, abort.signal)
      assert.equal(result.kind, 'not-dispatched', writeCase.name)
      assert.equal(result.code, 'NATIVE_SCHEDULE_NOT_DISPATCHED')
      assert.equal(counter.value, 0, writeCase.name)
    }
    {
      const counter = { value: 0 }
      const harness = makeHarness({ generation: undefined, schedule: writeScheduleStub(counter) })
      const result = await writeCase.run(harness.deps)
      assert.equal(result.kind, 'unavailable', writeCase.name)
      assert.equal(result.code, 'NATIVE_DISCONNECTED')
      assert.equal(counter.value, 0, writeCase.name)
    }
    {
      const harness = makeHarness({ schedule: undefined })
      const result = await writeCase.run(harness.deps)
      assert.equal(result.kind, 'unsupported', writeCase.name)
      assert.equal(result.code, 'NATIVE_SCHEDULE_UNSUPPORTED')
    }
    {
      const counter = { value: 0 }
      const schedule = writeScheduleStub(counter)
      delete schedule[writeCase.method]
      const harness = makeHarness({ schedule })
      const result = await writeCase.run(harness.deps)
      assert.equal(result.kind, 'unsupported', writeCase.name)
      assert.equal(result.code, 'NATIVE_SCHEDULE_UNSUPPORTED')
      assert.equal(counter.value, 0, writeCase.name)
    }
  }
})

test('a closed root precedes a pre-aborted signal and a pre-aborted signal precedes disconnection', async () => {
  const abort = new AbortController()
  abort.abort(new Error('caller pre-abort'))
  const closedHarness = makeHarness({ closed: true, generation: undefined })
  assert.equal((await readRootSchedule(closedHarness.deps, 'schedule-1', { signal: abort.signal })).kind, 'closed')
  assert.equal((await runRootSchedule(closedHarness.deps, 'schedule-1', { signal: abort.signal })).kind, 'closed')

  const disconnectedHarness = makeHarness({ generation: undefined })
  const readResult = await readRootSchedule(disconnectedHarness.deps, 'schedule-1', { signal: abort.signal })
  assert.equal(readResult.kind, 'not-dispatched')
  const writeResult = await runRootSchedule(disconnectedHarness.deps, 'schedule-1', { signal: abort.signal })
  assert.equal(writeResult.kind, 'not-dispatched')
})

test('schedule reads return detached official DTOs and pass no AbortSignal to read RPCs', async () => {
  const seen: unknown[][] = []
  const rawEntry = entry({
    kind: 'weekly',
    time: '09:00:00.000',
    timeZone: 'UTC',
    weekdays: [1, 3],
    target: { kind: 'new_once', sessionId: 'session-2', create: { cwd: '/host/workspace' } },
  })
  const rawHistory = historyPage()
  const schedule: NativeScheduleRemoteNamespace = {
    deliveryLimits: async (...args: unknown[]) => {
      seen.push(args)
      return ok({ newSessionIntervalSeconds: 60 })
    },
    catalog: async (...args: unknown[]) => {
      seen.push(args)
      return ok([rawEntry])
    },
    list: async (...args: unknown[]) => {
      seen.push(args)
      return ok({ items: [rawEntry], shown: 1, total: 1, limit: 10, offset: 0 })
    },
    view: async (...args: unknown[]) => {
      seen.push(args)
      return ok(rawEntry)
    },
    history: async (...args: unknown[]) => {
      seen.push(args)
      return ok(rawHistory)
    },
  }
  const harness = makeHarness({ schedule })

  const limits = await readRootScheduleDeliveryLimits(harness.deps)
  assert.deepEqual(limits, { kind: 'ok', value: { newSessionIntervalSeconds: 60 } })

  const catalog = await readRootScheduleCatalog(harness.deps)
  assert.equal(catalog.kind, 'ok')
  if (catalog.kind !== 'ok') throw new Error('unreachable')
  assert.equal(catalog.value.length, 1)
  assert.notEqual(catalog.value[0], rawEntry)
  assert.equal(catalog.value[0]?.kind, 'weekly')
  if (catalog.value[0]?.kind !== 'weekly') throw new Error('unreachable')
  assert.deepEqual(catalog.value[0].weekdays, [1, 3])
  assert.notEqual(catalog.value[0].weekdays, rawEntry.weekdays)

  const list = await readRootScheduleList(harness.deps, { active: true, limit: 10, offset: 0 })
  assert.equal(list.kind, 'ok')
  if (list.kind !== 'ok') throw new Error('unreachable')
  assert.deepEqual({ ...list.value, items: undefined }, { shown: 1, total: 1, limit: 10, offset: 0, items: undefined })
  assert.equal(list.value.items.length, 1)

  const view = await readRootSchedule(harness.deps, 'schedule-1')
  assert.equal(view.kind, 'ok')
  if (view.kind !== 'ok') throw new Error('unreachable')
  assert.equal(view.value.id, 'schedule-1')
  assert.deepEqual(view.value.target, {
    kind: 'new_once',
    sessionId: 'session-2',
    create: { cwd: '/host/workspace' },
  })

  const history = await readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 1, before: 'message-2' })
  assert.equal(history.kind, 'ok')
  if (history.kind !== 'ok') throw new Error('unreachable')
  assert.deepEqual(history.value.records, [{
    scheduledAt: '2026-12-26T02:00:00.000Z',
    deliveredAt: '2026-12-26T02:00:01.000Z',
    messageId: 'message-1',
    targetSessionId: 'session-1',
    prompt: 'Ping me',
  }])

  assert.deepEqual(seen[0], [])
  assert.deepEqual(seen[1], [])
  assert.deepEqual(seen[2], [{ active: true, limit: 10, offset: 0 }])
  assert.deepEqual(seen[3], [{ id: 'schedule-1' }])
  assert.deepEqual(seen[4], [{ id: 'schedule-1', limit: 1, before: 'message-2' }])
  for (const args of seen) assert.ok(args.length <= 1, 'official read RPCs receive no AbortSignal')
  assert.equal(harness.calls.released, 5)
  assert.equal(harness.calls.admitted, 5)

  // Wire-value mutation cannot reach the detached DTO tree.
  ;(rawEntry.involvedSessionIds as string[]).push('mutated')
  ;(rawEntry.weekdays as number[]).push(7)
  ;(rawEntry.target as { create: { cwd?: string } }).create.cwd = 'mutated'
  ;(rawEntry.lastDelivery as { messageId: string }).messageId = 'mutated'
  assert.deepEqual(catalog.value[0]?.involvedSessionIds, ['session-1'])
  assert.deepEqual(catalog.value[0]?.weekdays, [1, 3])
  assert.equal((catalog.value[0]?.target as { create?: { cwd?: string } }).create?.cwd, '/host/workspace')
  assert.equal(catalog.value[0]?.lastDelivery?.messageId, 'message-1')
})

test('value-level schedule read refusals stay rejected and never ok', async () => {
  for (const code of ['schedule_not_found'] as const) {
    const harness = makeHarness({
      schedule: { view: async () => ok({ id: 'schedule-1', code }) },
    })
    const result = await readRootSchedule(harness.deps, 'schedule-1')
    assert.equal(result.kind, 'rejected')
    assert.equal(result.code, code)
    assert.ok(result.message.length > 0)
    assert.equal(harness.calls.released, 1)
  }
  for (const code of ['schedule_not_found', 'delivery_cursor_not_found'] as const) {
    const harness = makeHarness({
      schedule: { history: async () => ok({ id: 'schedule-1', code }) },
    })
    const result = await readRootScheduleHistory(harness.deps, 'schedule-1', { limit: 1 })
    assert.equal(result.kind, 'rejected')
    assert.equal(result.code, code)
    assert.ok(result.message.length > 0)
    assert.equal(harness.calls.released, 1)
  }
})

test('a read refusal outside the official union and malformed read responses stay unavailable', async () => {
  const wrongRefusal = makeHarness({
    schedule: { view: async () => ok({ id: 'schedule-1', code: 'delivery_cursor_not_found' }) },
  })
  const view = await readRootSchedule(wrongRefusal.deps, 'schedule-1')
  assert.equal(view.kind, 'unavailable')
  assert.equal(view.code, 'NATIVE_INVALID_RESPONSE')

  const malformed: Array<[string, NativeScheduleRemoteNamespace]> = [
    ['delivery limits', { deliveryLimits: async () => ok({ newSessionIntervalSeconds: '60' }) }],
    ['catalog', { catalog: async () => ok({ items: [] }) }],
    ['list', { list: async () => ok({ items: [], shown: 0, total: 0, limit: '1', offset: 0 }) }],
    ['view', { view: async () => ok({ id: 'schedule-1' }) }],
    ['history', { history: async () => ok({ id: 'schedule-1' }) }],
  ]
  const runs = [
    (deps: NativeScheduleDeps) => readRootScheduleDeliveryLimits(deps),
    (deps: NativeScheduleDeps) => readRootScheduleCatalog(deps),
    (deps: NativeScheduleDeps) => readRootScheduleList(deps),
    (deps: NativeScheduleDeps) => readRootSchedule(deps, 'schedule-1'),
    (deps: NativeScheduleDeps) => readRootScheduleHistory(deps, 'schedule-1', { limit: 1 }),
  ]
  for (let index = 0; index < malformed.length; index += 1) {
    const harness = makeHarness({ schedule: malformed[index]![1] })
    const result = await runs[index]!(harness.deps)
    assert.equal(result.kind, 'unavailable', malformed[index]![0])
    assert.equal(result.code, 'NATIVE_INVALID_RESPONSE')
    assert.equal(harness.calls.released, 1)
  }
})

test('catalog entry and history mappers reject malformed nested shapes', () => {
  const cases: unknown[] = [
    null,
    {},
    entry({ id: 1 }),
    entry({ kind: 'unknown' }),
    entry({ kind: 'weekly', weekdays: [1] }),
    entry({ kind: 'weekly', time: '09:00:00.000', timeZone: 'UTC', weekdays: ['1'] }),
    entry({ target: null }),
    entry({ target: { kind: 'unknown' } }),
    entry({ target: { kind: 'new_once', sessionId: 'session-2', create: null } }),
    entry({ target: { kind: 'new', create: { cwd: 1 } } }),
    entry({ status: 'unknown' }),
    entry({ involvedSessionIds: ['session-1', 2] }),
    entry({ executionActive: false }),
    entry({ createdAt: null }),
    entry({ lastDelivery: { messageId: 'message-1' } }),
    entry({ afterSeconds: '120' }),
  ]
  for (const value of cases) assert.throws(() => scheduleCatalogEntryOf(value), TypeError)
  assert.throws(() => scheduleCatalogEntriesOf([entry(), null]), TypeError)
  assert.throws(() => scheduleListResultOf({ ...listResult(), items: null }), TypeError)
  assert.throws(() => scheduleDeliveryLimitsOf({ newSessionIntervalSeconds: Number.NaN }), TypeError)
  assert.throws(() => scheduleHistoryPageOf({ ...historyPage(), records: null }), TypeError)
  assert.throws(() => scheduleHistoryPageOf({ ...historyPage(), retention: { days: 30 } }), TypeError)
  assert.throws(() => scheduleHistoryPageOf({ ...historyPage(), earlierRecordsUnavailable: 'no' }), TypeError)
  assert.deepEqual(scheduleCatalogEntryOf(entry()).id, 'schedule-1')
  assert.deepEqual(scheduleHistoryPageOf(historyPage()).records.length, 1)
})

test('createSchedule dispatches the official create request once and returns the detached committed entry', async () => {
  let request: unknown
  let waitSignal: AbortSignal | undefined
  const harness = makeHarness({
    schedule: {
      create: async (input, signal) => {
        request = input
        waitSignal = signal
        return ok(entry())
      },
    },
  })
  const result = await createRootSchedule(harness.deps, {
    title: 'Reminder',
    prompt: 'Ping me',
    timing: { kind: 'after', after_seconds: 120 },
    target: { kind: 'session', sessionId: 'session-1' },
  })
  assert.equal(result.kind, 'committed')
  if (result.kind !== 'committed') throw new Error('unreachable')
  assert.equal(result.value.id, 'schedule-1')
  assert.deepEqual(request, {
    title: 'Reminder',
    prompt: 'Ping me',
    timing: { kind: 'after', after_seconds: 120 },
    target: { kind: 'session', sessionId: 'session-1' },
  })
  assert.ok(waitSignal instanceof AbortSignal)
  assert.equal('signal' in (request as Record<string, unknown>), false)
})

test('editSchedule always dispatches the update arm with expectedUpdatedAt CAS', async () => {
  const requests: unknown[] = []
  const harness = makeHarness({
    schedule: {
      edit: async (request) => {
        requests.push(request)
        return ok(entry({ status: 'paused' }))
      },
    },
  })
  const result = await editRootSchedule(harness.deps, 'schedule-1', {
    patch: { title: 'Renamed', active: false },
    expectedUpdatedAt: null,
  })
  assert.equal(result.kind, 'committed')
  assert.deepEqual(requests, [{
    id: 'schedule-1',
    action: 'update',
    patch: { title: 'Renamed', active: false },
    expectedUpdatedAt: null,
  }])
  assert.equal('delete' in (requests[0] as Record<string, unknown>), false)
})

test('runSchedule returns accepted, not committed, for a real manual-delivery receipt', async () => {
  const requests: unknown[] = []
  const harness = makeHarness({
    schedule: {
      run: async (request) => {
        requests.push(request)
        return ok(entry())
      },
    },
  })
  const result = await runRootSchedule(harness.deps, 'schedule-1')
  assert.equal(result.kind, 'accepted')
  if (result.kind !== 'accepted') throw new Error('unreachable')
  assert.equal(result.value.lastDelivery?.messageId, 'message-1')
  assert.deepEqual(requests, [{ id: 'schedule-1' }])
})

test('write value-level refusals stay rejected and never committed or accepted', async () => {
  for (const code of ['schedule_not_found', 'schedule_conflict'] as const) {
    const harness = makeHarness({
      schedule: { edit: async () => ok({ id: 'schedule-1', code }) },
    })
    const result = await editRootSchedule(harness.deps, 'schedule-1', { patch: { active: false } })
    assert.equal(result.kind, 'rejected')
    assert.equal(result.code, code)
    assert.ok(result.message.length > 0)
  }
  for (const code of ['schedule_not_found', 'schedule_execution_pending'] as const) {
    const harness = makeHarness({
      schedule: { run: async () => ok({ id: 'schedule-1', code }) },
    })
    const result = await runRootSchedule(harness.deps, 'schedule-1')
    assert.equal(result.kind, 'rejected')
    assert.equal(result.code, code)
  }
  const createRefusal = makeHarness({
    schedule: { create: async () => ok({ id: 'schedule-1', code: 'schedule_not_found' }) },
  })
  const created = await createRootSchedule(createRefusal.deps, {
    title: 'Reminder',
    prompt: 'Ping me',
    timing: { kind: 'after', after_seconds: 120 },
  })
  assert.equal(created.kind, 'unknown')
  assert.equal(created.code, 'NATIVE_INVALID_RESPONSE')

  const deletedReceipt = makeHarness({
    schedule: { edit: async () => ok({ id: 'schedule-1', deleted: true }) },
  })
  const edited = await editRootSchedule(deletedReceipt.deps, 'schedule-1', { patch: { active: false } })
  assert.equal(edited.kind, 'unknown')
  assert.equal(edited.code, 'NATIVE_INVALID_RESPONSE')
})

test('write failures classify gateway unavailable, proven refusals and unknown outcomes truthfully', async () => {
  const unsupportedCodes = ['gateway/method-unavailable', 'gateway/invocation-unavailable']
  const rejectedCodes = [
    'schedule/input-invalid',
    'schedule/target-archived',
    'gateway/bad-request',
    'gateway/context-unavailable',
  ]
  const unknownCodes = ['gateway/internal', 'gateway/cancelled', 'gateway/result-invalid', 'schedule/other']
  for (const code of unsupportedCodes) {
    const harness = makeHarness({ schedule: { run: async () => failed(code) } })
    const result = await runRootSchedule(harness.deps, 'schedule-1')
    assert.deepEqual(result, { kind: 'unsupported', code, message: `${code} message` })
  }
  for (const code of rejectedCodes) {
    const harness = makeHarness({ schedule: { edit: async () => failed(code) } })
    const result = await editRootSchedule(harness.deps, 'schedule-1', { patch: { active: false } })
    assert.deepEqual(result, { kind: 'rejected', code, message: `${code} message` })
  }
  for (const code of unknownCodes) {
    const harness = makeHarness({ schedule: { create: async () => failed(code) } })
    const result = await createRootSchedule(harness.deps, {
      title: 'Reminder',
      prompt: 'Ping me',
      timing: { kind: 'after', after_seconds: 120 },
    })
    assert.deepEqual(result, { kind: 'unknown', code, message: `${code} message` })
  }
  const codeless = makeHarness({
    schedule: { run: async () => ({ ok: false, error: { message: 'opaque failure' } } as unknown as RemoteResult<unknown>) },
  })
  const result = await runRootSchedule(codeless.deps, 'schedule-1')
  assert.deepEqual(result, { kind: 'unknown', code: 'NATIVE_SCHEDULE_UNKNOWN', message: 'opaque failure' })
})

test('post-dispatch abort, lifetime abort and official cancellation are unknown and never retried', async () => {
  {
    const gate = Promise.withResolvers<RemoteResult<unknown>>()
    let calls = 0
    const harness = makeHarness({ schedule: { create: () => { calls += 1; return gate.promise } } })
    const abort = new AbortController()
    const pending = createRootSchedule(harness.deps, {
      title: 'Reminder',
      prompt: 'Ping me',
      timing: { kind: 'after', after_seconds: 120 },
      signal: abort.signal,
    })
    assert.equal(calls, 1)
    abort.abort(new Error('caller cancelled'))
    assert.deepEqual(await pending, {
      kind: 'unknown',
      code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
      message: 'The official call was cancelled after it entered the dispatch path.',
    })
    gate.resolve(ok(entry()))
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(calls, 1)
  }
  {
    let calls = 0
    const harness = makeHarness({ schedule: { run: () => { calls += 1; return new Promise(() => {}) } } })
    const pending = runRootSchedule(harness.deps, 'schedule-1')
    assert.equal(calls, 1)
    harness.lifetime.abort(new Error('root closed'))
    const lifetimeResult = await pending
    assert.equal(lifetimeResult.kind, 'unknown')
    assert.equal(lifetimeResult.code, 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH')
    assert.equal(calls, 1)
  }
  {
    const harness = makeHarness({
      schedule: {
        edit: async () => {
          throw Object.assign(new Error('cancelled'), { code: 'gateway/cancelled' })
        },
      },
    })
    const result = await editRootSchedule(harness.deps, 'schedule-1', { patch: { active: false } })
    assert.equal(result.kind, 'unknown')
    assert.equal(result.code, 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH')
  }
})

test('a post-dispatch thrown failure stays unknown and preserves the official code without retrying', async () => {
  let calls = 0
  const harness = makeHarness({
    schedule: {
      create: async () => {
        calls += 1
        throw Object.assign(new Error('gateway unavailable'), { code: 'gateway/context-unavailable' })
      },
    },
  })
  const coded = await createRootSchedule(harness.deps, {
    title: 'Reminder',
    prompt: 'Ping me',
    timing: { kind: 'after', after_seconds: 120 },
  })
  assert.deepEqual(coded, {
    kind: 'unknown',
    code: 'gateway/context-unavailable',
    message: 'gateway unavailable',
  })
  assert.equal(calls, 1)

  const plainHarness = makeHarness({
    schedule: {
      run: async () => { throw new Error('transport closed') },
    },
  })
  const plain = await runRootSchedule(plainHarness.deps, 'schedule-1')
  assert.deepEqual(plain, {
    kind: 'unknown',
    code: 'NATIVE_SCHEDULE_UNKNOWN',
    message: 'transport closed',
  })
})

test('a real settled write receipt stays truthful after its Connection generation is replaced', async () => {
  {
    const gate = Promise.withResolvers<RemoteResult<unknown>>()
    const harness = makeHarness({ schedule: { create: () => gate.promise } })
    const pending = createRootSchedule(harness.deps, {
      title: 'Reminder',
      prompt: 'Ping me',
      timing: { kind: 'after', after_seconds: 120 },
    })
    harness.state.generation = { id: 2 }
    gate.resolve(ok(entry()))
    const result = await pending
    assert.equal(result.kind, 'committed')
    assert.equal(result.kind === 'committed' ? result.value.id : undefined, 'schedule-1')
  }
  {
    const gate = Promise.withResolvers<RemoteResult<unknown>>()
    const harness = makeHarness({ schedule: { edit: () => gate.promise } })
    const pending = editRootSchedule(harness.deps, 'schedule-1', { patch: { active: false } })
    harness.state.generation = { id: 2 }
    gate.resolve(ok(entry({ status: 'paused' })))
    const result = await pending
    assert.equal(result.kind, 'committed')
    assert.equal(result.kind === 'committed' ? result.value.status : undefined, 'paused')
  }
  {
    const gate = Promise.withResolvers<RemoteResult<unknown>>()
    const harness = makeHarness({ schedule: { run: () => gate.promise } })
    const pending = runRootSchedule(harness.deps, 'schedule-1')
    harness.state.generation = { id: 2 }
    gate.resolve(ok(entry()))
    const result = await pending
    assert.equal(result.kind, 'accepted')
    assert.equal(result.kind === 'accepted' ? result.value.id : undefined, 'schedule-1')
  }
})

test('mutating createSchedule input after dispatch cannot alter the dispatched request', async () => {
  const gate = Promise.withResolvers<RemoteResult<unknown>>()
  let captured: unknown
  const harness = makeHarness({
    schedule: {
      create: async (request) => {
        captured = request
        return await gate.promise
      },
    },
  })
  const input = {
    title: 'Weekly',
    prompt: 'Ping',
    timing: {
      kind: 'weekly' as const,
      weekly: { time: '09:00:00.000', time_zone: 'UTC', weekdays: [1, 3] },
    },
    target: { kind: 'new_once' as const, create: { cwd: '/host/workspace', agentPreset: 'standard' } },
  }
  const pending = createRootSchedule(harness.deps, input)
  input.timing.weekly.weekdays.push(5)
  input.timing.weekly.time = '10:00:00.000'
  input.target.create.cwd = '/host/mutated'
  gate.resolve(ok(entry()))
  assert.equal((await pending).kind, 'committed')
  assert.deepEqual(captured, {
    title: 'Weekly',
    prompt: 'Ping',
    timing: { kind: 'weekly', weekly: { time: '09:00:00.000', time_zone: 'UTC', weekdays: [1, 3] } },
    target: { kind: 'new_once', create: { cwd: '/host/workspace', agentPreset: 'standard' } },
  })
  assert.notEqual((captured as { timing: unknown }).timing, input.timing)
})

test('mutating editSchedule patch after dispatch cannot alter the dispatched update', async () => {
  const gate = Promise.withResolvers<RemoteResult<unknown>>()
  let captured: unknown
  const harness = makeHarness({
    schedule: {
      edit: async (request) => {
        captured = request
        return await gate.promise
      },
    },
  })
  const input: {
    patch: { timing: { kind: 'weekly'; weekly: { time: string; time_zone: string; weekdays: number[] } }; active: boolean }
    expectedUpdatedAt: string
  } = {
    patch: {
      timing: { kind: 'weekly', weekly: { time: '09:00:00.000', time_zone: 'UTC', weekdays: [2] } },
      active: false,
    },
    expectedUpdatedAt: '2026-12-25T22:00:00.000Z',
  }
  const pending = editRootSchedule(harness.deps, 'schedule-1', input as NativeScheduleEditInput)
  input.patch.timing.weekly.weekdays.push(4)
  input.patch.timing.weekly.time = '11:00:00.000'
  gate.resolve(ok(entry()))
  assert.equal((await pending).kind, 'committed')
  assert.deepEqual(captured, {
    id: 'schedule-1',
    action: 'update',
    patch: { timing: { kind: 'weekly', weekly: { time: '09:00:00.000', time_zone: 'UTC', weekdays: [2] } }, active: false },
    expectedUpdatedAt: '2026-12-25T22:00:00.000Z',
  })
})

test('malformed write responses stay unknown instead of committed or accepted', async () => {
  const malformed = [null, {}, { id: 'schedule-1' }, entry({ kind: 'unknown' }), entry({ target: null })]
  for (const value of malformed) {
    const createHarness = makeHarness({ schedule: { create: async () => ok(value) } })
    const created = await createRootSchedule(createHarness.deps, {
      title: 'Reminder',
      prompt: 'Ping me',
      timing: { kind: 'after', after_seconds: 120 },
    })
    assert.equal(created.kind, 'unknown')
    assert.equal(created.code, 'NATIVE_INVALID_RESPONSE')

    const editHarness = makeHarness({ schedule: { edit: async () => ok(value) } })
    const edited = await editRootSchedule(editHarness.deps, 'schedule-1', { patch: { active: false } })
    assert.equal(edited.kind, 'unknown')
    assert.equal(edited.code, 'NATIVE_INVALID_RESPONSE')

    const runHarness = makeHarness({ schedule: { run: async () => ok(value) } })
    const ran = await runRootSchedule(runHarness.deps, 'schedule-1')
    assert.equal(ran.kind, 'unknown')
    assert.equal(ran.code, 'NATIVE_INVALID_RESPONSE')
  }
})

test('read caller cancellation after dispatch stays unavailable NATIVE_READ_CANCELLED', async () => {
  const harness = makeHarness({ schedule: { view: async () => ok(entry()) } })
  const original = harness.state.onAwait
  harness.state.onAwait = () => { harness.state.callerAborted = true }
  const result = await readRootSchedule(harness.deps, 'schedule-1')
  harness.state.onAwait = original
  assert.equal(result.kind, 'unavailable')
  assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_READ_CANCELLED')
  assert.equal(harness.calls.released, 1)
})

test('read generation replacement during await settles stale and still releases admission', async () => {
  const harness = makeHarness({ schedule: { catalog: async () => ok([entry()]) } })
  harness.state.onAwait = () => { harness.state.generation = { id: 2 } }
  const result = await readRootScheduleCatalog(harness.deps)
  assert.equal(result.kind, 'stale')
  assert.equal(result.kind === 'stale' ? result.code : undefined, 'NATIVE_GENERATION_STALE')
  assert.equal(harness.calls.released, 1)
})

test('schedule reads keep official refusal business errors rejected', async () => {
  const harness = makeHarness({
    schedule: { list: async () => failed('schedule/input-invalid', 'limit too large') },
  })
  const result = await readRootScheduleList(harness.deps, { limit: 501 })
  assert.deepEqual(result, { kind: 'rejected', code: 'schedule/input-invalid', message: 'limit too large' })
  assert.equal(harness.calls.released, 1)
})

test('schedule reads turn gateway unavailable failures into unsupported', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const harness = makeHarness({ schedule: { view: async () => failed(code) } })
    const result = await readRootSchedule(harness.deps, 'schedule-1')
    assert.equal(result.kind, 'unsupported')
    assert.equal(result.kind === 'unsupported' ? result.code : undefined, code)
    assert.equal(harness.calls.released, 1)
  }
})

test('detached mappers reject non-object and preserve optional-field absence', () => {
  const withoutExtras = scheduleCatalogEntryOf({
    id: 'schedule-1',
    kind: 'at',
    title: 'Reminder',
    prompt: 'Ping me',
    scheduledAt: '2026-12-26T02:00:00.000Z',
    target: { kind: 'session', sessionId: 'session-1' },
    involvedSessionIds: ['session-1'],
    status: 'ended',
  })
  assert.equal('createdAt' in withoutExtras, false)
  assert.equal('updatedAt' in withoutExtras, false)
  assert.equal('executionActive' in withoutExtras, false)
  assert.equal('deliveryFloorEndsAt' in withoutExtras, false)
  assert.equal('lastDelivery' in withoutExtras, false)
  assert.throws(() => scheduleCatalogEntryOf('not an object'), TypeError)
  const withoutNext = scheduleHistoryPageOf(historyPage())
  assert.equal('nextBefore' in withoutNext, false)
})

test('schedule create forwards the exact workspaceId in the detached target DTO', async () => {
  const gate = Promise.withResolvers<RemoteResult<unknown>>()
  let captured: unknown
  const harness = makeHarness({
    schedule: {
      create: async (request) => {
        captured = request
        return await gate.promise
      },
    },
  })
  const input = {
    title: 'Workspace task',
    prompt: 'Ping',
    timing: { kind: 'daily' as const, daily: { time: '09:00:00', time_zone: 'UTC' } },
    target: { kind: 'new' as const, create: { workspaceId: 'workspace-7', agentPreset: 'minimal' } },
  }
  const pending = createRootSchedule(harness.deps, input)
  input.target.create.workspaceId = 'mutated'
  gate.resolve(ok(entry({ target: { kind: 'new', create: { workspaceId: 'workspace-7', agentPreset: 'minimal' } } })))
  assert.equal((await pending).kind, 'committed')
  assert.deepEqual(captured, {
    title: 'Workspace task',
    prompt: 'Ping',
    timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } },
    target: { kind: 'new', create: { workspaceId: 'workspace-7', agentPreset: 'minimal' } },
  })
})

test('schedule reads preserve the official workspaceId in a detached target DTO', async () => {
  const raw = entry({
    target: { kind: 'new_once', sessionId: 'session-2', create: { workspaceId: 'workspace-7' } },
  })
  const harness = makeHarness({
    schedule: { view: async () => ok(raw) },
  })
  const result = await readRootSchedule(harness.deps, 'schedule-1')
  assert.equal(result.kind, 'ok')
  if (result.kind !== 'ok') throw new Error('unreachable')
  assert.deepEqual(result.value.target, {
    kind: 'new_once',
    sessionId: 'session-2',
    create: { workspaceId: 'workspace-7' },
  })
  ;(raw.target as { create: { workspaceId?: string } }).create.workspaceId = 'mutated'
  assert.equal((result.value.target as { create?: { workspaceId?: string } }).create?.workspaceId, 'workspace-7')
})
