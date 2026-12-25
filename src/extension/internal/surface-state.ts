/**
 * The SurfaceStateStore (M2): immutable, selector-aware surface/session/
 * activity snapshots with batched delivery. TuiApp's setters write into the
 * store; outlets subscribe to the slices they render and rebuild only when
 * their slice actually changes.
 *
 * Contract (plan §7):
 * - snapshots are deeply readonly/frozen;
 * - selectors pick a slice; subscribers fire only when the slice CHANGES
 *   (identity-compared against the last delivered value);
 * - delivery is batched on a microtask (N state writes in one tick → one
 *   notification per subscriber + one render request);
 * - secrets/credentials/raw Context/live Agent never enter a snapshot;
 * - a stale surface generation's late write is dropped by the caller (the
 *   host guards writes with the generation check).
 * @module @xmoon76/dsh-pi-tui/extension/surface-state
 */

import type { ActivitySnapshot, SessionSnapshot, SurfaceSnapshot, SurfaceStateValues } from '../public-types.ts'

/** Mutable builder inputs; the store freezes every published snapshot. */
export interface SurfaceStateInputs {
  surface: SurfaceSnapshot
  session: SessionSnapshot
  activity: ActivitySnapshot
}

/** Batched notification sink (the SurfaceHost wires the active screen). */
export interface StateNotifySink {
  /** Request one render of the active screen (coalesced by the batcher). */
  requestRender(): void
}

/** A subscription disposer; idempotent. */
export type StateDisposable = () => void

/** One slice subscription: fires when the selected slice changes. */
export interface StateSelector<T> {
  /** The slice to watch; may return a fresh object each call — the store
   * compares it against the LAST DELIVERED value (identity), so selectors
   * that derive new objects must memoize or use stable slices. */
  select(state: SurfaceStateValues): T
  /** Called with the new slice when it differs from the last delivered. */
  notify(value: T): void
}

/** Shallow field equality for one slice (all fields are primitives or
 * short readonly lists; identity is enough for the lists). */
function shallowEqual<T extends object>(next: T, current: T): boolean {
  const nextKeys = Object.keys(next) as (keyof T)[]
  for (const key of nextKeys) {
    if ((next as Record<keyof T, unknown>)[key] !== (current as Record<keyof T, unknown>)[key]) return false
  }
  return true
}

/**
 * Freeze one session slice at the PUBLICATION boundary (M3-5 PR1): the nested
 * `displaySubject` snapshot added by M3-5 PR1 is part of the public "deeply
 * frozen snapshots" contract, so it must be frozen too — a plugin must not be
 * able to mutate the object the store (and every later subscriber, including
 * the first-party builtins) keeps holding.
 *
 * The store also replaces a slice only when a field CHANGED, and `shallowEqual`
 * compares the nested object by reference. A republished, content-equal
 * `displaySubject` therefore reuses the CURRENT nested object (already frozen),
 * so an identical publish neither breaks the slice identity nor notifies.
 * @param next - the incoming session slice.
 * @param current - the published session slice.
 * @returns the frozen session slice to publish.
 */
function publishSession(
  next: SurfaceStateValues['session'],
  current: SurfaceStateValues['session'],
): SurfaceStateValues['session'] {
  const subject = next.displaySubject
  if (subject === undefined) return Object.freeze({ ...next })
  const frozen = current.displaySubject !== undefined && sameDisplaySubject(subject, current.displaySubject)
    ? current.displaySubject
    : Object.freeze({ ...subject })
  return Object.freeze({ ...next, displaySubject: frozen })
}

/**
 * Whether two display-subject snapshots carry the SAME facts.
 *
 * Both optional shapes are encoded by OMISSION — an unavailable model /
 * permission / branch and a hidden todo summary all read as an ABSENT key — so
 * the comparison must cover the UNION of the two key sets. A next-only key walk
 * (`shallowEqual`) would treat that legal CLEAR as "unchanged", keep the stale
 * facts and skip the notification.
 */
function sameDisplaySubject(
  next: NonNullable<SurfaceStateValues['session']['displaySubject']>,
  current: NonNullable<SurfaceStateValues['session']['displaySubject']>,
): boolean {
  const left = next as unknown as Record<string, unknown>
  const right = current as unknown as Record<string, unknown>
  const keys = new Set<string>([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    if (left[key] !== right[key]) return false
  }
  return true
}

/** The immutable surface state store. */
export class SurfaceStateStore {
  private values: SurfaceStateValues
  /** Subscription → last delivered slice (identity comparison). */
  private readonly lastDelivered = new Map<StateSelector<unknown>, unknown>()
  private readonly subscribers = new Set<StateSelector<unknown>>()
  private readonly sink: StateNotifySink
  private scheduled = false

  constructor(sink: StateNotifySink) {
    this.sink = sink
    // Initial snapshots: a surface always exists (the store is created by
    // the host when the surface attaches); session/activity start empty.
    // The OUTER state object is frozen too (P2-1: the public contract is
    // "deeply frozen snapshots" — `store.get()` itself must be immutable,
    // not just its slices).
    this.values = Object.freeze({
      surface: Object.freeze({
        surfaceId: '',
        generation: 0,
        width: 0,
        height: 0,
        fullscreen: false,
        focusedSeat: 'none',
        themeId: 'dark',
        themeRevision: 0,
      }),
      session: Object.freeze({
        workspaceRoot: '',
        cwd: '',
        planMode: false,
        busy: false,
        viewerMode: false,
        turns: 0,
        steps: 0,
      }),
      activity: Object.freeze({
        working: false,
        queuedCount: 0,
        taskCount: 0,
        childAgentCount: 0,
        todoCount: 0,
      }),
    })
  }

  /** The current immutable snapshot values (never mutate them). */
  get(): SurfaceStateValues {
    return this.values
  }

  /** Replace one or more slices. Every published snapshot is deep-frozen —
   * the OUTER state object as well as each slice (P2-1); a slice whose
   * fields are ALL unchanged is a no-op (the old frozen object stays
   * current, so subscribers comparing identities see no change). */
  set(next: Partial<SurfaceStateInputs>): void {
    let changed = false
    const merged = { ...this.values }
    if (next.surface !== undefined && !shallowEqual(next.surface, this.values.surface)) {
      merged.surface = Object.freeze({ ...next.surface })
      changed = true
    }
    if (next.session !== undefined) {
      const session = publishSession(next.session, this.values.session)
      if (!shallowEqual(session, this.values.session)) {
        merged.session = session
        changed = true
      }
    }
    if (next.activity !== undefined && !shallowEqual(next.activity, this.values.activity)) {
      merged.activity = Object.freeze({ ...next.activity })
      changed = true
    }
    if (!changed) return
    this.values = Object.freeze(merged)
    this.schedule()
  }

  /** Subscribe to a slice. The FIRST notification is synchronous with the
   * current slice (outlets render immediately); later ones are batched on a
   * microtask and fire only when the slice changed since the last delivery. */
  subscribe<T>(selector: StateSelector<T>): StateDisposable {
    const wrapped = selector as StateSelector<unknown>
    this.subscribers.add(wrapped)
    try {
      const initial = wrapped.select(this.values)
      this.lastDelivered.set(wrapped, initial)
      wrapped.notify(initial)
    } catch (error) {
      // A failed synchronous initial delivery must not leave a live
      // subscription behind: the caller sees the error and no later state
      // change can re-invoke the rejected listener.
      this.subscribers.delete(wrapped)
      this.lastDelivered.delete(wrapped)
      throw error
    }
    return () => {
      this.subscribers.delete(wrapped)
      this.lastDelivered.delete(wrapped)
    }
  }

  /** Drop every subscription (surface dispose). */
  clearSubscribers(): void {
    this.subscribers.clear()
    this.lastDelivered.clear()
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      const values = this.values
      let anyChanged = false
      for (const subscriber of [...this.subscribers]) {
        const next = subscriber.select(values)
        const last = this.lastDelivered.get(subscriber)
        if (next === last) continue
        this.lastDelivered.set(subscriber, next)
        // The delivered slice changed even if its callback throws. The
        // service bridge reports the failure through the health ledger
        // before rethrowing; the store isolates it here so one listener can
        // never starve the rest of the batch or skip the repaint below.
        anyChanged = true
        try {
          subscriber.notify(next)
        } catch {
          // Per-subscriber error isolation (the health record is owned by
          // the listener boundary that supplied the callback).
        }
      }
      if (anyChanged) this.sink.requestRender()
    })
  }
}
