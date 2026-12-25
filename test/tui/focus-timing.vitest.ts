/**
 * The live Focus timer: user-blocked waits (approval/question) are excluded
 * from the active duration, every other phase keeps accumulating, and a
 * completed turn freezes its live value.
 * @module @xmoon76/dsh-pi-tui/focus-timing.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { FocusTimingStore } from '../../src/tui/transcript/focus-timing.ts'
import type { TurnActivity } from '../../src/transcript.ts'

/** A minimal mutable activity; the timer only reads start/end/completed. The
 * cast is identity-preserving, so the store's WeakMap sees ONE object. */
interface FakeActivity {
  startedAt?: number
  endedAt?: number
  completed: boolean
}

function make(startedAt?: number): FakeActivity {
  return { startedAt, completed: false }
}

function asActivity(activity: FakeActivity): TurnActivity {
  return activity as unknown as TurnActivity
}

test('approval and question waits freeze the active timer; resumes and completion count only working time', () => {
  const store = new FocusTimingStore()
  const activity = make(0)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 9_000), 9_000)
  store.observe(asActivity(activity), 'waiting-approval', 10_000)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-approval', 20_000), 10_000)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-approval', 39_000), 10_000)
  store.observe(asActivity(activity), 'working', 40_000)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 45_000), 15_000)
  store.observe(asActivity(activity), 'waiting-question', 46_000)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-question', 60_000), 16_000)
  store.observe(asActivity(activity), 'working', 70_000)
  activity.completed = true
  activity.endedAt = 75_000
  assert.equal(store.activeMillis(asActivity(activity), 'idle', 100_000), 21_000)
})

test('idle gaps and compaction phases keep accumulating (only user waits freeze)', () => {
  const store = new FocusTimingStore()
  const activity = make(0)
  store.observe(asActivity(activity), 'working', 5_000)
  store.observe(asActivity(activity), 'idle', 7_000)
  store.observe(asActivity(activity), 'compacting', 9_000)
  store.observe(asActivity(activity), 'applying-compaction', 11_000)
  assert.equal(store.activeMillis(asActivity(activity), 'idle', 20_000), 20_000, 'non-user gaps still count')
})

test('a completed turn freezes its live value instead of the wall elapsed', () => {
  const store = new FocusTimingStore()
  const activity = make(0)
  store.observe(asActivity(activity), 'working', 10_000)
  store.observe(asActivity(activity), 'waiting-approval', 10_000)
  // The turn finishes while the approval is open: the 30s wait is excluded.
  activity.completed = true
  activity.endedAt = 40_000
  assert.equal(store.activeMillis(asActivity(activity), 'idle', 100_000), 10_000)
})

test('a completed historical turn without live state uses the event elapsed fallback', () => {
  const store = new FocusTimingStore()
  const historical = { startedAt: 1_000, endedAt: 35_000, completed: true }
  assert.equal(store.activeMillis(asActivity(historical), 'idle', 999_999), 34_000)
})

test('a new turn never inherits the previous turn pause', () => {
  const store = new FocusTimingStore()
  const first = make(0)
  store.observe(asActivity(first), 'working', 5_000)
  store.observe(asActivity(first), 'waiting-approval', 5_000)
  // The first turn's wait resolves; the second turn starts much later.
  store.observe(asActivity(first), 'working', 6_000)
  const second = make(40_000)
  assert.equal(store.activeMillis(asActivity(second), 'working', 45_000), 5_000, 'the new turn counts its own active span from its start')
})

test('a missing startedAt never fabricates a 0s timer', () => {
  const store = new FocusTimingStore()
  const activity = asActivity(make(undefined))
  assert.equal(store.activeMillis(activity, 'working', 50_000), undefined)
  assert.equal(store.activeMillis(activity, 'waiting-approval', 55_000), undefined)
})

test('a cold attachment during a user wait stays unknown through resume and a later wait', () => {
  const store = new FocusTimingStore()
  const activity = make(0)
  // Attach while already waiting with no boundary → unknown.
  store.observe(asActivity(activity), 'waiting-approval', 10_000)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-approval', 12_000), undefined)
  // Resume, work 5s, then a second wait: the pre-attach span is still
  // unknowable, so the accumulated value must not become "known".
  store.observe(asActivity(activity), 'working', 12_000)
  store.observe(asActivity(activity), 'waiting-question', 17_000)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-question', 30_000), undefined, 'the unknown baseline must not be materialized as a number')
  store.observe(asActivity(activity), 'working', 30_000)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 35_000), undefined)
})

test('resetSessionScope drops the previous session phase and pause windows', () => {
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 1_000) // session A: pause window open
  store.resetSessionScope()
  // Session B: a live turn first seen while working must not subtract the
  // previous session's wait.
  assert.equal(store.activeMillis(asActivity(make(0)), 'working', 5_000), 5_000)
})

test('a registered live activity freezes across a phase change without being re-observed', () => {
  // The presentation window can move away from the live turn (history
  // browsing): once its segment exists, the phase transition must advance it
  // directly instead of waiting for another observe().
  const store = new FocusTimingStore()
  const activity = make(0)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 10_000), 10_000)
  // No observe() for the live activity during the whole wait.
  store.notePhase('waiting-approval', 10_000)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-approval', 30_000), 10_000, 'the off-window wait must not count')
  store.notePhase('working', 30_000)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 35_000), 15_000)
})

test('resetSessionScope also drops the registered live activities', () => {
  const store = new FocusTimingStore()
  const activity = make(0)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 10_000), 10_000)
  store.resetSessionScope()
  // The old session's activity is no longer phase-tracked: a later wait must
  // not freeze it (a switched-in session never displays it anyway).
  store.notePhase('waiting-approval', 20_000)
  assert.equal(store.activeMillis(asActivity(activity), 'working', 40_000), 40_000)
})

test('a completed turn first published after it ended still freezes from live pause windows', () => {
  // t=0 start, t=10 pause, t=20 resume, t=24 end, published only later.
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 10_000)
  store.notePhase('working', 20_000)
  const activity = make(0)
  activity.completed = true
  activity.endedAt = 24_000
  assert.equal(store.activeMillis(asActivity(activity), 'idle', 100_000), 14_000, '24s wall - 10s wait = 14s')
})

test('a live turn first observed during a pause counts up to the recorded pause boundary', () => {
  // The approval opens BEFORE the delayed transcript repaint publishes the
  // activity: the store has seen working → waiting-approval, so the pause
  // boundary is known even though the activity is new (review P1).
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 8_000)
  const activity = make(0)
  assert.equal(store.activeMillis(asActivity(activity), 'waiting-approval', 30_000), 8_000, 'the pre-wait span survives')
})

test('the pause boundary never counts a turn that started after the pause opened', () => {
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 8_000)
  const late = make(10_000)
  assert.equal(store.activeMillis(asActivity(late), 'waiting-approval', 30_000), 0)
})

test('a turn that starts after a resolved pause window subtracts nothing', () => {
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 10_000)
  store.notePhase('working', 20_000)
  const late = make(21_000)
  assert.equal(store.activeMillis(asActivity(late), 'working', 25_000), 4_000)
})

test('repeated pauses inside the publication gap are all subtracted', () => {
  // Multiple short waits (e.g. an already-aborted prompt resolving
  // synchronously) can open and close before the activity map publishes.
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 10_000)
  store.notePhase('working', 12_000)
  store.notePhase('waiting-question', 14_000)
  store.notePhase('working', 16_000)
  const activity = make(0)
  // Active: 0-10 + 12-14 + 16-20 = 16s of the 20s wall time.
  assert.equal(store.activeMillis(asActivity(activity), 'working', 20_000), 16_000)
})

test('a publication pass seeds all delayed activities from the same retained wait window before clearing it', () => {
  const store = new FocusTimingStore()
  store.notePhase('working', 0)
  store.notePhase('waiting-approval', 10_000)
  const first = make(0)
  const second = make(0)
  for (const activity of [first, second]) {
    assert.equal(store.activeMillis(asActivity(activity), 'waiting-approval', 15_000), 10_000)
  }
  store.notePhase('working', 20_000)
  const lateFirst = make(0)
  const lateSecond = make(0)
  for (const activity of [lateFirst, lateSecond]) {
    assert.equal(store.activeMillis(asActivity(activity), 'working', 25_000), 15_000)
  }
  store.clearPauseWindows()
  for (const activity of [first, second, lateFirst, lateSecond]) {
    assert.equal(store.activeMillis(asActivity(activity), 'working', 30_000), 20_000,
      'clearing publication windows cannot discard the seeded activity duration')
  }
  const replay = { startedAt: 0, endedAt: 30_000, completed: true }
  assert.equal(store.activeMillis(asActivity(replay), 'idle', 40_000), 30_000,
    'historical activity without live evidence uses its actual event elapsed')
})

test('clearPauseWindows keeps the open pause boundary for an activity first observed during the wait', () => {
  const store = new FocusTimingStore()
  const live = make(0)
  assert.equal(store.activeMillis(asActivity(live), 'working', 10_000), 10_000)
  store.observe(asActivity(live), 'waiting-approval', 10_000)
  store.clearPauseWindows()

  const rehydrated = make(0)
  assert.equal(store.activeMillis(asActivity(rehydrated), 'waiting-approval', 15_000), 10_000,
    'the still-open pause keeps the pre-wait active baseline')
  store.observe(asActivity(rehydrated), 'working', 25_000)
  assert.equal(store.activeMillis(asActivity(rehydrated), 'working', 30_000), 15_000,
    'the resumed activity keeps accumulating after the wait')
})

test('clearPauseWindows keeps the open wait window for an activity first observed after resume', () => {
  const store = new FocusTimingStore()
  const live = make(0)
  assert.equal(store.activeMillis(asActivity(live), 'working', 10_000), 10_000)
  store.observe(asActivity(live), 'waiting-approval', 10_000)
  store.clearPauseWindows()

  store.notePhase('working', 30_000)
  const rehydrated = make(0)
  assert.equal(store.activeMillis(asActivity(rehydrated), 'working', 35_000), 15_000,
    '35s wall minus the 20s wait, even when the replacement activity appears after resume')
})

test('two FocusTimingStore instances isolate their phase timeline and live registry', () => {
  // Two independent surfaces (the process slot still allows only one live
  // TuiApp). Each store owns its own phase, pause windows and live registry,
  // so one surface's wait and session reset must never move the other's timer.
  const a = new FocusTimingStore()
  const b = new FocusTimingStore()
  const activityA = asActivity(make(0))
  const activityB = asActivity(make(0))
  // Seed both stores from the same working phase at the same instant.
  assert.equal(a.activeMillis(activityA, 'working', 1_000), 1_000)
  assert.equal(b.activeMillis(activityB, 'working', 1_000), 1_000)
  // A waits on the user while B keeps running: only A freezes.
  a.notePhase('waiting-question', 2_000)
  assert.equal(a.activeMillis(activityA, 'waiting-question', 5_000), 2_000, 'A freezes at the question boundary')
  assert.equal(b.activeMillis(activityB, 'working', 5_000), 5_000, 'B keeps accumulating its own active span')
  // B now holds its OWN live wait history — an open pause window and a
  // registered live activity — before A switches sessions. B is never
  // re-observed in between, so a reset that leaked into B cannot re-seed it.
  b.notePhase('waiting-approval', 6_500)
  a.resetSessionScope()
  // B resumes from ITS OWN 6_500 boundary and closes ITS retained window.
  b.notePhase('working', 10_000)
  // The registered activity proves B's live registry survived A's reset ...
  assert.equal(b.activeMillis(activityB, 'working', 11_000), 7_500, 'B resumed from its own boundary after the reset on A')
  // ... and a late-published B activity proves B's phase/windows survived:
  // it still subtracts B's own 6_500 → 10_000 wait (11s wall − 3.5s wait).
  assert.equal(b.activeMillis(asActivity(make(0)), 'working', 11_000), 7_500, 'the late B activity inherits B own retained wait')
  // Non-vacuity: A's reset really dropped A's own retained pause window.
  assert.equal(a.activeMillis(asActivity(make(0)), 'working', 11_000), 11_000)
})
