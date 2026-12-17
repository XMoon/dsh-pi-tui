/**
 * Skill catalog refresh coordinator: the single owner of post-mount surface
 * catalog refreshes for the live Session. Every refresh is an explicit
 * REQUEST (the caller names the target — the coordinator never guesses from
 * mutable runner state); each request supersedes the previous one (abort +
 * epoch), and only the latest epoch may commit, so a stale or superseded
 * reload result can never overwrite a newer catalog.
 *
 * Lifecycle rules:
 * - a TARGET CHANGE (different session generation/owner) enters the
 *   revalidating transition FIRST: scoped previews clear and the old skill
 *   wrappers become revalidating transition commands;
 * - a read failure keeps the transition commands and reports `failed` (a
 *   same-target reload retains the last-good catalog);
 * - cancellation is debug-only, never clears a newer installed catalog;
 * - commit happens in one synchronous `installSnapshot` call.
 *
 * The coordinator never imports the runner or the command surface; every
 * dependency arrives as an injected hook.
 *
 * Also exports {@link CoalescingRefreshGate}: the deterministic, timer-free
 * coalescer for invalidation notifications (`skills/change`).
 * @module @xmoon76/dsh-pi-tui/app/command/catalog-refresh
 */

// The refresh target is the OPAQUE catalog-read target the caller pins (the
// Remote command source keyed by the exact session id). Keeping it structural
// here lets the coordinator stay branch-neutral without widening to a Host
// type.
export type CatalogReadTarget = object
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { SupersededReadError } from '../../runtime/read-error.ts'
import type { SurfaceCatalogSnapshot } from '../../domain/catalog/surface.ts'

/** The source that issued one live-session refresh request (diagnostics). */
export type CatalogRefreshSource = 'live-session' | 'preset' | 'reload' | 'invalidation'

/** The live-session refresh target. The key is the owning session generation. */
export type CatalogRefreshTarget = {
  readonly kind: 'agent'
  readonly key: number
}

/** One explicit refresh request. */
export interface CatalogRefreshRequest {
  readonly source: CatalogRefreshSource
  readonly target: CatalogRefreshTarget
  /** The opaque live read target (the Remote command-source target object). */
  readonly agent: CatalogReadTarget
}

/** The settled outcome of one refresh request. */
export type CatalogRefreshOutcome =
  | { readonly kind: 'applied'; readonly snapshot: SurfaceCatalogSnapshot; readonly notice?: string }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'superseded' }

/** The surface hooks the coordinator drives (wired by the runner). */
export interface CatalogRefreshHooks {
  /** Read one live session's effective catalog (agent target). */
  readAgent(agent: CatalogReadTarget, signal: AbortSignal): Promise<SurfaceCatalogSnapshot>
  /** Whether the READ TARGET's transport/ownership identity is still live
   *  (the §2.2/§16 final atomic-install fence): `captureTargetIdentity` is
   *  taken at admission and `isTargetCurrent(identity)` is re-checked
   *  immediately before installSnapshot, so a same-id binding rollover in the
   *  gap between the providers' settle and the synchronous install cannot
   *  commit the retired read. Absent = there is no transport identity to fence. */
  captureTargetIdentity?(): unknown
  isTargetCurrent?(identity: unknown): boolean
  /** One synchronous commit: replace wrappers + merge completions + claims. */
  installSnapshot(snapshot: SurfaceCatalogSnapshot): void
  /** Optional synchronous post-install notification running in the EXACT commit
   *  seam right after `isTargetCurrent(targetIdentity)` and `installSnapshot`. */
  onCommitted?(target: CatalogRefreshTarget, targetIdentity: unknown): void
  /** Target change: clear scoped previews, turn old skill wrappers into
   *  revalidating transition commands, install the global-only completions. */
  enterCatalogTransition(): void
}

/** Whether two targets are the same owner (no transition needed). */
function sameTarget(left: CatalogRefreshTarget | undefined, right: CatalogRefreshTarget): boolean {
  return left !== undefined && left.kind === right.kind && left.key === right.key
}

/**
 * The coordinator. One instance per runner; `dispose()` aborts the active
 * refresh on teardown.
 */
export class CatalogRefreshCoordinator {
  private epoch = 0
  private active: { epoch: number; controller: AbortController } | undefined
  private appliedTarget: CatalogRefreshTarget | undefined
  private snapshot: SurfaceCatalogSnapshot | undefined

  // Explicit fields, not constructor parameter properties: Node's strip-only
  // mode rejects `constructor(private readonly x: T)`.
  private readonly hooks: CatalogRefreshHooks
  private readonly lifecycleSignal: AbortSignal
  private readonly diag: Diag

  constructor(hooks: CatalogRefreshHooks, lifecycleSignal: AbortSignal, diag: Diag) {
    this.hooks = hooks
    this.lifecycleSignal = lifecycleSignal
    this.diag = diag
  }

  /** The last applied snapshot (for same-target partial merges and the
   * `/reload` report). */
  get currentSnapshot(): SurfaceCatalogSnapshot | undefined {
    return this.snapshot
  }

  /** Abort any active live refresh and forget the installed target when the
   *  surface returns to the sessionless empty state. A late read can never
   *  install its retired catalog. */
  reset(): void {
    this.active?.controller.abort()
    this.active = undefined
    this.epoch += 1
    this.appliedTarget = undefined
    this.snapshot = undefined
  }

  /**
   * Run one refresh request. A new request aborts the active one; only the
   * LATEST epoch may commit. Returns the settled outcome; never rejects
   * (failures and supersessions are outcomes, not exceptions).
   */
  async refresh(request: CatalogRefreshRequest): Promise<CatalogRefreshOutcome> {
    this.active?.controller.abort()
    const epoch = ++this.epoch
    const controller = new AbortController()
    const signal = AbortSignal.any([this.lifecycleSignal, controller.signal])
    this.active = { epoch, controller }
    const targetChanged = !sameTarget(this.appliedTarget, request.target)
    try {
      // Target change: the revalidating transition is entered BEFORE the
      // read so no new input can be served a stale scoped preview
      // mid-flight. It is INSIDE the try so a throwing transition hook
      // still settles as a `failed` outcome — refresh() never rejects.
      if (targetChanged) this.hooks.enterCatalogTransition()
      // §2.2/§16 admission capture: the target's transport identity is taken
      // ONCE here (before any read) and only ever COMPARED later.
      const targetIdentity = this.hooks.captureTargetIdentity?.()
      const committed = { snapshot: await this.hooks.readAgent(request.agent, signal) }
      // Latest-only commit: the lifecycle signal, the epoch, the target
      // owner AND (§2.2/§16) the read target's ADMISSION transport identity
      // must all still hold — a same-id binding rollover in the gap between
      // the providers' settle and this synchronous install must not commit
      // the retired read.
      if (signal.aborted || epoch !== this.epoch) {
        this.diag.debug('catalog refresh superseded', { epoch, source: request.source })
        return { kind: 'superseded' }
      }
      if (targetIdentity !== undefined
        && this.hooks.isTargetCurrent !== undefined
        && !this.hooks.isTargetCurrent(targetIdentity)) {
        this.diag.debug('catalog refresh superseded (target transport)', { epoch, source: request.source })
        return { kind: 'superseded' }
      }
      const merged = targetChanged ? committed.snapshot : this.mergePartial(committed.snapshot)
      this.hooks.installSnapshot(merged)
      this.snapshot = merged
      this.appliedTarget = request.target
      this.hooks.onCommitted?.(request.target, targetIdentity)
      this.diag.info('catalog applied', {
        epoch,
        source: request.source,
        commands: merged.commands.length,
        scopedCommands: merged.scopedCommands.length,
        skills: merged.skills.length,
        issues: merged.issues.length,
      })
      return { kind: 'applied', snapshot: merged }
    } catch (error) {
      if (signal.aborted || epoch !== this.epoch) {
        this.diag.debug('catalog refresh superseded', { epoch, source: request.source })
        return { kind: 'superseded' }
      }
      // A transport/ownership supersession the provider detected itself
      // (§2.2/§16: the connection or exact binding rolled over during the
      // read) is a SUPERSESSION, never a user-facing failure — a later
      // refresh for the replacement transport owns the next commit.
      if (error instanceof SupersededReadError) {
        this.diag.debug('catalog refresh superseded (transport)', { epoch, source: request.source })
        return { kind: 'superseded' }
      }
      const message = safeErrorMessage(error)
      this.diag.warn('catalog unavailable', { epoch, source: request.source, error: message })
      return { kind: 'failed', error: message }
    } finally {
      if (this.active?.epoch === epoch) this.active = undefined
    }
  }

  /** Abort the active refresh (app teardown). Late results are dropped. */
  dispose(): void {
    this.active?.controller.abort()
  }

  /** Same-target partial failure: a provider issue keeps the OLD field for
   * that provider (the old snapshot is still more useful than a blank
   * catalog); the successful providers update as usual. */
  private mergePartial(snapshot: SurfaceCatalogSnapshot): SurfaceCatalogSnapshot {
    const old = this.snapshot
    if (old === undefined) return snapshot
    const commandsFailed = snapshot.issues.some(issue => issue.provider === 'commands')
    const skillsFailed = snapshot.issues.some(issue => issue.provider === 'skills')
    if (!commandsFailed && !skillsFailed) return snapshot
    return Object.freeze({
      commands: commandsFailed ? old.commands : snapshot.commands,
      scopedCommands: commandsFailed ? old.scopedCommands : snapshot.scopedCommands,
      skills: skillsFailed ? old.skills : snapshot.skills,
      issues: snapshot.issues,
    })
  }
}

/**
 * The deterministic, timer-free coalescer for invalidation notifications
 * (`skills/change`): while one refresh is in flight, further notifications
 * mark the gate DIRTY; when the in-flight refresh settles, ONE more refresh
 * runs if the gate is dirty. A burst therefore costs at most two reads, and
 * the re-run always observes the CURRENT ownership because the runner's
 * `start` callback reads live state at run time.
 */
export class CoalescingRefreshGate {
  private inFlight = false
  private dirty = false

  // Explicit field, not a constructor parameter property: Node's strip-only
  // mode rejects `constructor(private readonly x: T)`.
  private readonly start: () => void

  /** @param start - invoked synchronously to START one owned refresh. Must
   * never throw and must not itself be re-entrant (the gate owns the
   * in-flight bookkeeping; `start` only launches the owned task). */
  constructor(start: () => void) {
    this.start = start
  }

  /** One invalidation notification arrived. */
  notify(): void {
    if (this.inFlight) {
      this.dirty = true
      return
    }
    this.inFlight = true
    this.start()
  }

  /** Terminal settle of the in-flight refresh (called from EVERY terminal
   * runOwned callback: onResult / onCancel / onError). Clears the in-flight
   * flag; a dirty gate starts exactly one follow-up refresh. IDEMPOTENT: a
   * second settle (e.g. onResult throws and runOwned routes to onError)
   * must not clear the in-flight flag of a follow-up refresh it did not
   * start. */
  settled(): void {
    if (!this.inFlight) return
    this.inFlight = false
    if (this.dirty) {
      this.dirty = false
      this.notify()
    }
  }
}
