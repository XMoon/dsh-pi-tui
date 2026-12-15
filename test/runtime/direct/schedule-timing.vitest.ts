/**
 * S5-PR4 L5/F5: the official Host Schedule timer and wall-clock rules, driven
 * by an INJECTED clock.
 *
 * This follows the official DSH Schedule test layout (`packages/schedule/
 * schedule/tests/{harness,runtime,delivery,daily}.spec.ts`): a REAL
 * `ScheduleService` over the REAL storage domain, an explicit Session
 * resolver/agent fixture and a `session/flush` listener — never a fake
 * Schedule. Time is advanced with the same `vi.useFakeTimers`
 * facility used by the upstream suite, so the due occurrence, the delivery floor and the daylight-saving
 * wall-clock rules are evaluated at exact instants instead of waiting 60
 * real seconds.
 *
 * @module @xmoon76/dsh-pi-tui/schedule-timing.test
 */

import assert from 'node:assert/strict'
import { MemorySessionDataService, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import type { ScheduleCatalogEntry, ScheduleService as ScheduleServiceType } from '@deepseek-ai/dsh-schedule'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

const SESSION = SessionId('timing-session')

interface TimingHarness {
  readonly service: ScheduleServiceType
  readonly followups: Array<{ readonly source?: { readonly kind?: string } }>
  readonly flushes: { count: number }
  dispose(): Promise<void>
}

/** Build the narrow real-Schedule harness over one storage root. */
async function mountTimingHarness(root: string, storageName: string): Promise<TimingHarness> {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: join(root, storageName) })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await ctx.plugin(MemorySessionDataService)

    await createLiveSession(ctx, { id: SESSION })
    const followups: Array<{ readonly source?: { readonly kind?: string } }> = []
    const agent = {
      id: SESSION,
      session: ctx.sessions.get(SESSION),
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [], remove: () => {} },
      followup(message: { readonly source?: { readonly kind?: string } }) { followups.push(message) },
      whenIdle: async () => {},
    }
    // The official harness substitutes exactly these two Host boundaries: the
    // Session resolver and the persistence acknowledgment listener. Storage, the
    // Schedule domain, its serialized queue and its timer are REAL.
    // The official runtime runs its delivery drive inside the Agent registry's
    // initiator scope; only that scope wrapper and the live-Agent lookup are
    // substituted (the upstream harness supplies the real registry instead).
    ctx.provide('agents', {
      get: () => undefined,
      withoutInitiator: <T>(operation: () => Promise<T>): Promise<T> => operation(),
    })
    ctx.provide('sessionController', {
      resolveAgent: async (sessionId: unknown) => {
        if (String(sessionId) !== String(SESSION)) return { error: new Error('missing Session') }
        return { agent }
      },
    })
    ctx.provide('sessionPersistence', {
      stat: async () => ({ header: { id: SESSION, delegationDepth: 0 } }),
    })
    const flushes = { count: 0 }
    ctx.on('session/flush', async () => { flushes.count += 1 })

    await ctx.plugin(ScheduleService, {})
    return {
      service: ctx.schedule as unknown as ScheduleServiceType,
      followups,
      flushes,
      dispose: async () => { await ctx.fiber.dispose() },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/**
 * Advance the injected clock and let the REAL asynchronous chain it unblocks
 * run: the serialized FIFO, the JSON-backed storage domain and the flush pass
 * are real I/O, so the drain yields real macrotasks (not a timed wait).
 */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

/** The harness facts a settle failure reports, so the failure names what it saw. */
function deliveryFacts(harness: TimingHarness): string {
  return `followups=${harness.followups.length} flushes=${harness.flushes.count}`
}

/**
 * Drive the injected clock's zero-delay timers and the REAL asynchronous chain
 * until `probe` observes the authoritative fact.
 *
 * The budget is REAL elapsed time, never a count of macrotask turns. What the
 * chain still owes is durable storage I/O — the JSON backend writes a temp
 * document, fsyncs it, renames it and fsyncs the directory — so the wall clock
 * is the resource that varies, and a turn count silently converts into an
 * ever-smaller wall-clock window as the loop spins faster or the disk stalls.
 * (A measured probe: delaying each fsync by 400 ms stretches the receipt commit
 * from ~40 ms to ~830 ms, i.e. past any few-hundred-turn budget.) `Date` is the
 * injected clock here, so the deadline reads the real monotonic clock instead.
 * Ten seconds is roughly twelve times that slowest measured commit and still
 * bounds a genuine hang instead of hanging the lane.
 */
async function drainUntil(
  probe: () => Promise<boolean> | boolean,
  label: string,
  describe: () => string = () => '',
  deadlineMs = 10_000,
): Promise<void> {
  const started = performance.now()
  for (;;) {
    // Zero-delay timers scheduled by the async chain belong to the same
    // injected clock: run them between the real macrotask yields.
    vi.advanceTimersByTime(0)
    if (await probe()) return
    if (performance.now() - started >= deadlineMs) {
      const state = describe()
      throw new Error(`${label} did not settle within ${deadlineMs}ms${state === '' ? '' : ` (${state})`}`)
    }
    await new Promise(resolve => setImmediate(resolve))
  }
}

function enableClock(instant: string): void {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date(instant))
}

test('the official Host timer fires a due `after` occurrence at its exact instant', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('schedule-timing-after')
  enableClock('2026-09-16T00:00:00.000Z')
  life.defer(() => { vi.useRealTimers() })
  const harness = await mountTimingHarness(root, 'storages')
  life.defer(() => harness.dispose())

  const created = await harness.service.remoteCreate({
    title: 'timing after',
    prompt: 'Timing prompt',
    timing: { kind: 'after', after_seconds: 60 },
    target: { kind: 'session', sessionId: SESSION },
  })
  assert.equal(created.scheduledAt, '2026-09-16T00:01:00.000Z')

  await advance(59_000)
  assert.equal(harness.followups.length, 0, 'nothing is delivered before the committed instant')
  vi.advanceTimersByTime(1_000)
  await drainUntil(() => harness.followups.length === 1, 'the due occurrence delivery', () => deliveryFacts(harness))
  assert.equal(harness.followups[0]?.source?.kind, 'schedule', 'the delivered message keeps the schedule source')
  assert.equal(harness.flushes.count >= 1, true, 'the delivery was acknowledged through Session persistence')

  await drainUntil(async () => (await harness.service.view({ id: created.id }) as ScheduleCatalogEntry).lastDelivery !== undefined,
    'the durable receipt commit', () => deliveryFacts(harness))
  const view = await harness.service.view({ id: created.id }) as ScheduleCatalogEntry
  assert.ok(view.lastDelivery !== undefined)
  assert.equal(view.lastDelivery?.scheduledAt, '2026-09-16T00:01:00.000Z')
  assert.equal(view.status, 'ended', 'a one-shot becomes ended after its delivery')

  // A second drive never re-delivers the consumed occurrence.
  await advance(86_400_000)
  assert.equal(harness.followups.length, 1)
})

test('a recurring wall-clock rule follows the official daylight-saving semantics', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('schedule-timing-dst')

  // Spring forward (America/New_York, 2026-03-08 02:00 -> 03:00): the 02:30 wall
  // clock does not exist and the official rule SKIPS that date.
  // 2026-03-07 19:00 EST: the next 02:30 wall clock is the gap day.
  life.defer(() => { vi.useRealTimers() })
  enableClock('2026-03-08T00:00:00.000Z')
  const spring = await mountTimingHarness(root, 'storages-spring')
  try {
    const created = await spring.service.remoteCreate({
      title: 'dst gap',
      prompt: 'DST prompt',
      timing: { kind: 'daily', daily: { time: '02:30:00', time_zone: 'America/New_York' } },
      target: { kind: 'session', sessionId: SESSION },
    })
    assert.equal(created.kind, 'daily')
    assert.equal((created as Extract<ScheduleCatalogEntry, { kind: 'daily' }>).scheduledAt, '2026-03-09T06:30:00.000Z',
      'the nonexistent 2026-03-08 02:30 wall clock is skipped to 2026-03-09 02:30 EDT')
  } finally {
    await spring.dispose()
  }

  // Fall back (2026-11-01 02:00 -> 01:00): the 01:30 wall clock happens twice and
  // the official rule uses the EARLIER instant (EDT, -04:00).
  // 2026-10-31 20:00 EDT: the next 01:30 wall clock is the ambiguous one.
  vi.setSystemTime(new Date('2026-11-01T00:00:00.000Z'))
  const fall = await mountTimingHarness(root, 'storages-fall')
  life.defer(() => fall.dispose())
  const created = await fall.service.remoteCreate({
    title: 'dst overlap',
    prompt: 'DST prompt',
    timing: { kind: 'daily', daily: { time: '01:30:00', time_zone: 'America/New_York' } },
    target: { kind: 'session', sessionId: SESSION },
  })
  assert.equal((created as Extract<ScheduleCatalogEntry, { kind: 'daily' }>).scheduledAt, '2026-11-01T05:30:00.000Z',
    'the ambiguous 2026-11-01 01:30 wall clock resolves to the earlier EDT instant')

  // The due occurrence fires at the committed instant and re-arms for the next
  // local day at the same wall clock.
  vi.advanceTimersByTime(6 * 60 * 60 * 1000)
  await drainUntil(() => fall.followups.length === 1, 'the DST occurrence delivery', () => deliveryFacts(fall))
  await drainUntil(async () => (await fall.service.view({ id: created.id }) as Extract<ScheduleCatalogEntry, { kind: 'daily' }>).scheduledAt === '2026-11-02T06:30:00.000Z',
    'the re-armed next occurrence', () => deliveryFacts(fall))
  const next = await fall.service.view({ id: created.id }) as ScheduleCatalogEntry
  assert.equal((next as Extract<ScheduleCatalogEntry, { kind: 'daily' }>).scheduledAt, '2026-11-02T06:30:00.000Z',
    'the repeatable task moves to 2026-11-02 01:30 EST')
})

test('the durable task store survives a Host restart and keeps its occurrence', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('schedule-timing-restart')
  enableClock('2026-09-16T00:00:00.000Z')
  life.defer(() => { vi.useRealTimers() })
  const first = await mountTimingHarness(root, 'storages')
  const created = await first.service.remoteCreate({
    title: 'restart task',
    prompt: 'Restart prompt',
    timing: { kind: 'after', after_seconds: 3600 },
    target: { kind: 'session', sessionId: SESSION },
  }).finally(() => first.dispose())

  vi.setSystemTime(new Date('2026-09-16T00:30:00.000Z'))
  const second = await mountTimingHarness(root, 'storages')
  life.defer(() => second.dispose())
  const restored = (await second.service.catalog()).find(entry => entry.id === created.id)
  assert.ok(restored !== undefined, 'the restarted Host re-opened the durable task store')
  assert.equal((restored as Extract<ScheduleCatalogEntry, { kind: 'after' }>).scheduledAt, '2026-09-16T01:00:00.000Z')
  vi.advanceTimersByTime(30 * 60 * 1000)
  await drainUntil(() => second.followups.length === 1, 'the restarted delivery', () => deliveryFacts(second))
})
