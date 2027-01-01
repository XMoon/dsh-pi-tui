/**
 * The single Remote config mirror and its typed snapshot/section helpers:
 * `RemoteConfigMirror` owns the invalidation counter, committed snapshot,
 * serialized write queue, and listener lifecycle, while the snapshot and
 * section helpers project and mutate through an injected mirror instance.
 * `RemoteConfigPort` in `config-remote.ts` is its only constructor; this module
 * never imports back into that module.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/config/mirror
 */

import type { ProviderCatalogEntry } from '../../../domain/catalog/provider.ts'
import { WebProviderNoChanges } from '../../../domain/web-provider-settings.ts'
import type { SectionMutationOutcome, SectionRead } from '../../config-port.ts'
import type { SectionFacts } from '../../host-settings-sections.ts'
import { SupersededReadError } from '../../read-error.ts'
import { GATEWAY_PRE_INVOCATION_CODES } from '../../write-outcome.ts'
import type { RemoteConfigWriteLifetime } from '../config-write-lifetime.ts'
import type { RemoteLlmRemotes } from '../model-remote.ts'
import type { RemotePresetRemotes } from '../preset-remote.ts'
import type { RemoteConnectionGeneration, RemoteConnectionGenerationSource } from '../session-reader-remote.ts'
import { remoteFailureCode, remoteFailureMessage } from '../write-failure.ts'
import { settledResult, stableJson } from './shared.ts'
import type { RemoteConfigEventsSource, RemoteConfigReadiness, RemoteConfigRuntimeSource, RemoteLlmDirectoryRemotes, RemotePermissionPresetRemotes, RemoteSettingsNamespaceView, RemoteSettingsPathOp, RemoteSettingsRemotes } from './shared.ts'

/** Structural JSON copy of one wire value (a hostile/non-JSON value degrades
 *  to `undefined` rather than escaping as a live Host object). */
function detachedValue(value: unknown): unknown {
  try {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
  } catch {
    return undefined
  }
}

/**
 * The forwarded-event seat MUST stay method-bound to its service: the Client
 * `$on` reads its own service state (`this.events`), so a detached reference
 * (`const on = source.remote.$on`) throws
 * `Cannot read properties of undefined (reading 'subscribe')` on the first
 * subscription. `RemoteConfigPort` therefore binds it ONCE and hands the
 * bound seat to both the mirror and the credential listeners; the cast only
 * restores the overload set the structural declaration carries (the same
 * discipline the M3-3A assembly applies to its shared event seat).
 */

/* ------------------------------------------------------------------------- *
 * The serialized, generation-aware mirror.
 * ------------------------------------------------------------------------- */

/** One committed mirror snapshot: every synchronously-readable wire fact.
 *  `tag` values identify the read that produced the snapshot so a stale
 *  result can never be served as current. */
interface RemoteConfigSnapshot {
  readonly generation: RemoteConnectionGeneration
  readonly invalidation: number
  /** The committed SETTINGS namespaces, or undefined when the settings slice
   *  has NEVER produced an authoritative read (an absent/failing settings
   *  service). The aux domains below commit independently, so one missing
   *  service cannot zero the whole config surface (M3-4 PR4 §6.2). */
  readonly namespaces: ReadonlyMap<string, RemoteSettingsNamespaceView> | undefined
  /** This snapshot's settings-slice failure, or undefined when current. A
   *  failure keeps the LAST-KNOWN namespaces readable but non-current. */
  readonly settingsFailure: unknown
  readonly providers: readonly ProviderCatalogEntry[] | undefined
  /**
   * The provider-directory read failure, if the last directory read failed.
   * `providers: undefined` alone cannot say WHY: the directory may be
   * absent, or the read may have failed. A failed read keeps the LAST KNOWN
   * directory readable and records the reason here, so a consumer can
   * refuse to present a failed read as an authoritative catalog.
   */
  readonly providersFailure: string | undefined
  /** The permission-catalog names, or undefined when no catalog read has
   *  succeeded yet. A failed read keeps the LAST KNOWN list readable. */
  readonly permissionPresetNames: readonly string[] | undefined
  readonly permissionDefaultPreset: string | undefined
  readonly presetRosterDefault: string | undefined
  /** The permission-catalog read failure of this snapshot, if the last
   *  catalog read failed. The last-known names stay readable but are not an
   *  authoritative catalog. */
  readonly permissionCatalogFailure: string | undefined
  /** The agent-preset roster read failure of this snapshot, if the last
   *  roster read failed (the last-known default stays readable). */
  readonly presetRosterFailure: string | undefined
}

/** Bounded re-describe attempts when an invalidation races a read. 5 is
 *  enough for a document/adapter/catalog event burst; a persistent storm
 *  fails loudly (SupersededReadError) instead of committing a stale result. */
const MAX_DESCRIBE_ATTEMPTS = 5

/** Copy one directory entry into an owned plain record. */
function copyProviderEntry(entry: ProviderCatalogEntry): ProviderCatalogEntry {
  return {
    provider: entry.provider,
    displayName: entry.displayName,
    settingsNs: entry.settingsNs,
    settingsPath: [...entry.settingsPath],
    ...entry.declared === undefined ? {} : { declared: entry.declared },
  }
}

/**
 * The single Client-local config mirror. It owns:
 * - the invalidation subscriptions (settings document, llm adapters,
 *   permission catalog, Connection generation);
 * - the serialized `describe()` refresh with its generation/invalidation
 *   fence;
 * - the serialized write queue whose tasks refresh from authority after the
 *   official settlement.
 *
 * Invalidations only bump the counter (the snapshot stays readable as the
 * last-known display value); no unowned background promise is started.
 */
export class RemoteConfigMirror {
  /** The accepted-write lifetime owner (the serialized chain below is
   *  `writes`, its internal queue). */
  private readonly writeLifetime: RemoteConfigWriteLifetime
  private readonly settings: RemoteSettingsRemotes
  private readonly llm: RemoteLlmRemotes & RemoteLlmDirectoryRemotes
  private readonly permissionPresets: RemotePermissionPresetRemotes
  private readonly agentPresets: RemotePresetRemotes
  private readonly generation: RemoteConnectionGenerationSource
  /** Every invalidation subscription, owned and released exactly once. */
  private readonly subscriptions: Array<() => void> = []
  /** Namespace-scoped invalidation listeners (e.g. Timeline settings presence). */
  private readonly namespaceListeners = new Map<string, Set<() => void>>()
  private snapshot: RemoteConfigSnapshot | undefined
  /** Incremented by every invalidation; a read that raced one is discarded. */
  private invalidation = 0
  /** The in-flight describe promise (coalesces concurrent refreshes). */
  private refresh: Promise<void> | undefined
  /** The last invalidation-triggered rerun failure (diagnostic; a failure
   *  leaves the snapshot stale until a later describe commits). */
  private refreshFailure: unknown
  /** The serialized write chain (never an optimistic local patch). */
  private writes: Promise<void> = Promise.resolve()
  private disposed = false
  /** False while the constructor is still installing subscriptions, so a
   *  synchronously-notified generation subscription cannot start a read
   *  before construction finishes. */
  private constructed = false

  constructor(source: RemoteConfigRuntimeSource, on: RemoteConfigEventsSource['$on'], writeLifetime: RemoteConfigWriteLifetime) {
    this.writeLifetime = writeLifetime
    this.settings = source.remote.settings
    this.llm = source.remote.llm
    this.permissionPresets = source.remote.permissionPresets
    this.agentPresets = source.remote.agentPresets
    this.generation = source.connection.generation
    // FROZEN ORDERING (§2.3): install every invalidation listener BEFORE the
    // first describe(), so an invalidation that lands between construction
    // and the first describe is observed by the fence instead of being
    // silently missed.
    this.subscriptions.push(on('settings/document-updated', (ns) => { this.invalidate(ns) }))
    this.subscriptions.push(on('llm/adapters-updated', () => { this.invalidate() }))
    this.subscriptions.push(on('permission-presets/catalog-changed', () => { this.invalidate() }))
    this.subscriptions.push(this.generation.subscribe(() => {
      this.invalidate()
      this.notifyAllNamespaces()
    }))
    this.constructed = true
  }

  /** Mark the committed snapshot non-current and rerun the read (§2.3). A
   *  read must not treat the snapshot as authoritative until a fresh
   *  describe commits. */
  private invalidate(ns?: string): void {
    this.invalidation += 1
    if (ns !== undefined) this.notifyNamespace(ns)
    this.scheduleRefresh()
  }

  /** Subscribe one namespace's invalidation/comparison signal. */
  subscribeNamespace(ns: string, listener: () => void): () => void {
    if (this.disposed) return () => {}
    let listeners = this.namespaceListeners.get(ns)
    if (listeners === undefined) {
      listeners = new Set()
      this.namespaceListeners.set(ns, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.namespaceListeners.get(ns)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.namespaceListeners.delete(ns)
    }
  }

  private notifyNamespace(ns: string): void {
    const listeners = this.namespaceListeners.get(ns)
    if (listeners === undefined) return
    for (const listener of [...listeners]) listener()
  }

  private notifyAllNamespaces(): void {
    for (const ns of [...this.namespaceListeners.keys()]) this.notifyNamespace(ns)
  }

  /**
   * The invalidation-triggered rerun. The promise is coalesced with any
   * explicit `describe()` (one in-flight read serves both), and its failure
   * is RECORDED (never swallowed) instead of becoming an unhandled
   * rejection: the invalidation fact is already stored in the counter, so a
   * failed rerun leaves `readiness()` stale and `lastRefreshFailure()` set.
   */
  private scheduleRefresh(): void {
    if (!this.constructed || this.disposed) return
    // Both settlement sides are handled here (success clears the recorded
    // failure, rejection RECORDS it), so this detach can never become an
    // unhandled rejection — the allowlist marker is the rule's explicit
    // escape hatch for exactly this recorded-owner shape.
    void this.describe().then( // allowlist: rejection recorded in refreshFailure
      () => { this.refreshFailure = undefined },
      (error: unknown) => { this.refreshFailure = error },
    )
  }

  /** The last refresh failure (invalidation rerun OR explicit read), or undefined. */
  lastRefreshFailure(): unknown {
    return this.refreshFailure
  }

  /** Record one failed refresh so `lastRefreshFailure()` stays truthful even
   *  when nobody awaited the read (the assembly's initial-read barrier). */
  recordFailure(error: unknown): void {
    this.refreshFailure = error
  }

  /** Clear a recorded failure after a successful read. */
  recordSuccess(): void {
    this.refreshFailure = undefined
  }

  /** Whether the backend can be read at all (a Connection generation exists). */
  usable(): boolean {
    return this.generation.getSnapshot() !== undefined
  }

  /** The truthfulness of the current snapshot. */
  readiness(): RemoteConfigReadiness {
    const generation = this.generation.getSnapshot()
    // A disconnected Connection has no authority to mirror: never "ready".
    if (generation === undefined) return 'unavailable'
    const snapshot = this.snapshot
    // No COMMITTED read means there are no authoritative values at all — not
    // even last-known ones. Reporting `stale` here would let a consumer
    // present its own built-in defaults as "last known Host values" (§9.1);
    // for the config consumer the truthful state is "nothing to show".
    if (snapshot === undefined) return 'unavailable'
    // The settings slice never produced an authoritative read (an absent or
    // always-failing settings service): there are no settings values to show,
    // so reporting `stale` would let a consumer present its own built-in
    // defaults as "last known Host values" (§9.1).
    if (snapshot.namespaces === undefined) return 'unavailable'
    // A generation change or an invalidation both make the last commit
    // non-current; the last-known value stays readable but not authoritative.
    if (!Object.is(snapshot.generation, generation)) return 'stale'
    if (snapshot.invalidation !== this.invalidation) return 'stale'
    // M3-4 PR4 §6.2: this snapshot's settings slice failed — last-known
    // settings values remain readable, never authoritative.
    if (snapshot.settingsFailure !== undefined) return 'stale'
    return 'ready'
  }

  /** The last committed snapshot, even when stale (the §2.3 display value). */
  private lastKnown(): RemoteConfigSnapshot | undefined {
    return this.snapshot
  }

  /** One namespace's descriptor from the last-known snapshot. */
  namespace(ns: string): RemoteSettingsNamespaceView | undefined {
    return this.snapshot?.namespaces?.get(ns)
  }

  providers(): readonly ProviderCatalogEntry[] | undefined {
    return this.snapshot?.providers
  }

  /** The provider-directory read failure of the last committed snapshot, if
   *  the directory read failed. */
  providersFailure(): string | undefined {
    return this.snapshot?.providersFailure
  }

  permissionPresetNames(): readonly string[] | undefined {
    return this.snapshot?.permissionPresetNames
  }

  /** The permission-catalog read failure of the last committed snapshot. */
  permissionCatalogFailure(): string | undefined {
    return this.snapshot?.permissionCatalogFailure
  }

  /** The agent-preset roster read failure of the last committed snapshot. */
  presetRosterFailure(): string | undefined {
    return this.snapshot?.presetRosterFailure
  }

  permissionDefaultPreset(): string | undefined {
    return this.snapshot?.permissionDefaultPreset
  }

  presetRosterDefault(): string | undefined {
    return this.snapshot?.presetRosterDefault
  }

  /** Whether the last-known snapshot still belongs to the live state. */
  private isCurrent(): boolean {
    return this.readiness() === 'ready'
  }

  /**
   * The opaque Host generation of the CURRENT committed settings read, or
   * undefined when the snapshot is not current. Exposed so a semantic consumer
   * (the MCP configuration-source read) can prove its key set belongs to the
   * same Host generation as the roster it classifies.
   */
  readyGeneration(): object | undefined {
    return this.readiness() === 'ready' ? this.snapshot?.generation : undefined
  }

  /** Refresh when the snapshot is not current (a write's pre-flight fence). */
  async ensureCurrent(): Promise<void> {
    if (!this.isCurrent()) await this.describe()
  }

  /** Serialize one write against every other write on this mirror. */
  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writes.then(task, task)
    this.writes = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Commit one fresh snapshot, or leave the last-known value untouched.
   *
   * The fence is deliberately double: the Connection generation captured
   * before the read must still be current (a reconnect must never publish
   * the previous Host's document), AND the invalidation counter must not
   * have moved (a document/adapter/catalog change during the read means the
   * result describes a superseded state). Either failure discards the
   * result and re-reads, bounded.
   */
  /**
   * Force ONE fresh authoritative read that does NOT merely join a
   * previously-started in-flight refresh: used by the exit-time dangerous
   * gate, which must observe the Host state AFTER its confirm action. It
   * awaits any pre-existing in-flight refresh to settle, then starts a NEW
   * `describe()` whose double fence (generation + invalidation) commits only a
   * current snapshot.
   */
  async describeFresh(): Promise<void> {
    await this.refresh
    await this.describe()
  }

  describe(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    // One in-flight refresh serves every concurrent caller (a write's
    // post-settlement refresh coalesces with an app-triggered one).
    if (this.refresh !== undefined) return this.refresh
    // Publish the in-flight placeholder BEFORE invoking runDescribe(): its
    // synchronous prologue dispatches the official reads, and an
    // invalidation landing there (the raced-document case) calls describe()
    // re-entrantly. Without the placeholder that nested call would start a
    // SECOND read instead of joining this one.
    const refresh = Promise.withResolvers<void>()
    this.refresh = refresh.promise
    this.runDescribe().then(
      () => {
        this.refresh = undefined
        refresh.resolve()
      },
      (error: unknown) => {
        this.refresh = undefined
        refresh.reject(error)
      },
    )
    return refresh.promise
  }

  private async runDescribe(): Promise<void> {
    for (let attempt = 0; attempt < MAX_DESCRIBE_ATTEMPTS; attempt += 1) {
      if (this.disposed) return
      const generation = this.generation.getSnapshot()
      // Disconnected: there is no authority to mirror. Never commit.
      if (generation === undefined) return
      const invalidation = this.invalidation
      // The mandatory read plus the auxiliary directory/catalog/roster reads
      // happen inside one fence; an aux failure keeps its LAST-KNOWN values
      // readable and records its own failure (never an authoritative empty
      // catalog or roster), the settings read does not.
      const [settingsResult, providersResult, catalogResult, presetsResult] = await Promise.all([
        settledResult(this.settings.describe()),
        settledResult(this.llm.listConfigurableProviders()),
        settledResult(this.permissionPresets.catalog()),
        settledResult(this.agentPresets.list()),
      ])
      // Latest-only fence: a newer generation or any invalidation makes this
      // read's result non-authoritative; it must never commit — re-read.
      if (this.disposed) return
      if (!Object.is(generation, this.generation.getSnapshot()) || invalidation !== this.invalidation) continue
      // M3-4 PR4 §6.2 (provider isolation): the settings slice and the aux
      // domains commit INDEPENDENTLY. A failed/absent settings read keeps the
      // last-known namespaces (marked non-current) and still commits the
      // permission catalog / provider directory / preset roster — one absent
      // service must not zero the whole config surface (the permission cycle
      // reads that catalog). The settings failure is still REPORTED below, so
      // callers keep the §9.1 contract: a write refuses with the real reason.
      const settingsUsable = settingsResult.ok && Array.isArray(settingsResult.value.namespaces)
      const settingsFailure = settingsUsable
        ? undefined
        : settingsResult.ok
          ? new Error('settings.describe returned an unusable namespace list')
          : new Error(`settings.describe failed: ${remoteFailureMessage(settingsResult.error)}`)
      const catalogUsable = catalogResult.ok && Array.isArray(catalogResult.value?.options)
      const presetsUsable = presetsResult.ok && Array.isArray(presetsResult.value?.presets)
      const permissionCatalogFailure = catalogUsable
        ? undefined
        : catalogResult.ok
          ? 'permissionPresets.catalog returned an unusable option list'
          : `permissionPresets.catalog failed: ${remoteFailureMessage(catalogResult.error)}`
      const presetRosterFailure = presetsUsable
        ? undefined
        : presetsResult.ok
          ? 'agentPresets.list returned an unusable preset roster'
          : `agentPresets.list failed: ${remoteFailureMessage(presetsResult.error)}`
      let namespaces: ReadonlyMap<string, RemoteSettingsNamespaceView> | undefined
      if (settingsResult.ok && Array.isArray(settingsResult.value.namespaces)) {
        const committed = new Map<string, RemoteSettingsNamespaceView>()
        for (const view of settingsResult.value.namespaces) {
          if (typeof view?.ns !== 'string') continue
          committed.set(view.ns, {
            ns: view.ns,
            ...view.value === undefined ? {} : { value: detachedValue(view.value) },
            ...view.base === undefined ? {} : { base: detachedValue(view.base) },
            ...view.user === undefined ? {} : { user: detachedValue(view.user) },
            ...view.revision === undefined ? {} : { revision: view.revision },
          })
        }
        namespaces = committed
      } else {
        // §9.1: the last-known values stay readable but never "current".
        namespaces = this.snapshot?.namespaces
      }
      const previousNamespaces = this.snapshot?.namespaces
      this.snapshot = {
        generation,
        invalidation,
        namespaces,
        settingsFailure,
        providers: providersResult.ok && Array.isArray(providersResult.value)
          ? providersResult.value.map(copyProviderEntry)
          // A failed directory read keeps the LAST KNOWN directory (like the
          // settings slice) and records the reason: it is not an empty
          // directory.
          : this.snapshot?.providers,
        providersFailure: providersResult.ok
          ? undefined
          : remoteFailureMessage(providersResult.error),
        permissionPresetNames: catalogResult.ok && Array.isArray(catalogResult.value?.options)
          ? catalogResult.value.options.flatMap(option => typeof option?.value === 'string' ? [option.value] : [])
          : this.snapshot?.permissionPresetNames,
        permissionDefaultPreset: catalogResult.ok && Array.isArray(catalogResult.value?.options)
          ? typeof catalogResult.value.defaultPreset === 'string' ? catalogResult.value.defaultPreset : undefined
          : this.snapshot?.permissionDefaultPreset,
        presetRosterDefault: presetsResult.ok && Array.isArray(presetsResult.value?.presets)
          ? presetsResult.value.presets.find(preset => preset.isDefault === true)?.id
          : this.snapshot?.presetRosterDefault,
        permissionCatalogFailure,
        presetRosterFailure,
      }
      if (settingsUsable && settingsFailure === undefined && namespaces !== undefined) {
        for (const ns of [...this.namespaceListeners.keys()]) {
          const before = previousNamespaces?.get(ns)
          const after = namespaces.get(ns)
          if ((before === undefined) !== (after === undefined)
            || stableJson(before?.value) !== stableJson(after?.value)) {
            this.notifyNamespace(ns)
          }
        }
      }
      // Report AFTER the commit: the aux domains are already authoritative
      // for their own consumers, while a settings caller still sees the
      // failure (the §9.1 write refusal keeps the real reason).
      if (settingsFailure !== undefined) throw settingsFailure
      return
    }
    throw new SupersededReadError('the settings mirror describe was repeatedly superseded by invalidation')
  }

  /**
   * Serialized namespace write.
   *
   * A write first guarantees a CURRENT mirror (so it can dispatch at all),
   * dispatches the official `settings.mutate` with the revision the CALLER's
   * decision unit was read at, and only then refreshes from authority. The
   * mutate's returned view is deliberately NOT trusted as the mirror's new
   * state: the refreshed `describe` snapshot is the only new authority, which
   * is what makes "never an optimistic local write" true.
   *
   * `baseRevision` is the revision of the snapshot an op set was RECONCILED
   * against (`RemoteTuiSettingsConfig.replace` diffing a whole document). The
   * refresh above must not replace it: re-reading the fence here would
   * re-authorize a decision taken against the older document, letting the
   * stale op silently supersede a concurrent external write instead of
   * surfacing the conflict. Callers that build their ops directly from the
   * current mirror (provider profiles, permission presets, …) omit it and keep
   * the refreshed revision.
   *
   * `refreshFailure` owns the ONE ambiguity left: the official mutate may have
   * committed while the post-settlement refresh could not complete. `reject`
   * (default) keeps that as a failed write, which is what a caller that RE-READS
   * the mirror afterwards needs — it must never mistake a last-known value for
   * the committed one. `record` reports the committed write as committed,
   * marks the snapshot non-current and records the
   * cause; the whole-document `replace` uses it so its consumer re-reads the
   * authority itself and reports accepted-but-unverified instead of a refusal.
   *
   * An optional synchronous `beforeDispatch` predicate runs inside this same
   * write queue against the selected descriptor, and the exact descriptor
   * revision it receives is the revision sent to the Host CAS.
   *
   * `freshObservation` makes the queue turn wait for any already-started
   * refresh and then start a NEW official `describe()` before selecting the
   * descriptor (the Web admission/guard path). The default keeps the existing
   * `ensureCurrent()` cache behavior for every other caller.
   */
  async mutate(
    ns: string,
    ops: readonly RemoteSettingsPathOp[],
    baseRevision?: number,
    refreshFailure: 'reject' | 'record' = 'reject',
    beforeDispatch?: (descriptor: RemoteSettingsNamespaceView, expectedRevision: number | undefined) => void,
    options?: { readonly freshObservation?: boolean },
  ): Promise<void> {
    // Accepted-work lifetime: registered SYNCHRONOUSLY by the caller's write
    // (before the serialized queue), released only when the enqueued write
    // reaches its terminal settlement (including the post-write refresh).
    const endWrite = this.writeLifetime.begin()
    try {
      await this.enqueueWrite(async () => {
        if (options?.freshObservation === true) await this.describeFresh()
        else await this.ensureCurrent()
        const snapshot = this.lastKnown()
        if (snapshot === undefined || !this.isCurrent()) {
          // §9.1: a write against a backend that cannot vouch for its values
          // fails IMMEDIATELY with an explicit reason — never a silent no-op and
          // never an optimistic local success (the pre-flight refresh above
          // already had its chance).
          // §6.2: a degraded SETTINGS slice names the real settings failure
          // (this write IS a settings write).
          if (snapshot?.settingsFailure instanceof Error) {
            throw new Error(`settings.describe failed: ${snapshot.settingsFailure.message}`)
          }
          throw new Error(this.generation.getSnapshot() === undefined
            ? 'the Remote configuration is unavailable on this connection; the change was not saved'
            : snapshot === undefined
              ? 'the Remote configuration has not been read yet; the change was not saved'
              : 'the Remote configuration is not current; the change was not saved')
        }
        // A genuinely empty diff is a no-op ONLY once the mirror is current:
        // returning earlier would let a stale mirror report success for a
        // document it computed from superseded values (§8.1/§9.1).
        if (ops.length === 0) return
        // A current mirror always carries committed settings namespaces (a
        // missing slice reads `unavailable`, which the fence above refused):
        // an absent namespace here is a real deployment fact, not a degraded
        // read.
        const descriptor = snapshot.namespaces?.get(ns)
        if (descriptor === undefined) {
          throw new Error(`settings namespace "${ns}" is not available in this deployment`)
        }
        const expectedRevision = baseRevision ?? descriptor.revision
        beforeDispatch?.(descriptor, expectedRevision)
        const result = await settledResult(this.settings.mutate(ns, [...ops], expectedRevision))
        if (!result.ok) {
          // A failed write RPC does NOT prove the Host refused it: the official
          // controller applies the edit and then performs its OWN post-write describe,
          // reporting a failure of that read as an error even though the write
          // committed. The last-known snapshot may therefore already be behind a
          // committed write, so it is marked non-current AND re-read here — a consumer
          // then sees the committed value, the previous value (a real refusal) or an
          // explicitly non-current authority, and never has to guess.
          this.invalidate()
          try {
            await this.describe()
          } catch (error) {
            this.recordFailure(error)
          }
          // The official failure's stable `code` is preserved on the thrown
          // error: a CAS conflict (`settings/conflict`) is a different outcome
          // from a business refusal for the caller.
          throw Object.assign(
            new Error(`settings.mutate(${ns}) failed: ${remoteFailureMessage(result.error)}`),
            { code: remoteFailureCode(result.error) },
          )
        }
        // Authoritative refresh AFTER the official settlement. The write is already
        // committed; a FAILED refresh is a currentness uncertainty, not a refusal —
        // `readiness()` reports the real state in both of its failure modes.
        if (refreshFailure === 'reject') {
          await this.describe()
          return
        }
        try {
          await this.describe()
        } catch (error) {
          this.recordFailure(error)
        }
      })
    } finally {
      endWrite()
    }
  }

  /** Drop the cached snapshot (and any in-flight read's publication right). */
  disposeCache(): void {
    this.snapshot = undefined
    this.invalidation += 1
  }

  /** Release every subscription and the cache exactly once. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const unsubscribe of this.subscriptions) unsubscribe()
    this.subscriptions.length = 0
    this.namespaceListeners.clear()
    this.disposeCache()
  }
}

export type RemoteSnapshotRead =
  | { readonly kind: 'ready'; readonly generation: object }
  | { readonly kind: 'unavailable' | 'unreadable'; readonly reason: string }

/** ONE currentness proof of the shared mirror, shared by every typed section
 *  read so a snapshot never mixes generations. */
export function readRemoteSnapshot(mirror: RemoteConfigMirror): RemoteSnapshotRead {
  const readiness = mirror.readiness()
  if (readiness === 'unavailable') {
    const failure = mirror.lastRefreshFailure()
    if (mirror.usable() && failure !== undefined) {
      return { kind: 'unreadable', reason: `the Host settings read failed: ${remoteFailureMessage(failure)}` }
    }
    return { kind: 'unavailable', reason: 'no current Host settings snapshot is available' }
  }
  if (readiness !== 'ready') {
    return { kind: 'unreadable', reason: 'the Host settings snapshot is not current' }
  }
  const generation = mirror.readyGeneration()
  if (generation === undefined) {
    return { kind: 'unreadable', reason: 'the Host settings snapshot is not current' }
  }
  return { kind: 'ready', generation }
}

export function projectRemoteView<T extends object>(
  generation: object,
  view: RemoteSettingsNamespaceView,
  project: (effective: unknown, inherited: unknown) => SectionFacts<T> | undefined,
): SectionRead<T> {
  if (typeof view.revision !== 'number' || !Number.isSafeInteger(view.revision) || view.revision < 0) {
    return { kind: 'unreadable', reason: 'the official Host settings revision is not readable' }
  }
  const projected = project(view.value, view.base)
  if (projected === undefined) {
    return { kind: 'unreadable', reason: 'the official Host settings value or inherited base is not readable' }
  }
  return { kind: 'ready', generation, revision: view.revision, ...projected }
}

export function readRemoteSection<T extends object>(
  mirror: RemoteConfigMirror,
  namespace: string,
  project: (effective: unknown, inherited: unknown) => SectionFacts<T> | undefined,
): SectionRead<T> {
  const snapshot = readRemoteSnapshot(mirror)
  if (snapshot.kind !== 'ready') return snapshot
  const view = mirror.namespace(namespace)
  if (view === undefined) {
    return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
  }
  return projectRemoteView(snapshot.generation, view, project)
}

/** The narrow opt-in seam the Web owner needs on the existing typed helper:
 *  one queue-turn fresh observation and one synchronous domain guard after the
 *  helper's own generation/revision checks but before `dispatchAdmitted`.
 *  Every other section caller omits it and keeps the historical behavior. */
export interface RemoteSectionMutationSeam {
  readonly freshObservation?: boolean
  readonly beforeDispatch?: (
    descriptor: RemoteSettingsNamespaceView,
    queuedRevision: number | undefined,
  ) => void
}

export async function mutateRemoteSection(
  mirror: RemoteConfigMirror,
  namespace: string,
  ops: readonly RemoteSettingsPathOp[],
  expectedRevision: number,
  generation: object,
  seam?: RemoteSectionMutationSeam,
): Promise<SectionMutationOutcome> {

  const currentGeneration = mirror.readyGeneration()
  // The Web seam may recover a merely STALE mirror by its queue-turn
  // `describeFresh()`: in that case the original capture stays authoritative
  // and the synchronous callback re-proves generation/revision after the fresh
  // observation. Every other caller keeps the historical ready-mirror fence.
  const deferToFreshQueue = currentGeneration === undefined && seam?.freshObservation === true
  if (!deferToFreshQueue && (currentGeneration === undefined || !Object.is(currentGeneration, generation))) {
    return { kind: 'rejected', reason: 'the Host authority changed; refresh before saving' }
  }
  if (!deferToFreshQueue) {
    const current = mirror.namespace(namespace)
    if (current === undefined) {
      return { kind: 'rejected', reason: 'the official Host settings section is not mounted' }
    }
    if (current.revision !== expectedRevision) {
      return { kind: 'conflict', reason: 'the Host settings section changed since it was read' }
    }
  }
  if (ops.length === 0) return { kind: 'rejected', reason: 'no settings fields were staged' }

  let dispatchAdmitted = false
  try {
    await mirror.mutate(namespace, ops, expectedRevision, 'record', (descriptor, queuedRevision) => {
      if (!Object.is(mirror.readyGeneration(), generation)) {
        throw Object.assign(new Error('the Host authority changed before dispatch'), { code: 'settings/writer-superseded' })
      }
      if (descriptor.revision !== expectedRevision || queuedRevision !== expectedRevision) {
        throw Object.assign(new Error('the Host settings section changed since it was read'), { code: 'settings/conflict' })
      }
      seam?.beforeDispatch?.(descriptor, queuedRevision)
      dispatchAdmitted = true
    }, seam?.freshObservation === true ? { freshObservation: true } : undefined)
    return { kind: 'accepted' }
  } catch (error) {
    // The Web no-op is a distinct zero-write result. Keep it typed at the
    // adapter boundary; every non-Web caller never produces it.
    if (error instanceof WebProviderNoChanges) throw error
    const reason = remoteFailureMessage(error)
    const code = remoteFailureCode(error)
    if (code === 'settings/conflict' || code === 'SETTINGS_CONFLICT') {
      return { kind: 'conflict', reason }
    }
    if (!dispatchAdmitted) {
      return { kind: 'rejected', reason }
    }
    // The official controller can label a post-persistence Loader failure as
    // settings/rejected. Only Gateway pre-invocation refusals prove no edit ran.
    if (code === 'gateway/bad-request' || (code !== undefined && GATEWAY_PRE_INVOCATION_CODES.has(code))) {
      return { kind: 'rejected', reason }
    }
    return { kind: 'outcome-unconfirmed', reason }
  }
}
