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
  AccountConfig,
  AuthorizationConfig,
  ConfigPort,
  CredentialConfig,
  FooterCommandTrust,
  FooterCustomItemsConfig,
  FooterCustomItemsRaw,
  PermissionConfig,
  PresetDefaultConfig,
  PresetDefaultDecision,
  ProviderProfileConfig,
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
} from '../host-settings-sections.ts'
import { SupersededReadError } from '../read-error.ts'
import { RemoteAccountConfig } from './config/account.ts'
import { RemoteCredentialConfig } from './config/credential.ts'
import { RemoteConfigMirror, mutateRemoteSection, projectRemoteView, readRemoteSection, readRemoteSnapshot } from './config/mirror.ts'
import { RemoteProviderProfileConfig } from './config/provider.ts'
import { plainRecord, stableJson, validRemoteSettingsRevision } from './config/shared.ts'
import type { RemoteConfigEventsSource, RemoteConfigReadiness, RemoteConfigRuntimeSource, RemoteSettingsNamespaceView, RemoteSettingsPathOp } from './config/shared.ts'
import { RemoteConfigWriteLifetime } from './config-write-lifetime.ts'
import { RemoteAuthorizationConfig } from './authorization-remote.ts'
import type { RemoteCommandsSource } from './host-command-remote.ts'
import { classifyRemoteWriteFailure, remoteFailureCode, remoteFailureMessage } from './write-failure.ts'
import { GATEWAY_PRE_INVOCATION_CODES, isRemoteBusinessRefusalCode } from '../write-outcome.ts'
import type { PermissionPresetApplyOutcome } from '../config-port.ts'
import { SETTINGS_WRITE_NOT_DISPATCHED_CODE } from '../config-port.ts'
import type { TimelineSettingsConfig } from '../timeline/port.ts'
import type { TimelineSettingsSnapshot } from '../../domain/timeline/types.ts'

export type { RemoteAccountStreamHandle, RemoteAccountRemotes } from './config/account.ts'
export { RECORD_DELETE_UNCONFIRMED_CODE, RecordDeleteUnconfirmedError } from './config/credential.ts'
export type { RemoteConfigEventsSource, RemoteConfigReadiness, RemoteConfigRuntimeSource, RemoteCredentialInfoView, RemoteCredentialsRemotes, RemoteLlmDirectoryRemotes, RemotePermissionCatalogView, RemotePermissionPresetOption, RemotePermissionPresetRemotes, RemoteSettingsDescribeValue, RemoteSettingsNamespaceView, RemoteSettingsPathOp, RemoteSettingsRemotes } from './config/shared.ts'

/* ------------------------------------------------------------------------- *
 * Adapter-owned Host schema knowledge (never crosses the port).
 * ------------------------------------------------------------------------- */

const TUI_SETTINGS_NS = 'pi-tui-preferences'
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
