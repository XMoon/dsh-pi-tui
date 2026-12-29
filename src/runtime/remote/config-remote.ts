/**
 * The Remote config adapter (M3-3B) — the official rc.2 wire mapping of
 * `ConfigPort` over ONE M3-1 `RemoteClientRuntime`. It implements the SAME
 * semantic contract as `src/runtime/direct/config-direct.ts`; no Remote-only
 * Config semantics and no Direct fallback exist.
 *
 * Published mapping (see docs/architecture/host-client.md):
 *
 * ```text
 * TUI settings / footer trust / custom items / providers / permissions /
 * preset default / subagent limits and model selection
 *   -> one serialized, generation-aware Client-local settings mirror over
 *      remote.settings.describe()
 * provider directory -> remote.llm.listConfigurableProviders()
 * permission catalog -> remote.permissionPresets.catalog()
 * preset roster      -> remote.agentPresets.list()
 * API-key references -> remote.credentials.set|unset|describe
 * preset apply       -> remote.commands.execute(`/permission <preset>`)
 * ```
 *
 * Explicitly unsupported on the wire:
 * authorization flows (no `authorization` namespace anywhere in rc.2) and
 * credential-record enumeration/deletion on the generated config plane (the
 * package's OWN `piTuiCredentialRecords` bridge serves them). The independent
 * session approval/sandbox facts are NOT part of this port at all: the
 * package's OWN `piTuiSessionPolicy` bridge and the `SessionPolicyPort` serve
 * them (M6-1 F8).
 *
 * Frozen sync/async bridge (§2.3): the port's synchronous reads (`get()`,
 * `presetNames()`, `listCredentialOptions()`, ...) cannot await the wire, so
 * the adapter owns ONE mirror snapshot that `describe()` commits. The
 * invalidation listeners are installed in the constructor, BEFORE the first
 * `describe`, so a document/adapter/catalog change that lands between
 * construction and the first read is still observed by the fence. A
 * `describe()` result commits only when the generation captured before the
 * read is still current AND no invalidation landed during the read;
 * otherwise it is discarded and re-read (bounded). Invalidations mark the
 * snapshot non-current (`readiness()` reports `stale`); they do NOT spawn
 * unowned background work — the application seam drives `describe()`.
 * Writes are serialized, await the official settlement, and then refresh
 * from authority through `describe()`; the mirror is never optimistically
 * patched with the requested value.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/config-remote
 */

import { getPath, providerOptionsFor, providerProfileProjectionOf, type ProviderCatalogEntry, type ProviderOption } from '../../domain/catalog/provider.ts'
import { DEFAULT_DISPLAY_PRESET } from '../../domain/display/preset.ts'
import {
  resolveTrustedFooterCommand,
  resolveUserCommandItemActivationIds,
  resolveUserCommandItemFallbackActivationIds,
  resolveUserLayerFooterMode,
} from '../../domain/footer/command-trust.ts'
import { parseFooterCustomItems, type FooterCustomItemsParseResult } from '../../domain/footer/custom-items.ts'
import {
  assertFetchProviderId,
  assertSearchApiCount,
  assertSearchProviderId,
  assertWebApiBilling,
  readWebApiBilling,
  webApiAdvancedFactsOf,
  webBillingEligibility,
  webProviderEffectiveId,
  webProviderRestoreIsNoOp,
  webProviderSelectIsNoOp,
  webProviderSelectRefusal,
  webProviderSelectionChanged,
  webProviderSelectionFactsOf,
  WebProviderNoChanges,
} from '../../domain/web-provider-settings.ts'
import type {
  AccountBalanceOutcome,
  AccountClientMetadata,
  AccountConfig,
  AccountObservation,
  AccountObservationLease,
  AccountWatchEvent,
  AccountProfile,
  AccountProfileOutcome,
  AccountView,
  AccountWallet,
  AuthorizationConfig,
  ConfigPort,
  CredentialConfig,
  CredentialProviderOption,
  FooterCommandTrust,
  FooterCustomItemsConfig,
  FooterCustomItemsRaw,
  PermissionConfig,
  PresetDefaultConfig,
  PresetDefaultDecision,
  ProviderConfigGuide,
  ProviderCatalogSnapshot,
  ProviderProfileConfig,
  ProviderProfileFacts,
  SubagentLimits,
  SubagentLimitsConfig,
  SubagentModelSelection,
  SubagentModelSelectionConfig,
  AgentLoopSettings,
  AgentLoopSettingsConfig,
  HostShellExecutor,
  ShellExecutionSettings,
  ShellExecutionSettingsConfig,
  SessionLogUpload,
  SessionLogUploadConfig,
  ActionCardsConfig,
  ActionCardsConfigPort,
  AgentTeamDefault,
  AgentTeamDefaultConfig,
  AuxiliaryDefaultModelChoice,
  AuxiliaryDefaultPreference,
  AuxiliaryModelMutation,
  AuxiliaryModelsConfigPort,
  AuxiliaryTaskModelChoice,
  AuxiliaryTaskPreferenceValue,
  SectionPatch,
  SectionRead,
  SectionMutationOutcome,
  WebProviderConfig,
  WebProviderMutationOutcome,
  WebProviderSettings,
  TuiSettingsConfig,
  TuiSettingsDoc,
  ConfigReadiness,
  VisualToolsConfig,
  ComputerUseConfig,
  VisualToolsState,
  WebStartupPreferenceConfig,
  WebStartupPreferenceState,
  RemoteNetworkPreferenceState,
  RemoteNetworkPreferenceUpdate,
  AcpStartupPreferenceConfig,
  AcpStartupPreferenceState,
  McpServerSources,
  McpServerSourcesConfig,
  McpServerConfiguration,
  McpServerConfigurationConfig,
  McpConfigWriteOutcome,
  ExtensionConfigDataOp,
  ExtensionConfigRead,
  ExtensionConfigsConfig,
} from '../config-port.ts'
import { extensionConfigRowId } from '../../domain/extension-config/row-id.ts'
import {
  extensionConfigUserDataPresent,
  projectExtensionConfigData,
  snapshotExtensionConfigOps,
} from '../../domain/extension-config/data.ts'
import {
  baseDictKeysOf,
  classifyMcpServerProvenance,
  projectMcpServerEntry,
  type McpClassifiedServerEntry,
} from '../../domain/mcp/server-config.ts'
import { projectSubagentLimits, projectSubagentModelSelection } from '../subagent-settings.ts'
import {
  projectAgentLoopSettings,
  projectActionCards,
  projectAgentTeamDefault,
  projectAuxiliaryDefault,
  projectAuxiliaryTask,
  projectSessionLogUpload,
  projectShellExecutionSettings,
  type SectionFacts,
} from '../host-settings-sections.ts'
import { SupersededReadError } from '../read-error.ts'
import { RemoteConfigWriteLifetime } from './config-write-lifetime.ts'
import { RemoteAuthorizationConfig } from './authorization-remote.ts'
import type { PiTuiAuthorizationNamespace } from './pi-tui-authorization-contract.ts'
import {
  parsePiTuiCredentialRecordKey,
  parsePiTuiCredentialRecordList,
  type CredentialRecordMetadata,
  type PiTuiCredentialRecordsNamespace,
} from './pi-tui-credential-records-contract.ts'
import type { RemoteCommandsSource } from './host-command-remote.ts'
import type { RemoteLlmRemotes } from './model-remote.ts'
import type { RemotePresetRemotes } from './preset-remote.ts'
import type { RemoteConnectionGeneration, RemoteConnectionGenerationSource } from './session-reader-remote.ts'
import type { RemoteResultLike } from './session-writer-remote.ts'
import { classifyRemoteWriteFailure, remoteFailureCode, remoteFailureMessage } from './write-failure.ts'
import { GATEWAY_PRE_INVOCATION_CODES, isRemoteBusinessRefusalCode } from '../write-outcome.ts'
import type { PermissionPresetApplyOutcome } from '../config-port.ts'
import { SETTINGS_WRITE_NOT_DISPATCHED_CODE } from '../config-port.ts'
import type { TimelineSettingsConfig } from '../timeline/port.ts'
import type { TimelineSettingsSnapshot } from '../../domain/timeline/types.ts'

/* ------------------------------------------------------------------------- *
 * Structural official rc.2 wire faces (never a Host package import).
 * ------------------------------------------------------------------------- */

/** One path-addressed settings edit, mirroring the official
 *  `SettingsPathOpView` with plain strings (the branded key space never
 *  crosses the port). The path/value payload is opaque wire data. */
export type RemoteSettingsPathOp =
  | { readonly op: 'set'; readonly path: string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: string[] }

/** The official `SettingsNamespaceView` subset the mirror projects. */
export interface RemoteSettingsNamespaceView {
  readonly ns: string
  /** Redacted resolved value (defaults → base → user). */
  readonly value?: unknown
  readonly base?: unknown
  /** Redacted raw USER section; a field's presence marks it user-overridden. */
  readonly user?: unknown
  /** Revision of the raw entry this view was read at (the write fence). */
  readonly revision?: number
}

/** The official `SettingsDescribeValue` subset. */
export interface RemoteSettingsDescribeValue {
  readonly writable?: boolean
  readonly hasDocument?: boolean
  readonly namespaces: readonly RemoteSettingsNamespaceView[]
}

/** The official generated `settings` Remote face consumed by the mirror. */
export interface RemoteSettingsRemotes {
  describe(): Promise<RemoteResultLike<RemoteSettingsDescribeValue>>
  update(ns: string, patch: Record<string, unknown>, expectedRevision: number | undefined): Promise<RemoteResultLike<RemoteSettingsNamespaceView>>
  replace(ns: string, section: Record<string, unknown>, expectedRevision: number | undefined): Promise<RemoteResultLike<RemoteSettingsNamespaceView>>
  mutate(ns: string, ops: readonly RemoteSettingsPathOp[], expectedRevision: number | undefined): Promise<RemoteResultLike<RemoteSettingsNamespaceView>>
}

/** One credential reference view (`dsh-credentials` `CredentialInfo`; the
 *  secret value has no slot). */
export interface RemoteCredentialInfoView {
  readonly configured: boolean
  readonly source?: string
  readonly writable?: boolean
}

/** The official generated `credentials` Remote face (references only). */
export interface RemoteCredentialsRemotes {
  describe(refs: string[]): Promise<RemoteResultLike<Record<string, RemoteCredentialInfoView>>>
  set(ref: string, value: string): Promise<RemoteResultLike<void>>
  unset(ref: string): Promise<RemoteResultLike<void>>
}

/** The generated Account stream handle: its disposal closes observation only. */
export interface RemoteAccountStreamHandle<Value> extends AsyncIterable<Value> {
  dispose(): void
}

/** The official generated Account namespace subset mapped by ConfigPort. */
export interface RemoteAccountRemotes {
  getState(): Promise<RemoteResultLike<unknown>>
  getProfile(client: AccountClientMetadata): Promise<RemoteResultLike<unknown>>
  getBalance(client: AccountClientMetadata): Promise<RemoteResultLike<unknown>>
  startSignIn(client: AccountClientMetadata, callbackOrigin: string, loginSource: 'web'): Promise<RemoteResultLike<unknown>>
  cancelSignIn(attemptId: string): Promise<RemoteResultLike<unknown>>
  signOut(client: AccountClientMetadata): Promise<RemoteResultLike<unknown>>
  hasRunningAccountTasks(): Promise<RemoteResultLike<unknown>>
  watch(signal?: AbortSignal): RemoteAccountStreamHandle<unknown>
}

/** One selectable permission preset (`PresetOption`). */
export interface RemotePermissionPresetOption {
  readonly value: string
  readonly name: string
  readonly description?: string
}

/** The official `PermissionCatalog` subset the mirror caches. */
export interface RemotePermissionCatalogView {
  readonly options: readonly RemotePermissionPresetOption[]
  readonly defaultPreset?: string
}

/** The official generated `permissionPresets` Remote face. */
export interface RemotePermissionPresetRemotes {
  catalog(): Promise<RemoteResultLike<RemotePermissionCatalogView>>
}

/** The official generated `llm` directory method (`llm/listConfigurableProviders`).
 *  `RemoteLlmRemotes` (model-remote.ts) only declares the discovery probe, so
 *  the directory method is added HERE instead of widening that shared type
 *  (this adapter may not edit it). */
export interface RemoteLlmDirectoryRemotes {
  listConfigurableProviders(): Promise<RemoteResultLike<readonly ProviderCatalogEntry[]>>
}

/** The forwarded Host events this adapter subscribes to (the rc.2
 *  `dsh-api-remotes` allowlist). The scoped subjects arrive as their
 *  projected string identities. */
export interface RemoteConfigEventsSource {
  $on(
    event: 'settings/document-updated',
    listener: (ns: string, revision: number) => void,
  ): () => void
  $on(event: 'credentials/reference-updated', listener: (ref: string) => void): () => void
  $on(event: 'credentials/record-updated', listener: (key: string) => void): () => void
  $on(event: 'permission-presets/catalog-changed', listener: () => void): () => void
  $on(event: 'llm/adapters-updated', listener: () => void): () => void
}

/** The narrow one-source runtime face this adapter consumes. No `sessions`
 *  field is needed: every config read here is process-scoped. The
 *  session-scoped policy read/write belongs to `SessionPolicyPort` (M6-1 F8),
 *  never to this port. */
export interface RemoteConfigRuntimeSource {
  readonly remote: {
    readonly settings: RemoteSettingsRemotes
    readonly credentials: RemoteCredentialsRemotes
    /** The private provider-native authorization namespace mounted by this
     *  package's ONE contribution. Absent until that contribution is mounted. */
    readonly piTuiAuthorization?: PiTuiAuthorizationNamespace
    /** The private stored-credential-RECORD namespace (M6-1 F7B) mounted by
     *  the SAME contribution. Its presence alone is the record capability flag;
     *  a mounted namespace whose Host read fails is a SUPPORTED backend with a
     *  failed read, never a capability gap. */
    readonly piTuiCredentialRecords?: PiTuiCredentialRecordsNamespace
    readonly account?: RemoteAccountRemotes
    readonly commands: RemoteCommandsSource
    readonly permissionPresets: RemotePermissionPresetRemotes
    readonly agentPresets: RemotePresetRemotes
    readonly llm: RemoteLlmRemotes & RemoteLlmDirectoryRemotes
    readonly $on: RemoteConfigEventsSource['$on']
  }
  /** Origin from the authenticated Host identity; never derived from Client input. */
  readonly trustedHostOrigin?: string
  readonly connection: { readonly generation: RemoteConnectionGenerationSource }
}

/** The small local readiness vocabulary (§2.3). */
export type RemoteConfigReadiness = 'ready' | 'stale' | 'unavailable'

/* ------------------------------------------------------------------------- *
 * Adapter-owned Host schema knowledge (never crosses the port).
 * ------------------------------------------------------------------------- */

const TUI_SETTINGS_NS = 'pi-tui-preferences'
const PROVIDER_SETTINGS_NS = 'llm-pi-ai'
const PERMISSION_SETTINGS_NS = 'permission'
const PRESET_REGISTRY_NS = 'agent-preset-registry'
const SUBAGENT_LIMITS_NS = 'subagent'
const SUBAGENT_SETTINGS_NS = 'subagent-model-selection-settings'
const AGENT_LOOP_NS = 'agent-loop'
const SESSION_LOG_UPLOAD_NS = 'session-log-deepseek'
const ACTION_CARDS_NS = 'action-cards'
const AGENT_TEAM_NS = 'agent-team'
const AUXILIARY_MODEL_NS = 'auxiliary-model'
const AUXILIARY_MODEL_SLOT_PREFIX = 'auxiliary-model-'
const VISUAL_TOOLS_NS = 'pi-tui-visual-tools'

/** The provider route grammar the adapter-owned profile-slot rule enforces
 *  (same rule the Direct adapter applies). */
const PROVIDER_ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** THE ONE adapter-owned rule for where a route's profile slot may live: the
 *  conventional `llm-pi-ai` → `providers.<route>` slot, for a VALID route
 *  that is not the deepseek official builtin. Shared by the option DTO's
 *  `canProvisionProfile` flag and by both write paths, so the flag can never
 *  advertise a slot a write would refuse (and a hostile/malformed directory
 *  entry can never redirect a write). */
function canProvisionKeylessProfile(ns: string, path: readonly string[], route: string): boolean {
  return route !== 'deepseek-official'
    && PROVIDER_ROUTE_PATTERN.test(route)
    && ns === PROVIDER_SETTINGS_NS
    && path.length === 2 && path[0] === 'providers' && path[1] === route
}

/** Map one adapter-internal merged provider option onto the port's CLIENT
 *  DTO: the Host schema facts collapse into `canProvisionProfile`. */
function remoteCredentialOptionOf(option: ProviderOption): CredentialProviderOption {
  return {
    route: option.route,
    label: option.label,
    ref: option.ref,
    configured: option.configured,
    declared: option.declared,
    namesCredential: option.namesCredential,
    group: option.group,
    canProvisionProfile: canProvisionKeylessProfile(option.settingsNs, option.settingsPath, option.route),
  }
}

/** Whether a value is a plain JSON-shaped record (never an array/class). */
function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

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

/** Await one official RemoteResult, folding a carrier throw into the failure
 *  branch (the generated Remote resolves; only an assembly defect throws). */
async function settledResult<T>(promise: Promise<RemoteResultLike<T>>): Promise<RemoteResultLike<T>> {
  return promise.catch((error: unknown): RemoteResultLike<T> => ({ ok: false, error }))
}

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
class RemoteConfigMirror {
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

/* ------------------------------------------------------------------------- *
 * `tuiSettings` (the canonical `pi-tui-preferences` namespace).
 * ------------------------------------------------------------------------- */

/** The canonical preferences defaults (app/config/schema.ts): the SAME
 *  fallbacks the Direct adapter's live Cordis Config supplies for an absent
 *  field. Raw pass-through fields (footerLayout/footerCustomItems/
 *  footerCommand/keybindings) have no default and stay verbatim. */
const TUI_SETTINGS_DEFAULTS: {
  readonly theme: string
  readonly iconStyle: string
  readonly footer: string
  readonly footerFallbackMode: string
  readonly fullscreen: string
  readonly busyEnter: string
  readonly localShellSandbox: string
  readonly homeEndKeys: string
  readonly displayPreset: string
  readonly progressUpdates: string
  readonly gitAttribution: string
  readonly responseStyle: string
  readonly notificationMode: string
  readonly notificationMethod: string
  readonly terminalProgress: string
  readonly wheelScrollLines: string
  readonly companionOpenMode: string
  readonly companionHost: string
  readonly companionMinColumns: string
  readonly companionSplitPercent: string
  readonly companionDisabledPanels: string
} = {
  theme: 'auto',
  iconStyle: 'emoji',
  footer: 'full',
  footerFallbackMode: 'default',
  fullscreen: 'on',
  busyEnter: 'queue',
  localShellSandbox: 'bypass',
  homeEndKeys: 'input',
  displayPreset: DEFAULT_DISPLAY_PRESET,
  progressUpdates: 'milestones',
  gitAttribution: 'off',
  responseStyle: 'default',
  notificationMode: 'unfocused',
  notificationMethod: 'auto',
  terminalProgress: '9;4+7501',
  wheelScrollLines: '1',
  companionOpenMode: 'auto',
  companionHost: 'auto',
  companionMinColumns: '120',
  companionSplitPercent: '45',
  companionDisabledPanels: '',
}

/** Every top-level field the replace diff considers — byte-identical to the
 *  Direct adapter's list (the Config's declared preference keys). Unknown
 *  keys in a replacement document are ignored: the schema is the authority. */
const DIFF_FIELDS: readonly string[] = [
  'theme',
  'iconStyle',
  'footer',
  'footerFallbackMode',
  'footerLayout',
  'footerCustomItems',
  'footerCommand',
  'fullscreen',
  'busyEnter',
  'localShellSandbox',
  'homeEndKeys',
  'displayPreset',
  'progressUpdates',
  'gitAttribution',
  'responseStyle',
  'notificationMode',
  'notificationMethod',
  'terminalProgress',
  'wheelScrollLines',
  'companionOpenMode',
  'companionHost',
  'companionMinColumns',
  'companionSplitPercent',
  'companionDisabledPanels',
  'keybindings',
]

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

/** Project the effective section into the semantic document (all required
 *  fields present; absent/unknown scalars fall back to the Config defaults;
 *  the raw fields ride verbatim). */
function tuiSettingsDocOf(section: unknown): TuiSettingsDoc {
  const record = plainRecord(section) ?? {}
  return {
    theme: stringOr(record.theme, TUI_SETTINGS_DEFAULTS.theme),
    iconStyle: stringOr(record.iconStyle, TUI_SETTINGS_DEFAULTS.iconStyle),
    footer: stringOr(record.footer, TUI_SETTINGS_DEFAULTS.footer),
    footerFallbackMode: stringOr(record.footerFallbackMode, TUI_SETTINGS_DEFAULTS.footerFallbackMode),
    footerLayout: record.footerLayout,
    footerCustomItems: record.footerCustomItems,
    footerCommand: record.footerCommand as TuiSettingsDoc['footerCommand'],
    fullscreen: stringOr(record.fullscreen, TUI_SETTINGS_DEFAULTS.fullscreen),
    busyEnter: stringOr(record.busyEnter, TUI_SETTINGS_DEFAULTS.busyEnter),
    localShellSandbox: stringOr(record.localShellSandbox, TUI_SETTINGS_DEFAULTS.localShellSandbox),
    homeEndKeys: stringOr(record.homeEndKeys, TUI_SETTINGS_DEFAULTS.homeEndKeys),
    progressUpdates: stringOr(record.progressUpdates, TUI_SETTINGS_DEFAULTS.progressUpdates),
    gitAttribution: stringOr(record.gitAttribution, TUI_SETTINGS_DEFAULTS.gitAttribution),
    responseStyle: stringOr(record.responseStyle, TUI_SETTINGS_DEFAULTS.responseStyle),
    // Missing is the product default; a malformed supplied value retains the
    // historical Full fallback. Valid strings reach the canonical resolver.
    displayPreset: record.displayPreset === undefined
      ? TUI_SETTINGS_DEFAULTS.displayPreset
      : stringOr(record.displayPreset, 'full'),
    notificationMode: stringOr(record.notificationMode, TUI_SETTINGS_DEFAULTS.notificationMode),
    notificationMethod: stringOr(record.notificationMethod, TUI_SETTINGS_DEFAULTS.notificationMethod),
    terminalProgress: stringOr(record.terminalProgress, TUI_SETTINGS_DEFAULTS.terminalProgress),
    wheelScrollLines: stringOr(record.wheelScrollLines, TUI_SETTINGS_DEFAULTS.wheelScrollLines),
    companionOpenMode: stringOr(record.companionOpenMode, TUI_SETTINGS_DEFAULTS.companionOpenMode),
    companionHost: stringOr(record.companionHost, TUI_SETTINGS_DEFAULTS.companionHost),
    companionMinColumns: stringOr(record.companionMinColumns, TUI_SETTINGS_DEFAULTS.companionMinColumns),
    companionSplitPercent: stringOr(record.companionSplitPercent, TUI_SETTINGS_DEFAULTS.companionSplitPercent),
    companionDisabledPanels: stringOr(record.companionDisabledPanels, TUI_SETTINGS_DEFAULTS.companionDisabledPanels),
    keybindings: record.keybindings,
  }
}

/** Whether two whole-value field snapshots are observationally equal. */
function fieldEquals(left: unknown, right: unknown): boolean {
  return left === right || stableJson(left) === stableJson(right)
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value, (_key, entry) => {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        return Object.fromEntries(Object.keys(entry).sort().map(key => [key, (entry as Record<string, unknown>)[key]]))
      }
      return entry
    }) ?? 'undefined'
  } catch {
    // A non-JSON value (hostile or cyclic) compares by identity only.
    return '\u0000unserializable'
  }
}

/** The Direct adapter's write reconciliation, replayed over the wire
 *  descriptor (effective `value` + raw `user` + revision fence): only a
 *  field that actually changes the effective snapshot is written, and a
 *  dropped field is an UNSET only while the USER layer owns it. */
function diffTuiSettings(current: unknown, user: unknown, next: TuiSettingsDoc): RemoteSettingsPathOp[] {
  const currentSection = plainRecord(current) ?? {}
  const nextSection = next as unknown as Record<string, unknown>
  const userSection = plainRecord(user)
  const ops: RemoteSettingsPathOp[] = []
  for (const field of DIFF_FIELDS) {
    const requested = nextSection[field]
    const effective = currentSection[field]
    const owned = userSection?.[field]
    if (requested !== undefined) {
      if (owned !== undefined) {
        if (fieldEquals(requested, owned)) {
          // The USER override already stores exactly this value: no op.
        } else if (!fieldEquals(requested, effective)) {
          ops.push({ op: 'set', path: [field], value: requested })
        } else if (effective === null || typeof effective !== 'object') {
          // requested === effective !== owned on a SCALAR: the caller wrote
          // the inherited value over its own override — a reset-to-inherited,
          // expressed as an UNSET so the override stops shadowing.
          ops.push({ op: 'unset', path: [field] })
        }
        // requested === effective !== owned on an OBJECT is the merged-view
        // restate (upstream merges nested objects recursively): a NO-OP, so a
        // merged superset is never pinned and a partial override is never
        // destroyed.
      } else if (!fieldEquals(requested, effective)) {
        // No USER override: only a value that changes the effective snapshot
        // is written — inherited values are never promoted into the profile.
        ops.push({ op: 'set', path: [field], value: requested })
      }
    } else if (effective !== undefined && owned !== undefined) {
      ops.push({ op: 'unset', path: [field] })
    }
  }
  return ops
}

class RemoteTuiSettingsConfig implements TuiSettingsConfig {
  /** Stable queue identity shared by every wrapper around this mirror, so
   *  two adapters can never lose a get→modify→replace update (§2.3). */
  readonly mutationQueueKey: object
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
    this.mutationQueueKey = mirror
  }

  /** The canonical namespace only: the retired `tui-app` /
   * `split-host-pi-tui-runtime` descriptors are never a fallback. A Host that
   * does not project `pi-tui-preferences` is truthfully unavailable, so no
   * schema default can masquerade as a saved user value. */
  private settingsNamespace(): string | undefined {
    return this.mirror.namespace(TUI_SETTINGS_NS) === undefined ? undefined : TUI_SETTINGS_NS
  }

  hasNamespace(): boolean {
    return this.settingsNamespace() !== undefined
  }

  get(): TuiSettingsDoc {
    const namespace = this.settingsNamespace()
    return tuiSettingsDocOf(namespace === undefined ? undefined : this.mirror.namespace(namespace)?.value)
  }

  async replace(doc: TuiSettingsDoc): Promise<void> {
    const namespace = this.settingsNamespace()
    if (namespace === undefined) {
      throw Object.assign(
        new Error('the Host has no TUI settings namespace on this connection'),
        { code: SETTINGS_WRITE_NOT_DISPATCHED_CODE },
      )
    }
    const descriptor = this.mirror.namespace(namespace)!
    if (descriptor.value === undefined) {
      // An entry with volatile fields always projects a populated object; an
      // absent projection is unrepresentable — fail loud rather than diffing
      // every defaulted field against undefined and pinning the whole
      // document into the USER layer.
      throw Object.assign(
        new Error(`settings entry "${namespace}" exposes no form projection`),
        { code: SETTINGS_WRITE_NOT_DISPATCHED_CODE },
      )
    }
    // The ops are reconciled against THIS descriptor, so ITS revision is the
    // fence the official mutate must check: the queued write may refresh the
    // mirror first and would otherwise re-authorize this diff against a newer
    // document (silently superseding a concurrent external write).
    const ops = diffTuiSettings(descriptor.value, descriptor.user, doc)
    // `record`: this port's consumer re-reads the authority itself and classifies a
    // commit it cannot confirm as unverified, so a failed post-settlement refresh
    // must not be reported as a refusal. Track whether the actual Host RPC was
    // dispatched so pre-dispatch local rejections remain distinguishable from
    // post-dispatch unknown outcomes without relying on readback==base.
    let dispatched = false
    try {
      await this.mirror.mutate(namespace, ops, descriptor.revision, 'record', () => {
        dispatched = true
      })
    } catch (error) {
      if (!dispatched && error instanceof Error) {
        throw Object.assign(error, { code: SETTINGS_WRITE_NOT_DISPATCHED_CODE })
      }
      throw error
    }
  }
}

/* ------------------------------------------------------------------------- *
 * USER-layer footer trust + custom items.
 * ------------------------------------------------------------------------- */

/** The Direct M5 trust read, replayed from the mirrored descriptor's USER
 *  layer. A project layer can never grant trust: only `descriptor.user` is
 *  consulted, never the merged `value`. */
class RemoteFooterCommandTrust implements FooterCommandTrust {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  private descriptor(): readonly { readonly ns: string; readonly user?: unknown }[] | undefined {
    const view = this.mirror.namespace(TUI_SETTINGS_NS)
    return view === undefined ? undefined : [view]
  }

  get userFooterMode(): string | undefined {
    return resolveUserLayerFooterMode(this.descriptor(), TUI_SETTINGS_NS)
  }

  get command(): ReturnType<typeof resolveTrustedFooterCommand> {
    return resolveTrustedFooterCommand(this.descriptor(), TUI_SETTINGS_NS)
  }

  get userCommandItemActivationIds(): ReadonlySet<string> {
    return resolveUserCommandItemActivationIds(this.descriptor(), TUI_SETTINGS_NS)
  }

  get userCommandItemFallbackActivationIds(): ReadonlySet<string> {
    return resolveUserCommandItemFallbackActivationIds(this.descriptor(), TUI_SETTINGS_NS)
  }
}

class RemoteFooterCustomItems implements FooterCustomItemsConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  /** Read the USER-layer `footerCustomItems` slot; `failed` marks a
   *  descriptor/user section that cannot be read safely. */
  private readUserRaw(): { readonly value: unknown; readonly failed: boolean } {
    const descriptor = this.mirror.namespace(TUI_SETTINGS_NS)
    if (descriptor === undefined) return { value: undefined, failed: true }
    const user = descriptor.user
    if (user === undefined) return { value: undefined, failed: false }
    const section = plainRecord(user)
    if (section === undefined) return { value: undefined, failed: true }
    return { value: section.footerCustomItems, failed: false }
  }

  get(): FooterCustomItemsParseResult {
    const raw = this.readUserRaw()
    if (raw.failed) return { items: [], invalidCount: 1 }
    return parseFooterCustomItems(raw.value)
  }

  rawForPersistence(): FooterCustomItemsRaw {
    const raw = this.readUserRaw()
    if (raw.failed) return { kind: 'unavailable' }
    try {
      return { kind: 'available', value: structuredClone(raw.value) }
    } catch {
      return { kind: 'unavailable' }
    }
  }
}

/* ------------------------------------------------------------------------- *
 * Providers.
 * ------------------------------------------------------------------------- */

class RemoteProviderProfileConfig implements ProviderProfileConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  available(): boolean {
    return this.mirror.usable()
  }

  /** The merged /login options: the mirrored configurable-provider directory
   *  over its per-entry sections when present, the settings-only fallback
   *  otherwise (the same merge the Direct adapter wires). */
  listCredentialOptions(): readonly CredentialProviderOption[] {
    // The routes' credential references come from the settings namespace. A
    // failed directory read leaves the last-known ROUTES behind (after a
    // reconnect they may belong to another Host), and a failed or stale
    // settings read leaves the last-known REFERENCES behind. Neither may be
    // offered as a route→reference authority: only the builtin (whose
    // reference is a constant) stays addressable, and an explicitly typed
    // reference still resolves. The Models page reports the failure instead.
    if (this.mirror.providersFailure() !== undefined || this.mirror.readiness() !== 'ready') {
      return providerOptionsFor([], () => undefined).map(option => remoteCredentialOptionOf(option))
    }
    const directory = this.mirror.providers()
    if (directory !== undefined) {
      return providerOptionsFor(directory, entry => providerProfileProjectionOf(this.remoteProfileOf(entry)))
        .map(option => remoteCredentialOptionOf(option))
    }
    return this.settingsOnlyCatalog().options
  }

  /**
   * The ONE provider snapshot the Models page reads. The Remote mirror is
   * already ONE committed snapshot (one settings describe + one directory
   * read per generation), so the projection reads the mirror and never
   * dispatches a second wire fetch. A directory the mirror could not read
   * degrades to the settings-only fallback (the same fail-soft rule the
   * Direct adapter applies).
   */
  readCatalog(): ProviderCatalogSnapshot {
    const directory = this.mirror.providers()
    const failure = this.mirror.providersFailure()
    if (failure !== undefined) {
      // A FAILED directory read is not an empty directory: the catalog is
      // not authoritative, and the page must show the failure instead of a
      // "no providers" list.
      return { options: [], profiles: [], failure: `the provider directory could not be read: ${failure}` }
    }
    if (directory === undefined) return this.settingsOnlyCatalog()
    const rawProfiles = new Map<string, unknown>()
    for (const entry of directory) {
      if (entry.provider.length === 0 || entry.settingsNs.length === 0) continue
      rawProfiles.set(entry.provider, this.remoteProfileOf(entry))
    }
    const options = providerOptionsFor(directory, entry => providerProfileProjectionOf(this.remoteProfileOf(entry)))
      .map(option => remoteCredentialOptionOf(option))
    const profiles = options.map(option => {
      const raw = rawProfiles.get(option.route)
      // The deepseek official builtin is always addressable (the same rule
      // the Direct adapter applies).
      if (option.route === 'deepseek-official' && raw === undefined) {
        return { route: option.route, configured: true, displayName: option.label, models: [] }
      }
      return remoteProviderFactsOf(option.route, option.label, raw)
    })
    const readiness = this.mirror.readiness()
    if (readiness === 'unavailable') {
      return { options: [], profiles: [], failure: 'the configuration mirror is unavailable' }
    }
    if (readiness === 'stale') {
      // The last known values: the directory and the settings may come from
      // different generations, so the snapshot is explicitly NOT current.
      return { options, profiles, stale: true }
    }
    return { options, profiles }
  }

  /**
   * The settings-only fallback (no mirrored directory): the conventional
   * llm-pi-ai `providers` slot is the only profile location. Every profile
   * route stays a provider — a keyless profile is still a CONFIGURED
   * provider; the presence of a key is not the membership authority.
   */
  private settingsOnlyCatalog(): ProviderCatalogSnapshot {
    const section = this.mirror.namespace(PROVIDER_SETTINGS_NS)?.value
    const declared = plainRecord(plainRecord(section)?.providers)
    const entries: ProviderCatalogEntry[] = declared === undefined
      ? []
      : Object.keys(declared).map(route => ({
          provider: route,
          displayName: route,
          settingsNs: PROVIDER_SETTINGS_NS,
          settingsPath: ['providers', route],
        }))
    const options = providerOptionsFor(entries, entry => providerProfileProjectionOf(declared?.[entry.provider]))
      .map(option => remoteCredentialOptionOf(option))
    const profiles = options.map(option => {
      const raw = declared?.[option.route]
      // The deepseek official builtin is always addressable (the same rule
      // the Direct adapter applies).
      if (option.route === 'deepseek-official' && raw === undefined) {
        return { route: option.route, configured: true, displayName: option.label, models: [] }
      }
      return remoteProviderFactsOf(option.route, option.label, raw)
    })
    return { options, profiles }
  }

  /** One directory entry's profile value, read from the mirror's ONE
   *  committed snapshot (no wire dispatch). */
  private remoteProfileOf(entry: ProviderCatalogEntry): unknown {
    const section = this.mirror.namespace(entry.settingsNs)?.value
    return entry.settingsPath.length === 0 ? section : getPath(section, entry.settingsPath)
  }

  readProfile(route: string): ProviderProfileFacts {
    const directory = this.mirror.providers()
    if (directory !== undefined) {
      const entry = directory.find(candidate => candidate.provider === route)
      if (entry !== undefined) {
        const section = this.mirror.namespace(entry.settingsNs)?.value
        const profile = entry.settingsPath.length === 0 ? section : getPath(section, entry.settingsPath)
        return remoteProviderFactsOf(route, entry.displayName, profile)
      }
    }
    const section = this.mirror.namespace(PROVIDER_SETTINGS_NS)?.value as
      | { providers?: Record<string, unknown> }
      | undefined
    return remoteProviderFactsOf(route, route, section?.providers?.[route])
  }

  configGuide(): ProviderConfigGuide {
    // The wire carries no profile-file path; the UI states that manual-edit
    // guidance is unavailable on this backend instead of guessing one.
    return {}
  }

  async writeProfile(route: string, profile: Record<string, unknown>): Promise<void> {
    // The ONE profile-slot rule gates the write: the conventional
    // llm-pi-ai `providers.<route>` slot, for a valid non-builtin route.
    if (!canProvisionKeylessProfile(PROVIDER_SETTINGS_NS, ['providers', route], route)) {
      throw new Error('invalid provider route')
    }
    // The create is CONDITIONAL (the same rule the Direct adapter applies):
    // ONE CURRENT read decides both the route's absence and the revision the
    // write is checked against. A profile configured in between is refused by
    // the Host's revision guard instead of being overwritten.
    await this.mirror.ensureCurrent()
    const descriptor = this.mirror.namespace(PROVIDER_SETTINGS_NS)
    if (getPath(descriptor?.value, ['providers', route]) !== undefined) {
      throw new Error(`provider route "${route}" already exists`)
    }
    await this.mirror.mutate(PROVIDER_SETTINGS_NS, [
      { op: 'set', path: ['providers', route], value: profile },
    ], descriptor?.revision)
  }

  async writeKeylessProfile(route: string): Promise<{ kind: 'written' } | { kind: 'skipped'; reason: string }> {
    if (route === 'deepseek-official') {
      // The builtin has no provider-profile slot; refuse EXPLICITLY before
      // any path resolution (the same reason string as Direct).
      return { kind: 'skipped', reason: 'the deepseek official builtin has no provider-profile slot' }
    }
    if (!PROVIDER_ROUTE_PATTERN.test(route)) throw new Error('invalid provider route')
    // Refresh first so the route's location is resolved from the CURRENT
    // directory, never a stale one.
    await this.mirror.ensureCurrent()
    const directory = this.mirror.providers()
    if (directory === undefined) {
      // The directory is not mirrored (its read degraded): the conventional
      // llm-pi-ai slot applies, exactly like Direct's settings-only fallback.
      // ONE current read: the route's profile presence AND the revision the
      // write is checked against. A profile that appeared in the meantime is
      // NOT overwritten — the write is skipped and the caller re-reads.
      const descriptor = this.mirror.namespace(PROVIDER_SETTINGS_NS)
      if (getPath(descriptor?.value, ['providers', route]) !== undefined) {
        return { kind: 'skipped', reason: `provider route "${route}" already has a profile` }
      }
      await this.mirror.mutate(PROVIDER_SETTINGS_NS, [
        { op: 'set', path: ['providers', route], value: {} },
      ], descriptor?.revision)
      return { kind: 'written' }
    }
    const entry = directory.find(candidate => candidate.provider === route)
    if (entry === undefined) {
      // A directory race between the catalog read and the authorization
      // completion must never fall back to a guessed slot — report the skip.
      return { kind: 'skipped', reason: `no configurable-provider entry for ${route}` }
    }
    const path = [...entry.settingsPath]
    // The directory metadata is validated against the SAME adapter-owned rule
    // the option flag uses: a hostile/malformed entry can never redirect the
    // write to an arbitrary namespace or path.
    if (!canProvisionKeylessProfile(entry.settingsNs, path, route)) {
      return { kind: 'skipped', reason: `hostile or malformed directory entry for ${route}` }
    }
    // ONE current read (see the conventional slot above): the write never
    // overwrites a profile that exists now, and the revision fences a
    // concurrent change between the check and the write.
    const descriptor = this.mirror.namespace(entry.settingsNs)
    if (getPath(descriptor?.value, path) !== undefined) {
      return { kind: 'skipped', reason: `provider route "${route}" already has a profile` }
    }
    await this.mirror.mutate(entry.settingsNs, [
      { op: 'set', path, value: {} },
    ], descriptor?.revision)
    return { kind: 'written' }
  }
}

/* ------------------------------------------------------------------------- *
 * Credentials (references and stored records).
 * ------------------------------------------------------------------------- */

/** The stable code of a record delete whose Host settlement the Client could
 *  not observe. The outcome is UNKNOWN: the Host may have committed the delete,
 *  so nothing may claim it failed and nothing may retry it automatically. */
export const RECORD_DELETE_UNCONFIRMED_CODE = 'RECORD_DELETE_UNCONFIRMED'

/** One record delete that was dispatched but never settled observably.
 *
 *  The UI reads the stable `code` structurally (never this class), so the
 *  presentation layer stays independent of the Remote adapter. */
export class RecordDeleteUnconfirmedError extends Error {
  readonly code = RECORD_DELETE_UNCONFIRMED_CODE

  constructor(detail: string) {
    super(`the stored credential record delete outcome is unconfirmed: ${detail}`)
    this.name = 'RecordDeleteUnconfirmedError'
  }
}

class RemoteCredentialConfig implements CredentialConfig {
  private readonly credentials: RemoteCredentialsRemotes
  private readonly records: PiTuiCredentialRecordsNamespace | undefined
  private readonly generation: RemoteConnectionGenerationSource
  private readonly on: RemoteConfigEventsSource['$on']
  private readonly writeLifetime: RemoteConfigWriteLifetime
  /** Every active listener subscription, so dispose() releases them once. */
  private readonly active = new Set<() => void>()

  constructor(
    credentials: RemoteCredentialsRemotes,
    records: PiTuiCredentialRecordsNamespace | undefined,
    on: RemoteConfigEventsSource['$on'],
    generation: RemoteConnectionGenerationSource,
    writeLifetime: RemoteConfigWriteLifetime,
  ) {
    this.credentials = credentials
    this.records = records
    this.on = on
    this.generation = generation
    this.writeLifetime = writeLifetime
  }

  available(): boolean {
    return this.generation.getSnapshot() !== undefined
  }

  /**
   * The generation fence for READ results: a Remote async read must re-check
   * the Connection generation before it can mutate visible state, so a
   * describe that completed against a replaced Host is never presented as
   * the current configuration.
   *
   * It is NOT applied to the credential WRITES: once `set`/`unset` has been
   * dispatched, its settlement is a real Host fact classified from the Host
   * result alone (frozen §9.1 "Host settlements stay real"; M3-6 PR2 §16.3
   * "DO NOT reinterpret solely from B"). A generation replacement after
   * dispatch loses only the old surface's presentation ownership.
   */
  private fence(captured: RemoteConnectionGeneration | undefined): void {
    if (captured === undefined || !Object.is(captured, this.generation.getSnapshot())) {
      throw new SupersededReadError('the credential result belongs to a replaced Connection generation')
    }
  }

  /**
   * The PRE-dispatch gate for the credential writes: with no current
   * Connection generation the write provably never left (§9.3 pre-dispatch
   * unavailable). Nothing is checked after dispatch.
   */
  private requireDispatchableGeneration(): void {
    if (this.generation.getSnapshot() === undefined) {
      throw new SupersededReadError('the credential write was not dispatched: no current Connection generation')
    }
  }

  async setReference(ref: string, secret: string): Promise<void> {
    this.requireDispatchableGeneration()
    // Accepted-work lifetime: a dispatched credential write is persisted Host
    // configuration too, so the Client reload gate must observe it.
    const endWrite = this.writeLifetime.begin()
    try {
      const result = await settledResult(this.credentials.set(ref, secret))
      // DISPATCHED: the Host result is the settlement authority — never
      // reclassified because the transport generation rolled over.
      if (!result.ok) throw new Error(`credentials.set(${ref}) failed: ${remoteFailureMessage(result.error)}`)
    } finally {
      endWrite()
    }
  }

  async unsetReference(ref: string): Promise<void> {
    this.requireDispatchableGeneration()
    const endWrite = this.writeLifetime.begin()
    try {
      const result = await settledResult(this.credentials.unset(ref))
      if (!result.ok) throw new Error(`credentials.unset(${ref}) failed: ${remoteFailureMessage(result.error)}`)
    } finally {
      endWrite()
    }
  }

  async describeReference(ref: string): Promise<{ configured: boolean; source?: string }> {
    const captured = this.generation.getSnapshot()
    const result = await settledResult(this.credentials.describe([ref]))
    // A read from a replaced Host must not be presented as the current
    // configuration (the /logout picker degrades a throwing describe to
    // "not configured" — fail closed, never a stale row).
    this.fence(captured)
    if (!result.ok) throw new Error(`credentials.describe(${ref}) failed: ${remoteFailureMessage(result.error)}`)
    const info = result.value?.[ref]
    if (info === undefined) return { configured: false }
    return {
      configured: info.configured === true,
      ...typeof info.source === 'string' ? { source: info.source } : {},
    }
  }

  /**
   * The official generated reference Remote never enumerates or deletes stored
   * RECORDS (`credentials/describe|set|unset` address REFERENCE names only, and
   * the two key grammars are disjoint). M6-1 F7B adds the private
   * `piTuiCredentialRecords` namespace for exactly those two operations: a
   * mounted namespace is the CAPABILITY, and the Host's official
   * `ctx.credentials` store remains the metadata/delete authority. Without the
   * namespace this method still REJECTS with a truthful message rather than
   * faking an empty list.
   */
  async listRecords(): Promise<readonly { key: string; kind?: string }[]> {
    const records = this.requireRecordsNamespace()
    // The read belongs to the Host that answers it: with no current Connection
    // generation there is nothing to ask, and a result that completes after a
    // replacement must never be presented as the current Host's list.
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      throw new SupersededReadError('the stored credential record list was not read: no current Connection generation')
    }
    const result = await settledResult(records.list())
    // The fence runs BEFORE the result branch: an OLD empty list, an old
    // failure and an old success are all equally superseded.
    this.fence(captured)
    if (!result.ok) {
      throw new Error(`piTuiCredentialRecords.list failed: ${remoteFailureMessage(result.error)}`)
    }
    // Detached, exact metadata only: any extra field or invalid row fails the
    // whole result instead of being filtered into a false "complete" list.
    const metadata: readonly CredentialRecordMetadata[] = parsePiTuiCredentialRecordList(result.value)
    return metadata
  }

  recordsSupported(): boolean {
    // The mounted private namespace IS the capability. It is NOT a claim that
    // the Host store has records, that the Host is online, or that a delete can
    // succeed: a mounted namespace whose read fails stays SUPPORTED with a
    // failed read (the UI must not turn that into "cannot list records").
    return this.records !== undefined
  }

  /**
   * Delete exactly one record through the official Host store.
   *
   * The key is validated against the official wire grammar BEFORE dispatch, so
   * an invalid key is never sent. Once dispatched, the call is bracketed by the
   * accepted-write lifetime (a Client reload must observe it), made EXACTLY
   * once, and never replayed. Only a definite pre-invocation refusal
   * (`gateway/bad-request`) may be reported as a normal failure; a lost ACK,
   * `gateway/cancelled`, `gateway/internal`, a transport throw or a result
   * rejection all leave the commit unproven and surface as
   * `RECORD_DELETE_UNCONFIRMED`.
   */
  async deleteRecord(key: string): Promise<void> {
    const records = this.requireRecordsNamespace()
    const exact = parsePiTuiCredentialRecordKey(key)
    this.requireDispatchableGeneration()
    const endWrite = this.writeLifetime.begin()
    try {
      const result = await settledResult(records.delete(exact))
      if (result.ok) return
      const code = remoteFailureCode(result.error)
      const message = remoteFailureMessage(result.error)
      if (code === 'gateway/bad-request') {
        throw new Error(`piTuiCredentialRecords.delete(${exact}) was rejected: ${message}`)
      }
      throw new RecordDeleteUnconfirmedError(message)
    } finally {
      // Every path — success, definite refusal, unconfirmed, throw — releases
      // the accepted-write lifetime exactly once.
      endWrite()
    }
  }

  /** The mounted record namespace, or the truthful capability refusal. */
  private requireRecordsNamespace(): PiTuiCredentialRecordsNamespace {
    const records = this.records
    if (records === undefined) {
      throw new Error(
        'the Remote credentials backend cannot address stored credential records: the private record namespace is not mounted',
      )
    }
    return records
  }

  onChanged(listener: () => void): () => void {
    let disposed = false
    const offReference = this.on('credentials/reference-updated', () => { listener() })
    const offRecord = this.on('credentials/record-updated', () => { listener() })
    const unsubscribe = (): void => {
      // Disposed EXACTLY once: the returned disposer and dispose() may both
      // run (teardown plus a caller's own cleanup) and must not double-off.
      if (disposed) return
      disposed = true
      offReference()
      offRecord()
      this.active.delete(unsubscribe)
    }
    this.active.add(unsubscribe)
    return unsubscribe
  }

  /** Release every active listener subscription exactly once. */
  dispose(): void {
    for (const unsubscribe of [...this.active]) unsubscribe()
  }
}

/* ------------------------------------------------------------------------- *
 * Permissions.
 * ------------------------------------------------------------------------- */

class RemotePermissionConfig implements PermissionConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly commands: RemoteCommandsSource

  constructor(mirror: RemoteConfigMirror, commands: RemoteCommandsSource) {
    this.mirror = mirror
    this.commands = commands
  }

  presetNames(): readonly string[] | undefined {
    return this.mirror.permissionPresetNames()
  }

  catalogFailure(): string | undefined {
    return this.mirror.permissionCatalogFailure()
  }

  defaultPreset(): string | undefined {
    // The settings `permission.defaultPreset` section is the user preference;
    // the catalog's `defaultPreset` is the deployment default the preference
    // shadows. Merged = the settings value when present, else the catalog.
    const section = plainRecord(this.mirror.namespace(PERMISSION_SETTINGS_NS)?.value)
    const configured = section?.defaultPreset
    if (typeof configured === 'string' && configured !== '') return configured
    return this.mirror.permissionDefaultPreset()
  }

  async setDefaultPreset(name: string): Promise<void> {
    await this.mirror.mutate(PERMISSION_SETTINGS_NS, [
      { op: 'set', path: ['defaultPreset'], value: name },
    ])
  }

  async applyPermissionPreset(
    sessionId: string,
    presetId: string,
    signal: AbortSignal,
  ): Promise<PermissionPresetApplyOutcome> {
    // The preset id is validated against the composed catalog BEFORE it
    // reaches the official command line: an unknown (or hostile) id can never
    // be interpolated into an arbitrary /permission invocation.
    const names = this.presetNames()
    if (names === undefined || this.catalogFailure() !== undefined || !names.includes(presetId)) {
      return { kind: 'unavailable', cause: 'permission' }
    }
    const result = await this.commands.execute(sessionId, `/permission ${presetId}`, [], signal)
    if (!result.ok) {
      // §6.3: a post-dispatch failure is NOT proof the switch did not
      // happen. A cancellation-shaped settle (the command was already on the
      // wire when it was cancelled) and any unclassifiable transport failure
      // are INDETERMINATE — observable as such, never silently downgraded
      // to `unavailable`, never retried (plan §6.3/§15.6; the same
      // post-dispatch vocabulary the HostCommandPort uses).
      const code = remoteFailureCode(result.error)
      if (code !== undefined && !isRemoteBusinessRefusalCode(code)) {
        return {
          kind: 'indeterminate',
          reason: code === 'gateway/cancelled'
            ? 'the permission switch was dispatched but cancelled before its result arrived'
            : remoteFailureMessage(result.error),
        }
      }
      return { kind: 'unavailable', cause: 'permission' }
    }
    // `undefined` is the official "no matching command" result: the preset
    // was not switched, so this is not an applied outcome.
    if (result.value === undefined) return { kind: 'unavailable', cause: 'permission' }
    return { kind: 'applied' }
  }
}

/* ------------------------------------------------------------------------- *
 * Preset default + subagent settings.
 * ------------------------------------------------------------------------- */

class RemotePresetDefaultConfig implements PresetDefaultConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  available(): boolean {
    return this.mirror.usable()
  }

  get(): string | undefined {
    // The saved user preference shadows the roster's own default.
    const section = plainRecord(this.mirror.namespace(PRESET_REGISTRY_NS)?.value)
    const selected = section?.selectedDefault
    if (typeof selected === 'string' && selected !== '') return selected
    return this.mirror.presetRosterDefault()
  }

  rosterFailure(): string | undefined {
    return this.mirror.presetRosterFailure()
  }

  async set(id: string): Promise<void> {
    await this.mirror.mutate(PRESET_REGISTRY_NS, [
      { op: 'set', path: ['selectedDefault'], value: id },
    ])
  }

  /**
   * SUX-08: the guarded decision read for the Computer Use page. Only a
   * CURRENT committed mirror read owns a writable authority identity; a
   * merely readable last-known value (or a connection without settings) is
   * Unavailable, never a write authorization.
   */
  readDecision(): PresetDefaultDecision | undefined {
    if (this.mirror.readiness() !== 'ready') return undefined
    // A failed roster read leaves only a LAST-KNOWN default; it cannot
    // authorize a guarded write.
    if (this.mirror.presetRosterFailure() !== undefined) return undefined
    const generation = this.mirror.readyGeneration()
    if (generation === undefined) return undefined
    const view = this.mirror.namespace(PRESET_REGISTRY_NS)
    if (view === undefined || !validRemoteSettingsRevision(view.revision)) return undefined
    const value = this.get()
    if (value === undefined) return undefined
    return { generation, revision: view.revision, value }
  }

  /**
   * SUX-08: ONE guarded `selectedDefault` mutation through the shared mirror
   * queue. `mutateRemoteSection` re-proves the captured generation and the
   * exact revision before queue admission AND again at the queue head before
   * the official mutation, so a queued decision whose Host/revision changed
   * behind a predecessor dispatches nothing and is never rebased.
   */
  async setGuarded(id: string, decision: PresetDefaultDecision, stillCurrent?: () => boolean): Promise<SectionMutationOutcome> {
    if (this.mirror.namespace(PRESET_REGISTRY_NS) === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${PRESET_REGISTRY_NS}" is not available in this deployment` }
    }
    return mutateRemoteSection(
      this.mirror,
      PRESET_REGISTRY_NS,
      [{ op: 'set', path: ['selectedDefault'], value: id }],
      decision.revision,
      decision.generation,
      // The shared mirror queue may hold this write behind an unrelated
      // settings mutation; the caller's CUA observation must still be current
      // at the ACTUAL queue head, not merely when the decision was painted.
      stillCurrent === undefined ? undefined : {
        beforeDispatch: () => {
          if (!stillCurrent()) {
            throw Object.assign(new Error('the Computer Use observation changed before dispatch'), { code: 'settings/writer-superseded' })
          }
        },
      },
    )
  }
}

type RemoteSnapshotRead =
  | { readonly kind: 'ready'; readonly generation: object }
  | { readonly kind: 'unavailable' | 'unreadable'; readonly reason: string }

/** ONE currentness proof of the shared mirror, shared by every typed section
 *  read so a snapshot never mixes generations. */
function readRemoteSnapshot(mirror: RemoteConfigMirror): RemoteSnapshotRead {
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

function projectRemoteView<T extends object>(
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

function readRemoteSection<T extends object>(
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

/** Follow dsh-web's served-bound shell selection: the Host's served namespace
 *  set decides the row, with `pwsh-sandbox` preferred when both are served. */
const SHELL_EXECUTOR_ROWS: readonly { readonly executor: HostShellExecutor; readonly namespace: string }[] = [
  { executor: 'pwsh', namespace: 'pwsh-sandbox' },
  { executor: 'bash', namespace: 'bash-sandbox' },
]

function readRemoteShellExecutionSection(mirror: RemoteConfigMirror): SectionRead<ShellExecutionSettings> {
  const snapshot = readRemoteSnapshot(mirror)
  if (snapshot.kind !== 'ready') return snapshot
  const active = SHELL_EXECUTOR_ROWS.find(row => mirror.namespace(row.namespace) !== undefined)
  if (active === undefined) {
    return { kind: 'unavailable', reason: 'no active Host shell executor settings row is mounted' }
  }
  return projectRemoteView(snapshot.generation, mirror.namespace(active.namespace)!, projectShellExecutionSettings(active.executor))
}

/** The narrow opt-in seam the Web owner needs on the existing typed helper:
 *  one queue-turn fresh observation and one synchronous domain guard after the
 *  helper's own generation/revision checks but before `dispatchAdmitted`.
 *  Every other section caller omits it and keeps the historical behavior. */
interface RemoteSectionMutationSeam {
  readonly freshObservation?: boolean
  readonly beforeDispatch?: (
    descriptor: RemoteSettingsNamespaceView,
    queuedRevision: number | undefined,
  ) => void
}

async function mutateRemoteSection(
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

class RemoteSubagentLimitsConfig implements SubagentLimitsConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): SectionRead<SubagentLimits> {
    return readRemoteSection(this.mirror, SUBAGENT_LIMITS_NS, projectSubagentLimits)
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    patch: SectionPatch<SubagentLimits>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    const ops: RemoteSettingsPathOp[] = []
    for (const field of ['maxDepth', 'maxActiveSubagents'] as const) {
      const edit = patch[field]
      if (edit === undefined) continue
      ops.push(edit.kind === 'reset'
        ? { op: 'unset', path: [field] }
        : { op: 'set', path: [field], value: edit.value })
    }
    return mutateRemoteSection(this.mirror, SUBAGENT_LIMITS_NS, ops, expectedRevision, generation)
  }
}

class RemoteSubagentModelSelectionConfig implements SubagentModelSelectionConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): SectionRead<SubagentModelSelection> {
    return readRemoteSection(this.mirror, SUBAGENT_SETTINGS_NS, projectSubagentModelSelection)
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    patch: SectionPatch<SubagentModelSelection>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    const ops: RemoteSettingsPathOp[] = []
    if (patch.enabled !== undefined) {
      ops.push(patch.enabled.kind === 'reset'
        ? { op: 'unset', path: ['enabled'] }
        : { op: 'set', path: ['enabled'], value: patch.enabled.value })
    }
    if (patch.allowedModels !== undefined) {
      ops.push(patch.allowedModels.kind === 'reset'
        ? { op: 'unset', path: ['allowedModels'] }
        : { op: 'set', path: ['allowedModels'], value: patch.allowedModels.value.map(route => ({ ...route })) })
    }
    if (patch.defaultModel !== undefined) {
      ops.push(patch.defaultModel.kind === 'reset' || patch.defaultModel.value === undefined
        ? { op: 'unset', path: ['defaultModel'] }
        : { op: 'set', path: ['defaultModel'], value: { provider: patch.defaultModel.value.provider, model: patch.defaultModel.value.model } })
    }
    return mutateRemoteSection(this.mirror, SUBAGENT_SETTINGS_NS, ops, expectedRevision, generation)
  }
}

class RemoteAgentLoopSettingsConfig implements AgentLoopSettingsConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): SectionRead<AgentLoopSettings> {
    return readRemoteSection(this.mirror, AGENT_LOOP_NS, projectAgentLoopSettings)
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    patch: SectionPatch<AgentLoopSettings>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    const ops: RemoteSettingsPathOp[] = []
    if (patch.maxParallelToolCalls !== undefined) {
      ops.push(patch.maxParallelToolCalls.kind === 'reset'
        ? { op: 'unset', path: ['maxParallelToolCalls'] }
        : { op: 'set', path: ['maxParallelToolCalls'], value: patch.maxParallelToolCalls.value })
    }
    return mutateRemoteSection(this.mirror, AGENT_LOOP_NS, ops, expectedRevision, generation)
  }
}

/** The two numeric caps of the Host's ACTIVE shell executor row. The row is
 *  chosen from the mirrored Host namespaces; the Client OS is never consulted. */
class RemoteShellExecutionSettingsConfig implements ShellExecutionSettingsConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): SectionRead<ShellExecutionSettings> {
    return readRemoteShellExecutionSection(this.mirror)
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    patch: SectionPatch<ShellExecutionSettings>,
    expectedRevision: number,
    generation: object,
    expectedExecutor: HostShellExecutor,
  ): Promise<SectionMutationOutcome> {
    if (patch.executor !== undefined) {
      return { kind: 'rejected', reason: 'the Host shell executor identity is a Host observation, not an editable setting' }
    }
    // Re-prove the served-bound Host row before dispatch: never write the
    // other namespace from a Client-side guess or a stale generation.
    const current = readRemoteShellExecutionSection(this.mirror)
    if (current.kind !== 'ready' || !Object.is(current.generation, generation)) {
      return { kind: 'rejected', reason: 'the Host shell settings are no longer current; refresh before saving' }
    }
    if (current.effective.executor !== expectedExecutor) {
      return { kind: 'rejected', reason: 'the Host served shell row changed; refresh before saving' }
    }
    const namespace = SHELL_EXECUTOR_ROWS.find(row => row.executor === current.effective.executor)!.namespace
    const ops: RemoteSettingsPathOp[] = []
    for (const field of ['timeoutMs', 'maxOutputBytes'] as const) {
      const edit = patch[field]
      if (edit === undefined) continue
      ops.push(edit.kind === 'reset'
        ? { op: 'unset', path: [field] }
        : { op: 'set', path: [field], value: edit.value })
    }
    return mutateRemoteSection(this.mirror, namespace, ops, expectedRevision, generation)
  }
}

class RemoteSessionLogUploadConfig implements SessionLogUploadConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): SectionRead<SessionLogUpload> {
    // An absent namespace hides the General row even on a stale mirror. A
    // last-known namespace stays visible as an explicit non-current fact;
    // `readRemoteSection` then reports it unreadable, never as a current Off.
    if (this.mirror.namespace(SESSION_LOG_UPLOAD_NS) === undefined) {
      return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    }
    return readRemoteSection(this.mirror, SESSION_LOG_UPLOAD_NS, projectSessionLogUpload)
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    patch: SectionPatch<SessionLogUpload>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    const ops: RemoteSettingsPathOp[] = []
    if (patch.enabled !== undefined) {
      ops.push(patch.enabled.kind === 'reset'
        ? { op: 'unset', path: ['enabled'] }
        : { op: 'set', path: ['enabled'], value: patch.enabled.value })
    }
    return mutateRemoteSection(this.mirror, SESSION_LOG_UPLOAD_NS, ops, expectedRevision, generation)
  }
}

class RemoteActionCardsConfig implements ActionCardsConfigPort {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  read(): SectionRead<ActionCardsConfig> {
    // An absent namespace hides the Settings row even on a stale mirror; a
    // last-known namespace stays visible as an explicit non-current fact.
    if (this.mirror.namespace(ACTION_CARDS_NS) === undefined) {
      return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    }
    return readRemoteSection(this.mirror, ACTION_CARDS_NS, projectActionCards)
  }

  async setEnabled(enabled: boolean, expectedRevision: number, expectedGeneration: object): Promise<SectionMutationOutcome> {
    return mutateRemoteSection(
      this.mirror,
      ACTION_CARDS_NS,
      [{ op: 'set', path: ['enabled'], value: enabled }],
      expectedRevision,
      expectedGeneration,
    )
  }
}

class RemoteAgentTeamDefaultConfig implements AgentTeamDefaultConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  read(): SectionRead<AgentTeamDefault> {
    // An absent namespace hides the Settings row even on a stale mirror; a
    // last-known namespace stays visible as an explicit non-current fact.
    if (this.mirror.namespace(AGENT_TEAM_NS) === undefined) {
      return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    }
    return readRemoteSection(this.mirror, AGENT_TEAM_NS, projectAgentTeamDefault)
  }

  async setDefaultEnabled(enabled: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome> {
    return mutateRemoteSection(
      this.mirror,
      AGENT_TEAM_NS,
      [{ op: 'set', path: ['defaultEnabled'], value: enabled }],
      expectedRevision,
      generation,
    )
  }
}

/** Whether a settings namespace names one auxiliary task override row. */
function isAuxiliaryTaskNamespace(ns: string): boolean {
  return ns.startsWith(AUXILIARY_MODEL_SLOT_PREFIX) && ns.length > AUXILIARY_MODEL_SLOT_PREFIX.length
}

/** The exact path ops one auxiliary model intent sends. A model change clears
 * the row's reasoning effort in the same atomic batch. */
function auxiliaryMutationOps<TModel extends AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice>(
  mutation: AuxiliaryModelMutation<TModel>,
): RemoteSettingsPathOp[] | undefined {
  switch (mutation.kind) {
    case 'set-model': {
      const model = mutation.model
      if (typeof model === 'string') {
        if (model === '') return undefined
        return [
          { op: 'set', path: ['model'], value: model },
          { op: 'unset', path: ['reasoningEffort'] },
        ]
      }
      if (model.provider === '' || model.model === '') return undefined
      return [
        { op: 'set', path: ['model'], value: { provider: model.provider, model: model.model } },
        { op: 'unset', path: ['reasoningEffort'] },
      ]
    }
    case 'set-effort':
      if (mutation.reasoningEffort === '') return undefined
      return [{ op: 'set', path: ['reasoningEffort'], value: mutation.reasoningEffort }]
    case 'clear-effort':
      return [{ op: 'unset', path: ['reasoningEffort'] }]
  }
}

class RemoteAuxiliaryModelsConfig implements AuxiliaryModelsConfigPort {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  readDefault(): SectionRead<AuxiliaryDefaultPreference> {
    // An absent namespace hides the Settings row even on a stale mirror; a
    // last-known namespace stays visible as an explicit non-current fact.
    if (this.mirror.namespace(AUXILIARY_MODEL_NS) === undefined) {
      return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    }
    return readRemoteSection(this.mirror, AUXILIARY_MODEL_NS, projectAuxiliaryDefault)
  }

  readTask(settingsNs: string): SectionRead<AuxiliaryTaskPreferenceValue> {
    if (!isAuxiliaryTaskNamespace(settingsNs)) {
      return { kind: 'unavailable', reason: 'invalid auxiliary task namespace' }
    }
    if (this.mirror.namespace(settingsNs) === undefined) {
      return { kind: 'unavailable', reason: 'the official Host settings section is not mounted' }
    }
    return readRemoteSection(this.mirror, settingsNs, projectAuxiliaryTask)
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutateDefault(
    mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    const ops = auxiliaryMutationOps(mutation)
    if (ops === undefined) return { kind: 'rejected', reason: 'the auxiliary model choice is not valid' }
    return mutateRemoteSection(this.mirror, AUXILIARY_MODEL_NS, ops, expectedRevision, generation)
  }

  async mutateTask(
    settingsNs: string,
    mutation: AuxiliaryModelMutation<AuxiliaryTaskModelChoice>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    if (!isAuxiliaryTaskNamespace(settingsNs)) {
      return { kind: 'rejected', reason: 'invalid auxiliary task namespace' }
    }
    const ops = auxiliaryMutationOps(mutation)
    if (ops === undefined) return { kind: 'rejected', reason: 'the auxiliary model choice is not valid' }
    return mutateRemoteSection(this.mirror, settingsNs, ops, expectedRevision, generation)
  }
}

/**
 * The Remote visual-tools switch: the mirrored `pi-tui-visual-tools` form
 * section over the official generated settings remote. The write is a
 * revision-checked path mutation and the mirror's post-settlement refresh is
 * the only new authority — the mutate reply is never trusted as the new value.
 *
 * The Host registry itself is not observable on the wire, so `applied` stays
 * `undefined`: the UI may present the committed configuration but must not
 * claim the runtime registration took effect.
 */
class RemoteVisualToolsConfig implements VisualToolsConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  read(): VisualToolsState | undefined {
    const view = this.mirror.namespace(VISUAL_TOOLS_NS)
    if (view === undefined) return undefined
    const value = plainRecord(view.value)
    const enabled = value?.enabled
    // A missing/non-boolean projection is unreadable, never the default.
    if (typeof enabled !== 'boolean') return undefined
    const revision = view.revision
    // Without the read revision the decision cannot be submitted conditionally;
    // report the section unreadable rather than allowing a silent overwrite.
    if (!validRemoteSettingsRevision(revision)) return undefined
    const user = plainRecord(view.user)
    // The value/revision may be the last-known projection of a stale mirror;
    // only a CURRENT committed read owns a writable Host authority identity.
    const generation = this.mirror.readyGeneration()
    return {
      enabled,
      revision,
      generation,
      userOverridden: user?.enabled !== undefined,
      applied: undefined,
    }
  }

  async setEnabled(enabled: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome> {
    if (this.mirror.namespace(VISUAL_TOOLS_NS) === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${VISUAL_TOOLS_NS}" is not available in this deployment` }
    }
    if (this.mirror.namespace(VISUAL_TOOLS_NS)?.value === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${VISUAL_TOOLS_NS}" exposes no form projection` }
    }
    // `mutateRemoteSection` re-checks the generation before the write is even
    // enqueued and AGAIN inside the same serialized queue before dispatch, so
    // a decision made against Host A can never become a write against Host B.
    return mutateRemoteSection(
      this.mirror,
      VISUAL_TOOLS_NS,
      [{ op: 'set', path: ['enabled'], value: enabled }],
      expectedRevision,
      generation,
    )
  }
}

/** The official ui-cua configuration shares the existing settings mirror and writer. */
class RemoteComputerUseConfig implements ComputerUseConfig {
  constructor(private readonly mirror: RemoteConfigMirror) {}

  async readFresh() {
    await this.mirror.describeFresh()
    const view = this.mirror.namespace('ui-cua')
    const enabled = plainRecord(view?.value)?.enabled
    const generation = this.mirror.readyGeneration()
    if (view === undefined || typeof enabled !== 'boolean'
      || !validRemoteSettingsRevision(view.revision) || generation === undefined) return undefined
    return { enabled, revision: view.revision, generation }
  }

  async setEnabled(enabled: boolean, decision: { readonly revision: number; readonly generation: object }, stillCurrent: () => boolean): Promise<SectionMutationOutcome> {
    return mutateRemoteSection(this.mirror, 'ui-cua', [{ op: 'set', path: ['enabled'], value: enabled }],
      decision.revision, decision.generation, {
        beforeDispatch: () => {
          if (!stillCurrent()) {
            throw Object.assign(new Error('the Computer Use observation changed before dispatch'), { code: 'settings/writer-superseded' })
          }
        },
      })
  }
}

/** The official profile entry id of the Host row that owns the Web startup
 *  preference (its Loader row id is also its Settings namespace). */
const WEB_STARTUP_PREFERENCE_NS = 'pi-tui-web-preferences'

/**
 * Project the optional four-field network view of `pi-tui-web-preferences`.
 * An older Host schema lacks these fields, so an incomplete projection is
 * `undefined` (the existing `autoStart` controls stay readable) instead of a
 * fabricated default.
 */
function projectRemoteNetworkPreference(
  value: unknown,
  user: unknown,
): RemoteNetworkPreferenceState | undefined {
  const record = plainRecord(value)
  const userRecord = plainRecord(user)
  if (record === undefined) return undefined
  const bindHost = record.bindHost
  const port = record.port
  const publicUrl = record.publicUrl
  const trustedHosts = record.trustedHosts
  if (typeof bindHost !== 'string') return undefined
  if (!(port === 'auto' || (typeof port === 'number' && Number.isInteger(port) && port >= 0 && port <= 65535))) return undefined
  if (typeof publicUrl !== 'string') return undefined
  if (!Array.isArray(trustedHosts) || trustedHosts.some(entry => typeof entry !== 'string')) return undefined
  return {
    bindHost,
    port,
    publicUrl,
    trustedHosts: [...trustedHosts],
    userOverridden: {
      bindHost: userRecord?.bindHost !== undefined,
      port: userRecord?.port !== undefined,
      publicUrl: userRecord?.publicUrl !== undefined,
      trustedHosts: userRecord?.trustedHosts !== undefined,
    },
  }
}

/**
 * The Remote Web startup preference: the mirrored `pi-tui-web-preferences` form
 * section over the official generated settings remote. The write is a
 * revision-checked path mutation and the mirror's post-settlement refresh is
 * the only new authority — the mutate reply is never trusted as the new value.
 *
 * It reads the preference only: the CURRENT Host's Web state has no settings
 * projection and stays the private `piTuiWebAccess` service's authority.
 */
class RemoteWebStartupPreferenceConfig implements WebStartupPreferenceConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  read(): WebStartupPreferenceState | undefined {
    const view = this.mirror.namespace(WEB_STARTUP_PREFERENCE_NS)
    if (view === undefined) return undefined
    const value = plainRecord(view.value)
    const autoStart = value?.autoStart
    // A missing/non-boolean projection is unreadable, never the default.
    if (typeof autoStart !== 'boolean') return undefined
    const revision = view.revision
    // Without the read revision the decision cannot be submitted conditionally;
    // report the section unreadable rather than allowing a silent overwrite.
    if (!validRemoteSettingsRevision(revision)) return undefined
    const user = plainRecord(view.user)
    // The value/revision may be the last-known projection of a stale mirror;
    // only a CURRENT committed read owns a writable Host authority identity.
    const generation = this.mirror.readyGeneration()
    const network = projectRemoteNetworkPreference(view.value, view.user)
    return {
      autoStart,
      revision,
      generation,
      userOverridden: user?.autoStart !== undefined,
      ...(network === undefined ? {} : { network }),
    }
  }

  async setAutoStart(value: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome> {
    if (this.mirror.namespace(WEB_STARTUP_PREFERENCE_NS) === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${WEB_STARTUP_PREFERENCE_NS}" is not available in this deployment` }
    }
    if (this.mirror.namespace(WEB_STARTUP_PREFERENCE_NS)?.value === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${WEB_STARTUP_PREFERENCE_NS}" exposes no form projection` }
    }
    // The captured revision AND generation travel to the shared serialized
    // write queue; a replaced Host refuses before dispatch instead of rebasing
    // the old decision onto the new authority.
    return mutateRemoteSection(
      this.mirror,
      WEB_STARTUP_PREFERENCE_NS,
      [{ op: 'set', path: ['autoStart'], value }],
      expectedRevision,
      generation,
    )
  }

  async setNetwork(
    value: RemoteNetworkPreferenceUpdate,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome> {
    if (this.mirror.namespace(WEB_STARTUP_PREFERENCE_NS) === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${WEB_STARTUP_PREFERENCE_NS}" is not available in this deployment` }
    }
    if (this.mirror.namespace(WEB_STARTUP_PREFERENCE_NS)?.value === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${WEB_STARTUP_PREFERENCE_NS}" exposes no form projection` }
    }
    return mutateRemoteSection(
      this.mirror,
      WEB_STARTUP_PREFERENCE_NS,
      [
        { op: 'set', path: ['bindHost'], value: value.bindHost },
        { op: 'set', path: ['port'], value: value.port },
        { op: 'set', path: ['publicUrl'], value: value.publicUrl },
        { op: 'set', path: ['trustedHosts'], value: [...value.trustedHosts] },
      ],
      expectedRevision,
      generation,
    )
  }
}

/** The official profile entry id of the Host row that owns the ACP startup
 *  preference (its Loader row id is also its Settings namespace). */
const ACP_STARTUP_PREFERENCE_NS = 'pi-tui-acp-preferences'
/** The official Timeline settings namespace (the optional bundle's row id). */
const TIMELINE_SETTINGS_NS = 'timeline-experimental'

/**
 * The Remote ACP startup preference: the mirrored `pi-tui-acp-preferences` form
 * section over the official generated settings remote. The write is a
 * revision-checked path mutation and the mirror's post-settlement refresh is the
 * only new authority — the mutate reply is never trusted as the new value.
 *
 * It reads the preference only: the CURRENT Host's listener state has no
 * settings projection and stays the private `piTuiAcpAccess` service's authority.
 */
class RemoteAcpStartupPreferenceConfig implements AcpStartupPreferenceConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  read(): AcpStartupPreferenceState | undefined {
    const view = this.mirror.namespace(ACP_STARTUP_PREFERENCE_NS)
    if (view === undefined) return undefined
    const value = plainRecord(view.value)
    const autoStart = value?.autoStart
    if (typeof autoStart !== 'boolean') return undefined
    const revision = view.revision
    if (typeof revision !== 'number') return undefined
    const user = plainRecord(view.user)
    // The value/revision may be the last-known projection of a stale mirror;
    // only a CURRENT committed read owns a writable Host authority identity.
    const generation = this.mirror.readyGeneration()
    return { autoStart, revision, generation, userOverridden: user?.autoStart !== undefined }
  }

  async setAutoStart(value: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome> {
    if (this.mirror.namespace(ACP_STARTUP_PREFERENCE_NS) === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${ACP_STARTUP_PREFERENCE_NS}" is not available in this deployment` }
    }
    if (this.mirror.namespace(ACP_STARTUP_PREFERENCE_NS)?.value === undefined) {
      return { kind: 'rejected', reason: `settings namespace "${ACP_STARTUP_PREFERENCE_NS}" exposes no form projection` }
    }
    // `mutateRemoteSection` re-checks the generation before the write is even
    // enqueued and AGAIN inside the same serialized queue before dispatch, so
    // an A decision queued behind a predecessor can never become a B write.
    return mutateRemoteSection(
      this.mirror,
      ACP_STARTUP_PREFERENCE_NS,
      [{ op: 'set', path: ['autoStart'], value }],
      expectedRevision,
      generation,
    )
  }
}

/**
 * The Remote Timeline display settings over the ONE settings mirror. Reads
 * the effective `timeline-experimental` section and notifies invalidation
 * only for that namespace; an absent namespace means Timeline is not active.
 */
class RemoteTimelineSettingsConfig implements TimelineSettingsConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): TimelineSettingsSnapshot {
    const view = this.mirror.namespace(TIMELINE_SETTINGS_NS)
    if (view === undefined) {
      return { available: false, progressDecimals: 2, segmentedProgress: true, reportsEnabled: true }
    }
    const value = plainRecord(view.value)
    const decimals = value?.progressDecimals
    const progressDecimals = decimals === 0 || decimals === 1 || decimals === 2 || decimals === 3
      ? decimals
      : 2
    return {
      available: true,
      progressDecimals,
      segmentedProgress: typeof value?.segmentedProgress === 'boolean' ? value.segmentedProgress : true,
      reportsEnabled: typeof value?.reportsEnabled === 'boolean' ? value.reportsEnabled : true,
    }
  }

  refresh(): Promise<void> {
    return this.refreshRead()
  }

  subscribe(listener: () => void): () => void {
    return this.mirror.subscribeNamespace(TIMELINE_SETTINGS_NS, listener)
  }
}

const WEB_PROVIDER_NS = 'web'
const WEB_SEARCH_API_NS = 'web-deepseek-api'
const WEB_API_KEY_REF = 'DEEPSEEK_API_KEY'

/* ------------------------------------------------------------------------- *
 * The port.
 * ------------------------------------------------------------------------- */

/**
 * The Remote config port over ONE Client runtime source. The mirror is
 * created first (its invalidation listeners are installed in its
 * constructor, before the first describe), then every sub-domain projects
 * the mirror's last-known snapshot.
 */
export class RemoteConfigPort implements ConfigPort {
  private readonly mirror: RemoteConfigMirror
  readonly timeline: TimelineSettingsConfig
  private readonly tuiSettingsWrapper: RemoteTuiSettingsConfig
  private readonly credentialConfig: RemoteCredentialConfig
  private readonly accountConfig: RemoteAccountConfig
  private readonly authorizationConfig: RemoteAuthorizationConfig
  /** The ONE accepted-write lifetime of this port (settings + credentials).
   *  An injected instance is SHARED with the Remote session-policy port so
   *  the Client reload gate observes every accepted persisted write through
   *  one fact; absent, the port owns a private instance exactly as before. */
  private readonly writes: RemoteConfigWriteLifetime

  readonly footerCommandTrust: FooterCommandTrust
  readonly footerCustomItems: FooterCustomItemsConfig
  readonly providers: ProviderProfileConfig
  readonly credentials: CredentialConfig
  readonly authorization: AuthorizationConfig
  readonly account: AccountConfig
  readonly permissions: PermissionConfig
  readonly presetDefault: PresetDefaultConfig
  readonly subagentLimits: SubagentLimitsConfig
  readonly subagentModelSelection: SubagentModelSelectionConfig
  readonly agentLoopSettings: AgentLoopSettingsConfig
  readonly shellExecutionSettings: ShellExecutionSettingsConfig
  readonly sessionLogUpload: SessionLogUploadConfig
  readonly actionCards: ActionCardsConfigPort
  readonly teamDefault: AgentTeamDefaultConfig
  readonly auxiliaryModels: AuxiliaryModelsConfigPort
  readonly web: WebProviderConfig
  readonly visualTools: VisualToolsConfig
  readonly computerUse: ComputerUseConfig
  readonly webStartupPreference: WebStartupPreferenceConfig
  readonly acpStartupPreference: AcpStartupPreferenceConfig
  readonly extensionConfigs: ExtensionConfigsConfig
  readonly mcpServerSources: McpServerSourcesConfig
  readonly mcpServerConfiguration: McpServerConfigurationConfig

  /** `undefined` while the `tui-app` namespace is absent from the mirror
   *  (the port's documented absence contract). */
  get tuiSettings(): TuiSettingsConfig | undefined {
    return this.tuiSettingsWrapper.hasNamespace() ? this.tuiSettingsWrapper : undefined
  }

  constructor(source: RemoteConfigRuntimeSource, options?: { readonly writeLifetime?: RemoteConfigWriteLifetime }) {
    this.writes = options?.writeLifetime ?? new RemoteConfigWriteLifetime()
    // Bind the event seat to its service BEFORE anything subscribes.
    const on = source.remote.$on.bind(source.remote) as unknown as RemoteConfigEventsSource['$on']
    // NEVER rebuild `remote` with a spread: the official Client remote exposes
    // its namespaces through prototype accessors, so an own-property copy keeps
    // only its bookkeeping fields (`connection`, `ctx`, `events`, ...) and every
    // namespace (`settings`, `credentials`, `account`, `llm`, ...) silently becomes
    // `undefined` — which only a real-wire test can catch.
    // The original object is passed through and the bound seat travels beside
    // it.
    const bound: RemoteConfigRuntimeSource = {
      remote: source.remote,
      connection: source.connection,
    }
    this.mirror = new RemoteConfigMirror(bound, on, this.writes)
    this.timeline = new RemoteTimelineSettingsConfig(this.mirror, () => this.describe())
    this.tuiSettingsWrapper = new RemoteTuiSettingsConfig(this.mirror)
    this.footerCommandTrust = new RemoteFooterCommandTrust(this.mirror)
    this.footerCustomItems = new RemoteFooterCustomItems(this.mirror)
    this.providers = new RemoteProviderProfileConfig(this.mirror)
    this.credentialConfig = new RemoteCredentialConfig(
      bound.remote.credentials,
      bound.remote.piTuiCredentialRecords,
      on,
      source.connection.generation,
      this.writes,
    )
    this.credentials = this.credentialConfig
    this.authorizationConfig = new RemoteAuthorizationConfig(
      source.remote.piTuiAuthorization,
      source.connection.generation,
    )
    this.authorization = this.authorizationConfig
    this.accountConfig = new RemoteAccountConfig(
      source.remote.account,
      source.trustedHostOrigin,
      source.connection.generation,
    )
    this.account = this.accountConfig
    this.permissions = new RemotePermissionConfig(this.mirror, source.remote.commands)
    this.presetDefault = new RemotePresetDefaultConfig(this.mirror)
    this.subagentLimits = new RemoteSubagentLimitsConfig(this.mirror, () => this.describe())
    this.subagentModelSelection = new RemoteSubagentModelSelectionConfig(this.mirror, () => this.describe())
    this.agentLoopSettings = new RemoteAgentLoopSettingsConfig(this.mirror, () => this.describe())
    this.shellExecutionSettings = new RemoteShellExecutionSettingsConfig(this.mirror, () => this.describe())
    this.sessionLogUpload = new RemoteSessionLogUploadConfig(this.mirror, () => this.describe())
    this.actionCards = new RemoteActionCardsConfig(this.mirror)
    this.teamDefault = new RemoteAgentTeamDefaultConfig(this.mirror)
    this.auxiliaryModels = new RemoteAuxiliaryModelsConfig(this.mirror, () => this.describe())
    this.visualTools = new RemoteVisualToolsConfig(this.mirror)
    this.computerUse = new RemoteComputerUseConfig(this.mirror)
    this.webStartupPreference = new RemoteWebStartupPreferenceConfig(this.mirror)
    this.acpStartupPreference = new RemoteAcpStartupPreferenceConfig(this.mirror)
    this.extensionConfigs = new RemoteExtensionConfigsConfig(this.mirror, () => this.describe())
    // The MCP configuration-source read reuses the SAME settings mirror (no
    // second long-lived mirror): `refresh()` drives its existing serialized
    // describe(), so a just-opened page reads a current key set instead of
    // waiting for an unrelated invalidation.
    this.mcpServerSources = new RemoteMcpServerSourcesConfig(this.mirror, () => this.describe())
    this.mcpServerConfiguration = new RemoteMcpServerConfigurationConfig(this.mirror, () => this.describe())
    this.web = new RemoteWebProviderConfig(this.mirror, this.credentialConfig)
  }

  /** Commit one fresh mirror snapshot (or leave the last-known value). A
   *  failure is RECORDED as well as thrown, so `readiness()` stays truthful
   *  and `lastRefreshFailure()` explains why even when the caller only
   *  awaited the assembly's read barrier. */
  async describe(): Promise<void> {
    try {
      await this.mirror.describe()
      this.mirror.recordSuccess()
    } catch (error) {
      this.mirror.recordFailure(error)
      throw error
    }
    // The initial readiness barrier (and a post-reconnect describe) loads the
    // authorization roster ONCE. A failure is NOT a describe failure: the
    // roster state stays `stale` (the page shows "refresh needed") and the rest
    // of the settings plane keeps working. The read is generation-fenced
    // inside the adapter; an already-current roster is not re-read on every
    // settings refresh.
    if (this.authorizationConfig.targetsState() === 'stale') {
      try {
        await this.authorizationConfig.refreshTargets()
      } catch {
        // Recorded as `stale` by the adapter; an explicit page read retries.
      }
    }
  }

  /** The truthfulness of the current snapshot. */
  readiness(): RemoteConfigReadiness {
    return this.mirror.readiness()
  }

  /** Whether an accepted persisted configuration write is still unsettled. */
  hasUnsettledWrites(): boolean {
    return this.writes.hasUnsettledWrites()
  }

  /** The semantic currentness signal (§9.1): the UI marks last-known values
   *  non-current and refuses writes while this is not `ready`. */
  configReadiness(): ConfigReadiness {
    return this.mirror.readiness()
  }

  /** The last invalidation-triggered rerun failure, or undefined. */
  lastRefreshFailure(): unknown {
    return this.mirror.lastRefreshFailure()
  }

  /** Drop the cached snapshot (and any in-flight read's publication right).
   *  Subscriptions stay installed so a later describe can repopulate. */
  disposeCache(): void {
    this.mirror.disposeCache()
  }

  /** Release every subscription (mirror + credential listeners) and the
   *  cache exactly once. */
  dispose(): void {
    this.mirror.dispose()
    this.credentialConfig.dispose()
    this.accountConfig.dispose()
    this.authorizationConfig.dispose()
  }
}

class RemoteWebProviderConfig implements WebProviderConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly credentials: RemoteCredentialConfig

  constructor(mirror: RemoteConfigMirror, credentials: RemoteCredentialConfig) {
    this.mirror = mirror
    this.credentials = credentials
  }

  available(): boolean {
    return this.mirror.namespace(WEB_PROVIDER_NS) !== undefined
      && this.mirror.namespace(WEB_SEARCH_API_NS) !== undefined
  }

  async read(): Promise<WebProviderSettings | undefined> {
    return await this.readSnapshot(false)
  }

  /** ONE explicit fresh official observation: `describeFresh()` first waits for
   *  any already-started refresh and then starts a NEW describe, so a ready
   *  cache or an older in-flight read can never stand in for this boundary. */
  async readFresh(): Promise<WebProviderSettings | undefined> {
    return await this.readSnapshot(true)
  }

  /** A synchronous currentness fact over the mirror's already-known authority.
   *  It never starts a describe: a stale/not-ready mirror is not current, and a
   *  ready replacement is a different generation. */
  isObservationCurrent(
    capture: WebProviderSettings,
    target: 'both' | 'web' | 'api' = 'both',
  ): boolean {
    if (this.mirror.readiness() !== 'ready') return false
    const generation = this.mirror.readyGeneration()
    if (generation === undefined || !Object.is(generation, capture.authority.generation)) return false
    const web = this.mirror.namespace(WEB_PROVIDER_NS)
    const api = this.mirror.namespace(WEB_SEARCH_API_NS)
    // A half-mounted observation is never a write authorization, not even for
    // the one target whose own revision happens to match.
    if (web === undefined || api === undefined) return false
    const webCurrent = web.revision === capture.authority.webRevision
    const apiCurrent = api.revision === capture.authority.apiRevision
    return target === 'web' ? webCurrent : target === 'api' ? apiCurrent : webCurrent && apiCurrent
  }

  private async readSnapshot(fresh: boolean): Promise<WebProviderSettings | undefined> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (fresh) await this.mirror.describeFresh()
      else await this.mirror.ensureCurrent()
      if (this.mirror.readiness() !== 'ready') {
        throw new SupersededReadError('the Remote Web settings have no current Host snapshot')
      }
      const generation = this.mirror.readyGeneration()
      if (generation === undefined) {
        throw new SupersededReadError('the Remote Web settings have no current Host snapshot')
      }
      const web = this.mirror.namespace(WEB_PROVIDER_NS)
      const api = this.mirror.namespace(WEB_SEARCH_API_NS)
      if (web === undefined || api === undefined) return undefined
      // The two revisions are the exact CAS tokens the captured decision will
      // submit. A malformed one makes the whole read UNAVAILABLE: it can never
      // authorize a write.
      if (!validRemoteSettingsRevision(web.revision)
        || !validRemoteSettingsRevision(api.revision)) return undefined
      const webValue = plainRecord(web.value)
      const apiValue = plainRecord(api.value)
      if (webValue === undefined || apiValue === undefined) return undefined
      // The SAME mirrored `web` view carries the `base`/`user` projections.
      // A missing/non-object layer is UNAVAILABLE — never "there is no USER
      // override" (the official controller always sends both objects).
      const searchSelection = webProviderSelectionFactsOf(web.base, web.user, 'searchProvider')
      const fetchSelection = webProviderSelectionFactsOf(web.base, web.user, 'fetchProvider')
      if (searchSelection === undefined || fetchSelection === undefined) return undefined
      // There is NO single `baseURL` requirement: the read stays ready without
      // one (the Host selects the actual provider at request time). A
      // missing/foreign billing value is UNAVAILABLE — never a silent `auto` —
      // and the advanced overrides are detached read-only facts.
      const searchBilling = readWebApiBilling(apiValue, 'searchBilling')
      const fetchBilling = readWebApiBilling(apiValue, 'fetchBilling')
      const count = apiValue.count
      const sendOriginalQuestion = apiValue.sendOriginalQuestion
      if (searchBilling === undefined || fetchBilling === undefined) return undefined
      if (typeof count !== 'number' || !Number.isInteger(count)) return undefined
      if (typeof sendOriginalQuestion !== 'boolean') return undefined
      const credential = await this.credentials.describeReference(WEB_API_KEY_REF)
      // The credential await must not mix two Host states: a generation change,
      // a readiness change or a replaced descriptor view discards this attempt.
      if (this.mirror.readiness() !== 'ready'
        || !Object.is(this.mirror.readyGeneration(), generation)
        || this.mirror.namespace(WEB_PROVIDER_NS) !== web
        || this.mirror.namespace(WEB_SEARCH_API_NS) !== api) continue
      return {
        searchProvider: typeof webValue.searchProvider === 'string' && webValue.searchProvider !== ''
          ? webValue.searchProvider
          : undefined,
        fetchProvider: typeof webValue.fetchProvider === 'string' && webValue.fetchProvider !== ''
          ? webValue.fetchProvider
          : undefined,
        providerSelection: { search: searchSelection, fetch: fetchSelection },
        api: { searchBilling, fetchBilling, count, sendOriginalQuestion },
        advanced: webApiAdvancedFactsOf(apiValue),
        credential,
        authority: {
          generation,
          webRevision: web.revision,
          apiRevision: api.revision,
        },
      }
    }
    throw new SupersededReadError('the Remote Web settings read was repeatedly superseded')
  }

  /** The actual Remote dispatch boundary: the existing typed mutation helper
   *  owns the receipt classification; this adapter contributes only the
   *  plan-authorized queue-turn fresh observation and the synchronous Web
   *  domain guard (after the helper's own generation/revision checks). */
  private async dispatch(
    ns: typeof WEB_PROVIDER_NS | typeof WEB_SEARCH_API_NS,
    ops: readonly RemoteSettingsPathOp[],
    capture: WebProviderSettings,
    expectedRevision: number,
    guard: (
      web: RemoteSettingsNamespaceView | undefined,
      api: RemoteSettingsNamespaceView | undefined,
    ) => void,
  ): Promise<WebProviderMutationOutcome> {
    try {
      return await mutateRemoteSection(
        this.mirror,
        ns,
        ops,
        expectedRevision,
        capture.authority.generation,
        {
          freshObservation: true,
          beforeDispatch: () => {
            const web = this.mirror.namespace(WEB_PROVIDER_NS)
            const api = this.mirror.namespace(WEB_SEARCH_API_NS)
            // Both sections must exist in the SAME fresh snapshot; the target
            // revision is the one the helper already checked.
            if (web === undefined || api === undefined) {
              throw new Error('the official Host Web settings section is not mounted (both must be readable)')
            }
            if (!validRemoteSettingsRevision(web.revision) || !validRemoteSettingsRevision(api.revision)) {
              throw new Error('the official Host Web settings revision is not readable (both must be readable)')
            }
            guard(web, api)
          },
        },
      )
    } catch (error) {
      if (error instanceof WebProviderNoChanges) return { kind: 'no-changes' }
      throw error
    }
  }

  private guardProviderSelect(
    web: RemoteSettingsNamespaceView | undefined,
    capture: WebProviderSettings,
    capability: 'search' | 'fetch',
    id: string,
  ): void {
    if (web === undefined) throw new Error('the official Host Web settings section is unavailable')
    const value = plainRecord(web.value)
    if (value === undefined) throw new Error('the official Host Web settings section is unreadable')
    const field = capability === 'search' ? 'searchProvider' : 'fetchProvider'
    const selection = webProviderSelectionFactsOf(web.base, web.user, field)
    if (selection === undefined) {
      throw new Error('the official Host Web settings section does not report its USER/base layers')
    }
    const effective = webProviderEffectiveId(value, field)
    const capturedEffective = capability === 'search' ? capture.searchProvider : capture.fetchProvider
    if (webProviderSelectionChanged(selection, capture.providerSelection[capability])
      || effective !== capturedEffective) {
      throw new Error('the Host Web selection changed since the page read it; nothing was written')
    }
    const refusal = webProviderSelectRefusal(capability, effective)
    if (refusal !== undefined) throw new Error(refusal)
    if (webProviderSelectIsNoOp(selection, effective, id)) throw new WebProviderNoChanges()
  }

  private guardProviderRestore(
    web: RemoteSettingsNamespaceView | undefined,
    capture: WebProviderSettings,
    capability: 'search' | 'fetch',
  ): void {
    if (web === undefined) throw new Error('the official Host Web settings section is unavailable')
    const value = plainRecord(web.value)
    if (value === undefined) throw new Error('the official Host Web settings section is unreadable')
    const field = capability === 'search' ? 'searchProvider' : 'fetchProvider'
    const selection = webProviderSelectionFactsOf(web.base, web.user, field)
    if (selection === undefined) {
      throw new Error('the official Host Web settings section does not report its USER/base layers')
    }
    const effective = webProviderEffectiveId(value, field)
    const capturedEffective = capability === 'search' ? capture.searchProvider : capture.fetchProvider
    if (webProviderSelectionChanged(selection, capture.providerSelection[capability])
      || effective !== capturedEffective) {
      throw new Error('the Host Web USER selection changed since the page read it; nothing was written')
    }
    if (!selection.userSet) {
      if (webProviderRestoreIsNoOp(selection, effective)) throw new WebProviderNoChanges()
      throw new Error(`the USER selection is already absent, but the Host reads "${effective ?? 'Automatic'}" instead of the deployment default`)
    }
  }

  private guardApiValue(
    api: RemoteSettingsNamespaceView | undefined,
    field: 'count' | 'sendOriginalQuestion',
    value: unknown,
  ): void {
    if (api === undefined) throw new Error('the official Host Web settings section is unavailable')
    const current = plainRecord(api.value)
    if (current === undefined) throw new Error('the official Host Web settings section is unreadable')
    if (current[field] === value) throw new WebProviderNoChanges()
  }

  private guardBilling(
    web: RemoteSettingsNamespaceView | undefined,
    api: RemoteSettingsNamespaceView | undefined,
    capture: WebProviderSettings,
    capability: 'search' | 'fetch',
    mode: 'auto' | 'account' | 'api-key',
  ): void {
    if (web === undefined || api === undefined) {
      throw new Error('the official Host Web settings section is unavailable')
    }
    if (!validRemoteSettingsRevision(web.revision) || web.revision !== capture.authority.webRevision) {
      throw Object.assign(new Error('the Host Web provider dependency changed since it was read'), { code: 'settings/conflict' })
    }
    const webValue = plainRecord(web.value)
    const apiValue = plainRecord(api.value)
    if (webValue === undefined || apiValue === undefined) {
      throw new Error('the official Host Web settings section is unreadable')
    }
    const eligibility = webBillingEligibility(webValue, apiValue, capability)
    if (!eligibility.ok) throw new Error(eligibility.reason)
    const field = capability === 'search' ? 'searchBilling' : 'fetchBilling'
    if (apiValue[field] === mode) throw new WebProviderNoChanges()
  }

  async setSearchProvider(
    id: 'deepseek-official' | 'deepseek-search-api',
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome> {
    assertSearchProviderId(id)
    return await this.dispatch(
      WEB_PROVIDER_NS,
      [{ op: 'set', path: ['searchProvider'], value: id }],
      capture,
      capture.authority.webRevision,
      (web) => { this.guardProviderSelect(web, capture, 'search', id) },
    )
  }

  async setFetchProvider(
    id: 'http' | 'deepseek-fetch-api',
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome> {
    assertFetchProviderId(id)
    return await this.dispatch(
      WEB_PROVIDER_NS,
      [{ op: 'set', path: ['fetchProvider'], value: id }],
      capture,
      capture.authority.webRevision,
      (web) => { this.guardProviderSelect(web, capture, 'fetch', id) },
    )
  }

  async setSearchApiCount(
    count: number,
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome> {
    assertSearchApiCount(count)
    return await this.dispatch(
      WEB_SEARCH_API_NS,
      [{ op: 'set', path: ['count'], value: count }],
      capture,
      capture.authority.apiRevision,
      (_web, api) => { this.guardApiValue(api, 'count', count) },
    )
  }

  async setSendOriginalQuestion(
    enabled: boolean,
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome> {
    return await this.dispatch(
      WEB_SEARCH_API_NS,
      [{ op: 'set', path: ['sendOriginalQuestion'], value: enabled }],
      capture,
      capture.authority.apiRevision,
      (_web, api) => { this.guardApiValue(api, 'sendOriginalQuestion', enabled) },
    )
  }

  async setSearchBilling(
    mode: 'auto' | 'account' | 'api-key',
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome> {
    assertWebApiBilling(mode)
    return await this.dispatch(
      WEB_SEARCH_API_NS,
      [{ op: 'set', path: ['searchBilling'], value: mode }],
      capture,
      capture.authority.apiRevision,
      (web, api) => { this.guardBilling(web, api, capture, 'search', mode) },
    )
  }

  async setFetchBilling(
    mode: 'auto' | 'account' | 'api-key',
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome> {
    assertWebApiBilling(mode)
    return await this.dispatch(
      WEB_SEARCH_API_NS,
      [{ op: 'set', path: ['fetchBilling'], value: mode }],
      capture,
      capture.authority.apiRevision,
      (web, api) => { this.guardBilling(web, api, capture, 'fetch', mode) },
    )
  }

  async restoreSearchProvider(capture: WebProviderSettings): Promise<WebProviderMutationOutcome> {
    return await this.dispatch(
      WEB_PROVIDER_NS,
      [{ op: 'unset', path: ['searchProvider'] }],
      capture,
      capture.authority.webRevision,
      (web) => { this.guardProviderRestore(web, capture, 'search') },
    )
  }

  async restoreFetchProvider(capture: WebProviderSettings): Promise<WebProviderMutationOutcome> {
    return await this.dispatch(
      WEB_PROVIDER_NS,
      [{ op: 'unset', path: ['fetchProvider'] }],
      capture,
      capture.authority.webRevision,
      (web) => { this.guardProviderRestore(web, capture, 'fetch') },
    )
  }
}

/** Detached provider facts for the Remote Models detail (the same semantic
 * projection as Direct's adapter). */
function remoteProviderFactsOf(route: string, fallbackLabel: string, profile: unknown): ProviderProfileFacts {
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
    return { route, configured: profile !== undefined, displayName: fallbackLabel, models: [] }
  }
  const record = profile as Record<string, unknown>
  const models = Array.isArray(record.models)
    ? record.models.flatMap(entry => {
        if (typeof entry === 'string') return [entry]
        if (typeof entry === 'object' && entry !== null && typeof (entry as { id?: unknown }).id === 'string') {
          return [(entry as { id: string }).id]
        }
        return []
      })
    : []
  return {
    route,
    configured: true,
    ...(typeof record.api === 'string' && record.api !== '' ? { api: record.api } : {}),
    ...(typeof record.baseURL === 'string' && record.baseURL !== '' ? { baseURL: record.baseURL } : {}),
    displayName: typeof record.displayName === 'string' && record.displayName !== '' ? record.displayName : fallbackLabel,
    models,
    ...(typeof record.apiKeyEnv === 'string' && record.apiKeyEnv !== '' ? { apiKeyEnv: record.apiKeyEnv } : {}),
  }
}

function canonicalAccountCallbackOrigin(origin: string | undefined): origin is string {
  if (origin === undefined) return false
  if (origin === 'http://127.0.0.1') return true
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(origin)
  if (match === null) return false
  const port = Number(match[1])
  return port <= 65_535 && String(port) === match[1]
}

/** The official Account provider requires an explicit loopback callback port. */
function accountCallbackListenerOrigin(origin: string | undefined): string | undefined {
  if (!canonicalAccountCallbackOrigin(origin)) return undefined
  return origin === 'http://127.0.0.1' ? 'http://127.0.0.1:80' : origin
}

/** The rc.2 `account/watch` frame envelope: every frame is
 *  `{type: 'snapshot' | 'credentials-changed', state}`. Validated only at this
 *  external Stream boundary; a `credentials-changed` frame is a fresh snapshot,
 *  not a sign-out. The Remote guard in `watch` keeps the generation/epoch
 *  invalidation authoritative around it. */
function accountUpdateStateOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Remote account watch frame is not an AccountUpdate')
  }
  const update = value as { readonly type?: unknown; readonly state?: unknown }
  if (
    (update.type !== 'snapshot' && update.type !== 'credentials-changed')
    || typeof update.state !== 'object' || update.state === null
  ) {
    throw new Error('Remote account watch frame is not an AccountUpdate')
  }
  return update.state
}

function accountViewOf(value: unknown): AccountView {
  const view = value as AccountView
  const attempt = view.attempt
  return {
    status: view.status,
    links: { usageUrl: view.links.usageUrl, topUpUrl: view.links.topUpUrl },
    attempt: attempt === null
      ? null
      : {
          id: attempt.id,
          phase: attempt.phase,
          ...(attempt.authorizeUrl === undefined ? {} : { authorizeUrl: attempt.authorizeUrl }),
          ...(attempt.expiresAt === undefined ? {} : { expiresAt: attempt.expiresAt }),
          ...(attempt.errorCode === undefined ? {} : { errorCode: attempt.errorCode }),
        },
  }
}

function accountProfileOf(value: unknown): AccountProfile {
  const profile = value as AccountProfile
  return {
    id: profile.id,
    name: profile.name,
    contact: profile.contact,
    ...(profile.avatarUrl === undefined ? {} : { avatarUrl: profile.avatarUrl }),
  }
}

function accountProfileOutcomeOf(value: unknown): AccountProfileOutcome {
  if (value === null) return null
  if (typeof value !== 'object' || value === null) {
    throw new Error('remote account.getProfile returned an invalid outcome')
  }
  const outcome = value as { readonly status?: unknown; readonly value?: unknown }
  if (outcome.status === 'failed') return { status: 'failed' }
  if (outcome.status !== 'ready') throw new Error('remote account.getProfile returned an invalid status')
  return { status: 'ready', value: accountProfileOf(outcome.value) }
}

function accountWalletsOf(value: unknown): readonly AccountWallet[] {
  if (!Array.isArray(value)) throw new Error('remote account returned an invalid wallet list')
  return value.map(entry => {
    const wallet = entry as AccountWallet
    return { currency: wallet.currency, balance: wallet.balance }
  })
}

function accountBalanceOutcomeOf(value: unknown): AccountBalanceOutcome {
  if (value === null) return null
  if (typeof value !== 'object' || value === null) {
    throw new Error('remote account.getBalance returned an invalid outcome')
  }
  const outcome = value as {
    readonly status?: unknown
    readonly value?: unknown
    readonly bonusWallets?: unknown
  }
  if (outcome.status === 'failed') return { status: 'failed' }
  if (outcome.status !== 'ready') throw new Error('remote account.getBalance returned an invalid status')
  return {
    status: 'ready',
    value: accountWalletsOf(outcome.value),
    bonusWallets: accountWalletsOf(outcome.bonusWallets),
  }
}

function isRemoteStreamCarrierFailure(error: unknown): error is Error {
  return error instanceof Error && error.name === 'RemoteStreamCarrierError'
}

/** Remote Account is the same Host authority as Direct, addressed through the
 * authenticated generated namespace on the current Connection generation. */
class RemoteAccountConfig implements AccountConfig {
  private readonly remote: RemoteAccountRemotes | undefined
  private readonly trustedHostOrigin: string | undefined
  private readonly generation: RemoteConnectionGenerationSource
  private readonly lifetime = new AbortController()
  private readonly streams = new Map<RemoteAccountStreamHandle<unknown>, () => void>()
  private readonly observations = new WeakMap<object, {
    readonly generation: RemoteConnectionGeneration
    readonly epoch: number
    active: boolean
  }>()
  private observationEpoch = 0
  private disposed = false

  constructor(
    remote: RemoteAccountRemotes | undefined,
    trustedHostOrigin: string | undefined,
    generation: RemoteConnectionGenerationSource,
  ) {
    this.remote = remote
    this.trustedHostOrigin = trustedHostOrigin
    this.generation = generation
  }

  private observe(view: AccountView, generation: RemoteConnectionGeneration, lease?: AccountObservationLease): AccountObservation {
    const authority = lease ?? ({} as AccountObservationLease)
    this.observations.set(authority, { generation, epoch: this.observationEpoch, active: true })
    return { view, lease: authority }
  }

  private invalidateObservations(): void {
    this.observationEpoch += 1
  }

  private invalidateObservation(lease: AccountObservationLease): void {
    const record = this.observations.get(lease)
    if (record !== undefined) record.active = false
  }

  private assertObservation(lease: AccountObservationLease, method: string): RemoteConnectionGeneration {
    const record = this.observations.get(lease)
    if (this.disposed || record === undefined || !record.active || record.epoch !== this.observationEpoch
      || !Object.is(record.generation, this.generation.getSnapshot())) {
      throw new SupersededReadError(`remote account.${method} has no current Host observation`)
    }
    return record.generation
  }

  isObservationCurrent(lease: AccountObservationLease): boolean {
    const record = this.observations.get(lease)
    return !this.disposed && record !== undefined && record.active && record.epoch === this.observationEpoch
      && Object.is(record.generation, this.generation.getSnapshot())
  }

  available(): boolean {
    return !this.disposed
      && this.remote !== undefined
      && this.generation.getSnapshot() !== undefined
  }

  private requireRemote(method: string): RemoteAccountRemotes {
    if (this.disposed) throw new Error('remote Account adapter is disposed')
    if (this.remote === undefined) throw new Error(`remote account.${method} namespace is unavailable`)
    return this.remote
  }

  private captureGeneration(method: string) {
    const generation = this.generation.getSnapshot()
    if (generation === undefined) throw new Error(`remote account.${method} is unavailable while disconnected`)
    return generation
  }

  private assertCurrent(generation: ReturnType<RemoteConnectionGenerationSource['getSnapshot']>, method: string): void {
    if (generation === undefined || !Object.is(generation, this.generation.getSnapshot())) {
      throw new SupersededReadError(`remote account.${method} belongs to a superseded Host generation`)
    }
  }

  private async callAt<T>(
    method: string,
    generation: ReturnType<RemoteConnectionGenerationSource['getSnapshot']>,
    operation: (remote: RemoteAccountRemotes) => Promise<RemoteResultLike<T>>,
  ): Promise<T> {
    const result = await operation(this.requireRemote(method))
    this.assertCurrent(generation, method)
    if (!result.ok) throw new Error(`remote account.${method} failed: ${remoteFailureMessage(result.error)}`)
    return result.value
  }

  private async callForObservation<T>(
    method: string,
    lease: AccountObservationLease,
    operation: (remote: RemoteAccountRemotes) => Promise<RemoteResultLike<T>>,
  ): Promise<T> {
    const epoch = this.observationEpoch
    const generation = this.assertObservation(lease, method)
    const value = await this.callAt(method, generation, operation)
    this.assertObservation(lease, method)
    if (epoch !== this.observationEpoch) throw new SupersededReadError(`remote account.${method} was superseded by Account observation invalidation`)
    return value
  }

  async getState(): Promise<AccountObservation> {
    const generation = this.captureGeneration('getState')
    const epoch = this.observationEpoch
    const value = await this.callAt('getState', generation, remote => remote.getState())
    if (epoch !== this.observationEpoch) throw new SupersededReadError('remote account.getState was superseded by Account observation invalidation')
    return this.observe(accountViewOf(value), generation)
  }

  async getProfile(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountProfileOutcome> {
    return accountProfileOutcomeOf(await this.callForObservation(
      'getProfile',
      lease,
      remote => remote.getProfile({ ...client }),
    ))
  }

  async getBalance(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountBalanceOutcome> {
    return accountBalanceOutcomeOf(await this.callForObservation(
      'getBalance',
      lease,
      remote => remote.getBalance({ ...client }),
    ))
  }

  private assertWatchCurrent(): void {
    if (this.disposed || this.generation.getSnapshot() === undefined) {
      throw new SupersededReadError('remote account.watch has no current authenticated Host generation')
    }
  }

  private waitForGeneration(previous: RemoteConnectionGeneration, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise(resolve => {
      let settled = false
      let unsubscribe = (): void => {}
      const finish = (reconnected: boolean): void => {
        if (settled) return
        settled = true
        unsubscribe()
        signal.removeEventListener('abort', aborted)
        resolve(reconnected)
      }
      const inspect = (): void => {
        const current = this.generation.getSnapshot()
        if (current !== undefined && !Object.is(current, previous)) finish(true)
      }
      const aborted = (): void => { finish(false) }
      unsubscribe = this.generation.subscribe(inspect)
      if (settled) {
        unsubscribe()
        return
      }
      signal.addEventListener('abort', aborted, { once: true })
      inspect()
      if (signal.aborted) aborted()
    })
  }

  /**
   * The official generated ClientStreamHandle represents one carrier generation,
   * unlike the Gateway's separately reconnecting internal RemoteStream owner.
   * Retire only that per-generation handle after a Connection rollover, wait for
   * the new authenticated Host generation, and open a fresh official account
   * watch. The Host's watch starts with its complete current AccountView, so no
   * client-side state/cache is needed for recovery.
   */
  watch(signal: AbortSignal): AsyncIterable<AccountWatchEvent> {
    this.captureGeneration('watch')
    if (signal.aborted || this.lifetime.signal.aborted) {
      throw new SupersededReadError('remote account.watch was aborted before dispatch')
    }
    const watchSignal = AbortSignal.any([signal, this.lifetime.signal])
    const owner = this
    return (async function* accountWatch(): AsyncGenerator<AccountWatchEvent> {
      let previous = owner.captureGeneration('watch')
      while (!watchSignal.aborted && !owner.disposed) {
        let generation = owner.generation.getSnapshot()
        if (generation === undefined || !Object.is(generation, previous)) {
          const reconnected = await owner.waitForGeneration(previous, watchSignal)
          if (!reconnected || watchSignal.aborted || owner.disposed) return
          generation = owner.generation.getSnapshot()
          if (generation === undefined) continue
          previous = generation
        }
        owner.assertWatchCurrent()
        const lease = {} as AccountObservationLease
        owner.observations.set(lease, { generation, epoch: owner.observationEpoch, active: true })
        const handle = owner.requireRemote('watch').watch(watchSignal)
        const abort = (): void => { owner.releaseStream(handle) }
        owner.streams.set(handle, () => watchSignal.removeEventListener('abort', abort))
        watchSignal.addEventListener('abort', abort, { once: true })
        let reconnect = false
        let resolveGenerationChanged!: () => void
        const generationChanged = new Promise<void>(resolve => { resolveGenerationChanged = resolve })
        const unsubscribeGeneration = owner.generation.subscribe(() => {
          if (Object.is(generation, owner.generation.getSnapshot())) return
          owner.invalidateObservations()
          resolveGenerationChanged()
        })
        const iterator = handle[Symbol.asyncIterator]()
        try {
          while (!watchSignal.aborted && !owner.disposed) {
            const nextResult = iterator.next().then(
              result => ({ kind: 'next' as const, result }),
              error => ({ kind: 'error' as const, error }),
            )
            const winner = await Promise.race([
              nextResult,
              generationChanged.then(() => ({ kind: 'generation-changed' as const })),
            ])
            if (winner.kind === 'generation-changed') {
              reconnect = true
              yield { kind: 'invalidated', reason: 'connection-changed' }
              break
            }
            if (winner.kind === 'error') throw winner.error
            if (!Object.is(generation, owner.generation.getSnapshot())) {
              reconnect = true
              yield { kind: 'invalidated', reason: 'connection-changed' }
              break
            }
            if (winner.result.done === true) break
            if (watchSignal.aborted || owner.disposed) return
            yield { kind: 'current', observation: { view: accountViewOf(accountUpdateStateOf(winner.result.value)), lease } }
          }
        } catch (error) {
          if (watchSignal.aborted || owner.disposed) return
          owner.invalidateObservations()
          if (!Object.is(generation, owner.generation.getSnapshot())) {
            reconnect = true
            yield { kind: 'invalidated', reason: 'connection-changed' }
          } else if (isRemoteStreamCarrierFailure(error)) {
            yield { kind: 'invalidated', reason: 'watch-failed' }
            const reconnected = await owner.waitForGeneration(generation, watchSignal)
            if (!reconnected || watchSignal.aborted || owner.disposed) return
            reconnect = true
          } else {
            throw error
          }
        } finally {
          unsubscribeGeneration()
          owner.invalidateObservation(lease)
          owner.releaseStream(handle)
        }
        if (watchSignal.aborted || owner.disposed) return
        const current = owner.generation.getSnapshot()
        if (current === undefined || !Object.is(generation, current)) {
          reconnect = true
          previous = generation
          if (current === undefined) {
            const reconnected = await owner.waitForGeneration(generation, watchSignal)
            if (!reconnected || watchSignal.aborted || owner.disposed) return
            const replacement = owner.generation.getSnapshot()
            if (replacement === undefined) continue
            previous = replacement
          } else {
            previous = current
          }
          continue
        }
        if (reconnect) throw new Error('remote account.watch ended while its Host generation remained current')
        owner.invalidateObservations()
        yield { kind: 'invalidated', reason: 'watch-ended' }
        return
      }
    })()
  }

  getCallbackOrigin(): string | undefined {
    if (!this.available() || !canonicalAccountCallbackOrigin(this.trustedHostOrigin)) return undefined
    return this.trustedHostOrigin
  }

  async startSignIn(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountObservation> {
    const generation = this.assertObservation(lease, 'startSignIn')
    const callbackOrigin = accountCallbackListenerOrigin(this.trustedHostOrigin)
    if (callbackOrigin === undefined) {
      throw new Error('the authenticated Host browser callback listener is unavailable')
    }
    const result = await this.callForObservation(
      'startSignIn',
      lease,
      remote => remote.startSignIn({ ...client }, callbackOrigin, 'web'),
    )
    if (!Object.is(generation, this.generation.getSnapshot())) {
      throw new SupersededReadError('remote account.startSignIn result belongs to a replaced Host generation')
    }
    return { view: accountViewOf(result), lease }
  }

  async cancelSignIn(id: string, lease: AccountObservationLease): Promise<AccountObservation> {
    const result = await this.callForObservation('cancelSignIn', lease, remote => remote.cancelSignIn(id))
    return { view: accountViewOf(result), lease }
  }

  async signOut(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountObservation> {
    const result = await this.callForObservation('signOut', lease, remote => remote.signOut({ ...client }))
    return { view: accountViewOf(result), lease }
  }

  async hasRunningAccountTasks(lease: AccountObservationLease): Promise<boolean> {
    const running = await this.callForObservation(
      'hasRunningAccountTasks',
      lease,
      remote => remote.hasRunningAccountTasks(),
    )
    if (typeof running !== 'boolean') throw new Error('remote account.hasRunningAccountTasks returned an invalid result')
    return running
  }

  private releaseStream(handle: RemoteAccountStreamHandle<unknown>): void {
    const cleanup = this.streams.get(handle)
    if (cleanup === undefined) return
    this.streams.delete(handle)
    cleanup()
    handle.dispose()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort(new SupersededReadError('remote Account adapter was disposed'))
    for (const handle of this.streams.keys()) this.releaseStream(handle)
  }
}

/** The `servers` map of one descriptor layer (own keys), or undefined. */
function plainServersOf(layer: unknown): Record<string, unknown> | undefined {
  if (typeof layer !== 'object' || layer === null || Array.isArray(layer)) return undefined
  const servers = (layer as { servers?: unknown }).servers
  return typeof servers === 'object' && servers !== null && !Array.isArray(servers)
    ? servers as Record<string, unknown>
    : undefined
}

/** The official settings namespace the shared Host MCP manager owns. */
const MCP_SERVER_SOURCES_NS = 'mcp-manager'

/**
 * The Remote MCP configuration-source read over the ONE committed settings
 * mirror. It never opens a second mirror and never writes: `ready` requires a
 * CURRENT committed settings read whose `mcp-manager.servers` effective value
 * is readable. A last-known (no-longer-current) snapshot is `stale`, and an
 * absent namespace is `unavailable` — neither may be presented as a key set.
 */
class RemoteMcpServerSourcesConfig implements McpServerSourcesConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): McpServerSources {
    const readiness = this.mirror.readiness()
    if (readiness === 'unavailable') {
      return { kind: 'unavailable', reason: 'no current Host settings snapshot is available' }
    }
    if (readiness !== 'ready') {
      return { kind: 'stale', reason: 'the Host settings snapshot is not current' }
    }
    const generation = this.mirror.readyGeneration()
    if (generation === undefined) {
      return { kind: 'stale', reason: 'the Host settings snapshot is not current' }
    }
    const descriptor = this.mirror.namespace(MCP_SERVER_SOURCES_NS)
    if (descriptor === undefined) {
      return {
        kind: 'unavailable',
        reason: 'the "mcp-manager" Host settings section is not mounted',
      }
    }
    const section = plainRecord(descriptor.value)
    const servers = section === undefined ? undefined : plainRecord(section.servers)
    if (servers === undefined) {
      return { kind: 'unavailable', reason: 'the "mcp-manager.servers" configuration is not readable' }
    }
    return {
      kind: 'ready',
      configuredNames: Object.freeze(Object.keys(servers)),
      generation,
      ...descriptor.revision === undefined ? {} : { revision: descriptor.revision },
    }
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }
}

/**
 * The Remote FR4 MCP server configuration read/write over the SAME committed
 * settings mirror (never a second mirror). `read()` requires a CURRENT
 * committed snapshot; a last-known one is `stale`, an absent namespace
 * `unavailable`. `mutate` is ONE official wire mutation at the caller's
 * pinned revision, fenced on the mirror's current Host generation; a lost
 * post-write refresh is `outcome-unconfirmed` (never replayed).
 */
class RemoteMcpServerConfigurationConfig implements McpServerConfigurationConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(): McpServerConfiguration {
    const readiness = this.mirror.readiness()
    if (readiness === 'unavailable') {
      return { kind: 'unavailable', reason: 'no current Host settings snapshot is available' }
    }
    if (readiness !== 'ready') {
      return { kind: 'stale', reason: 'the Host settings snapshot is not current' }
    }
    const generation = this.mirror.readyGeneration()
    if (generation === undefined) {
      return { kind: 'stale', reason: 'the Host settings snapshot is not current' }
    }
    const descriptor = this.mirror.namespace(MCP_SERVER_SOURCES_NS)
    if (descriptor === undefined) {
      return {
        kind: 'unavailable',
        reason: 'the "mcp-manager" Host settings section is not mounted',
      }
    }
    const section = plainRecord(descriptor.value)
    const servers = section === undefined ? undefined : plainRecord(section.servers)
    if (servers === undefined) {
      return { kind: 'unavailable', reason: 'the "mcp-manager.servers" configuration is not readable' }
    }
    if (typeof descriptor.revision !== 'number') {
      return { kind: 'unavailable', reason: 'the "mcp-manager" settings revision is not readable' }
    }
    const entries: McpClassifiedServerEntry[] = []
    const baseServers = plainServersOf(descriptor.base)
    for (const name of Object.keys(servers)) {
      const provenance = classifyMcpServerProvenance(descriptor.base, { servers }, name)
      if (provenance === undefined) continue
      const effective = projectMcpServerEntry(servers[name])
      if (effective === undefined) continue
      const baseKeys = baseDictKeysOf(baseServers?.[name])
      entries.push({ name, provenance, effective, ...baseKeys === undefined ? {} : { baseKeys } })
    }
    return {
      kind: 'ready',
      generation,
      revision: descriptor.revision,
      entries: Object.freeze(entries),
    }
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    ops: readonly { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[],
    expectedRevision: number,
    pinnedGeneration: object,
  ): Promise<McpConfigWriteOutcome> {
    // The generation fence runs TWICE: once here (fail fast, before anything is
    // queued) and once INSIDE the serialized write queue at dispatch time. The
    // queue is async: a Connection may swap Hosts between the entry check and
    // the actual RPC, and a Host B that happens to carry the same namespace
    // revision must still never receive Host A's edit intent. The dispatch-time
    // check throws out of the mirror's write task, which surfaces as this
    // method's failure — never as a dispatch.
    if (!Object.is(this.mirror.readyGeneration(), pinnedGeneration)) {
      return {
        kind: 'failed',
        failure: { kind: 'rejected', reason: 'the Host authority changed; re-read the configuration before saving' },
      }
    }
    const wireOps: RemoteSettingsPathOp[] = ops.map(op => op.op === 'set'
      ? { op: 'set', path: [...op.path], value: op.value }
      : { op: 'unset', path: [...op.path] })
    try {
      // `record`: a write whose post-settlement refresh cannot complete is a
      // committed-but-unverified fact (`outcome-unconfirmed`), never a fake
      // refusal — exactly the FR4 unconfirmed contract.
      await this.mirror.mutate(MCP_SERVER_SOURCES_NS, wireOps, expectedRevision, 'record', () => {
        if (!Object.is(this.mirror.readyGeneration(), pinnedGeneration)) {
          // Thrown inside the queue BEFORE the RPC: the write was never
          // dispatched, so this is a PROVEN refusal of a stale-authority
          // intent. The `settings/writer-superseded` code (a registered
          // pre-invocation refusal in the shared classifier) keeps the
          // settlement `rejected` instead of `outcome-unconfirmed`.
          throw Object.assign(
            new Error('the Host authority changed before the write was dispatched'),
            { code: 'settings/writer-superseded' },
          )
        }
      })
    } catch (error) {
      const message = remoteFailureMessage(error)
      const code = remoteFailureCode(error)
      if (code === 'settings/conflict' || /changed since it was read|SETTINGS_CONFLICT/u.test(message)) {
        return { kind: 'failed', failure: { kind: 'conflict', reason: message } }
      }
      // A failure this classifier cannot prove was a pre-dispatch refusal is
      // INDETERMINATE: the official controller may have committed the edit and
      // failed only in its own post-write read, so reporting `rejected` would
      // claim the configuration did not change. `outcome-unconfirmed` is the
      // truthful settlement and is never replayed.
      const settlement = classifyRemoteWriteFailure(error)
      return {
        kind: 'failed',
        failure: settlement.kind === 'rejected'
          ? { kind: 'rejected', reason: message }
          : { kind: 'outcome-unconfirmed', reason: message },
      }
    }
    // Saved is a READ-BACK fact: only a current committed snapshot that still
    // speaks for the same generation verifies the write.
    const readBack = this.read()
    if (readBack.kind !== 'ready') {
      return {
        kind: 'failed',
        failure: { kind: 'outcome-unconfirmed', reason: readBack.reason },
      }
    }
    if (!Object.is(readBack.generation, pinnedGeneration)) {
      return {
        kind: 'failed',
        failure: { kind: 'outcome-unconfirmed', reason: 'the Host authority changed while the write settled' },
      }
    }
    return { kind: 'saved', revision: readBack.revision }
  }
}

/* ------------------------------------------------------------------------- *
 * R8-E PR-2: per-package extension configuration.
 * ------------------------------------------------------------------------- */

function validRemoteSettingsRevision(revision: unknown): revision is number {
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
}

/**
 * The Remote per-package extension-config domain over the ONE committed
 * Settings mirror. A `ready` read requires a CURRENT mirror generation and a
 * readable `data` projection. A write joins the EXISTING serialized mirror
 * queue, re-checks the captured generation and revision at dispatch, and is
 * `accepted` only when a post-write authoritative `describe()` still serves
 * the same generation. No second mirror, write counter or optimistic value.
 */
class RemoteExtensionConfigsConfig implements ExtensionConfigsConfig {
  private readonly mirror: RemoteConfigMirror
  private readonly refreshRead: () => Promise<void>

  constructor(mirror: RemoteConfigMirror, refreshRead: () => Promise<void>) {
    this.mirror = mirror
    this.refreshRead = refreshRead
  }

  read(packageName: string): ExtensionConfigRead {
    const readiness = this.mirror.readiness()
    if (readiness === 'unavailable') {
      const failure = this.mirror.lastRefreshFailure()
      if (this.mirror.usable() && failure !== undefined) {
        return { kind: 'unreadable', reason: `the Host settings read failed: ${remoteFailureMessage(failure)}` }
      }
      return { kind: 'unavailable', reason: 'no current Host settings snapshot is available' }
    }
    if (readiness !== 'ready') {
      return { kind: 'stale', reason: 'the Host settings snapshot is not current' }
    }
    const generation = this.mirror.readyGeneration()
    if (generation === undefined) {
      return { kind: 'stale', reason: 'the Host settings snapshot is not current' }
    }
    const namespace = extensionConfigRowId(packageName)
    const view = this.mirror.namespace(namespace)
    if (view === undefined) {
      return { kind: 'unavailable', reason: `the "${namespace}" extension Config row is not mounted` }
    }
    if (!validRemoteSettingsRevision(view.revision)) {
      return { kind: 'unreadable', reason: 'the official Host settings revision is not readable' }
    }
    const effective = projectExtensionConfigData(view.value)
    const inherited = projectExtensionConfigData(view.base)
    const user = projectExtensionConfigData(view.user)
    if (effective.kind === 'invalid') return { kind: 'unreadable', reason: effective.reason }
    if (inherited.kind === 'invalid') return { kind: 'unreadable', reason: inherited.reason }
    if (user.kind === 'invalid') return { kind: 'unreadable', reason: user.reason }
    return {
      kind: 'ready',
      packageName,
      generation,
      revision: view.revision,
      effective: effective.value,
      inherited: inherited.value,
      user: user.value,
      userDataPresent: extensionConfigUserDataPresent(view.user),
    }
  }

  async refresh(): Promise<void> {
    await this.refreshRead()
  }

  async mutate(
    packageName: string,
    ops: readonly ExtensionConfigDataOp[],
    expectedRevision: number,
    pinnedGeneration: object,
  ): Promise<SectionMutationOutcome> {
    // The generation fence runs TWICE: here (fail fast) and inside the shared
    // serialized queue at dispatch. A Connection may swap Hosts while the write
    // waits; a Host B carrying the same revision must never receive Host A's
    // intent.
    const currentGeneration = this.mirror.readyGeneration()
    if (currentGeneration === undefined || !Object.is(currentGeneration, pinnedGeneration)) {
      return { kind: 'rejected', reason: 'the Host authority changed; refresh before saving' }
    }
    if (ops.length === 0) return { kind: 'rejected', reason: 'no settings fields were staged' }
    const snapshot = snapshotExtensionConfigOps(ops)
    if (snapshot.kind === 'invalid') return { kind: 'rejected', reason: snapshot.reason }
    const namespace = extensionConfigRowId(packageName)
    const current = this.mirror.namespace(namespace)
    if (current === undefined) {
      return { kind: 'rejected', reason: `the "${namespace}" extension Config row is not mounted` }
    }
    if (!validRemoteSettingsRevision(current.revision)) {
      return { kind: 'rejected', reason: 'the official Host settings revision is not readable' }
    }
    if (current.revision !== expectedRevision) {
      return { kind: 'conflict', reason: 'the Host settings section changed since it was read' }
    }
    const wireOps: readonly RemoteSettingsPathOp[] = snapshot.ops.map(op => op.op === 'set'
      ? { op: 'set' as const, path: ['data', ...op.path], value: op.value }
      : { op: 'unset' as const, path: ['data', ...op.path] })
    let dispatchAdmitted = false
    try {
      // `record`: a committed write whose post-settlement refresh cannot
      // complete remains `outcome-unconfirmed`, never a fake refusal. The
      // mirror's post-write `describe()` is the only new authority.
      await this.mirror.mutate(namespace, wireOps, expectedRevision, 'record', (descriptor, queuedRevision) => {
        if (!Object.is(this.mirror.readyGeneration(), pinnedGeneration)) {
          throw Object.assign(new Error('the Host authority changed before dispatch'), { code: 'settings/writer-superseded' })
        }
        if (descriptor.revision !== expectedRevision || queuedRevision !== expectedRevision) {
          throw Object.assign(new Error('the Host settings section changed since it was read'), { code: 'settings/conflict' })
        }
        dispatchAdmitted = true
      })
    } catch (error) {
      const reason = remoteFailureMessage(error)
      const code = remoteFailureCode(error)
      if (code === 'settings/conflict' || code === 'SETTINGS_CONFLICT') {
        return { kind: 'conflict', reason }
      }
      if (!dispatchAdmitted) {
        return { kind: 'rejected', reason }
      }
      // The official controller can label a post-persistence Loader failure as
      // `settings/rejected`; only Gateway pre-invocation refusals prove the
      // write never ran. Everything else stays unconfirmed and is never retried.
      if (code === 'gateway/bad-request' || (code !== undefined && GATEWAY_PRE_INVOCATION_CODES.has(code))) {
        return { kind: 'rejected', reason }
      }
      return { kind: 'outcome-unconfirmed', reason }
    }
    const readBack = this.read(packageName)
    if (readBack.kind !== 'ready') {
      return { kind: 'outcome-unconfirmed', reason: readBack.reason }
    }
    if (!Object.is(readBack.generation, pinnedGeneration)) {
      return { kind: 'outcome-unconfirmed', reason: 'the Host authority changed while the write settled' }
    }
    return { kind: 'accepted' }
  }
}
