/**
 * The config domain port (M1.9) — the semantic contract between the TUI
 * and the Host-owned CONFIGURATION it reads and mutates: the TUI settings
 * document, provider profiles, credentials, authorization flows, permission
 * presets and the saved preset default. Implemented by
 * `src/runtime/direct/` (Direct, the production default) and by
 * `src/runtime/remote/config-remote.ts` (the experimental Remote backend).
 *
 * The port deliberately exposes semantic operations, never generic
 * settings/credentials/authorization service objects (no
 * `settings.get(namespace)` / `settings.mutate(namespace, arbitraryPatch)`
 * god API — the Direct adapter owns the Host schema knowledge, e.g. the
 * `llm-pi-ai` / `permission` / `agent-preset-registry` namespaces). Host schema
 * knowledge is NOT the consumer's business: a command handler never names
 * a settings namespace or path — and the DTOs that cross the port carry
 * SEMANTIC facts only (`CredentialProviderOption.canProvisionProfile`),
 * never a namespace or a path (the adapter maps its schema knowledge to
 * the flag; a Remote adapter computes the same flag from the wire).
 *
 * Wire mapping: `settings.*` / `credentials.*` remotes plus the Session
 * `userQuestions` / Inbox projections. Operations with no 1:1 Remote are
 * marked `INTENTIONAL_UNSUPPORTED_IN_M3` in the contract comments and in the
 * current Remote composition's unsupported set (credential record read/delete,
 * session approval-policy override, authorization flows).
 *
 * Full contract: docs/architecture/host-client.md + docs/architecture/host-client.md.
 * @module @xmoon76/dsh-pi-tui/runtime/config-port
 */

import type { FooterCommandConfig } from '../domain/footer/command-config.ts'
import type { FooterCustomItemsParseResult } from '../domain/footer/custom-items.ts'
import type { McpClassifiedServerEntry } from '../domain/mcp/server-config.ts'
import type { WebProviderSelectionFacts } from '../domain/web-provider-settings.ts'
import type { TimelineSettingsConfig } from './timeline/port.ts'

/** The TUI settings document (theme/iconStyle/footer/footerLayout/
 * footerCustomItems/fullscreen/busyEnter/localShellSandbox/homeEndKeys/
 * displayPreset/wheelScrollLines). `displayPreset` is the canonical display
 * authority (the DSH 0.1.7 profile-owned `tui-app` Config references are the
 * runtime backend; `focusMode` retired to a legacy-migration input only).
 * The old `history` field moved to $DSH_HOME/user-history/*.jsonl and is
 * deliberately NOT part of the document anymore. `footerLayout` is the
 * M2 versioned custom layout (nested settings object), absent when not
 * configured. The user keybinding overrides (`keybindings`) ride as a
 * whole-value RAW field of the profile-owned plugin Config — the field is
 * deliberately not a semantic DTO: the keybinding shape is owned by
 * src/tui/keybindings/config.ts (the only validator), and the settings
 * document is the storage the Direct adapter passes through verbatim.
 * A future Remote adapter MUST preserve this raw field verbatim too
 * (get/replace round-trip), never reinterpret it — add a Remote-shaped
 * contract test when the wire backend lands. */
export interface TuiSettingsDoc {
  theme: string
  iconStyle: string
  footer: string
  footerFallbackMode?: string
  footerLayout?: unknown
  /** PR C: untrusted whole-document pass-through for custom definitions. The
   * USER-owned semantic read is `ConfigPort.footerCustomItems`; consumers
   * must not treat this merged/resolved value as an authority because a
   * project layer may contribute it. It remains here so get/replace cycles
   * preserve the stored field verbatim. */
  footerCustomItems?: unknown
  /** The M5 command status surface's TRUSTED configuration (the user-layer
   * `footerCommand` value, validated by footer/command-trust). Part of the
   * SEMANTIC document: a whole-document replace that drops it would wipe
   * the trusted command config on the next get/replace cycle (the
   * review's P2 — the same migration contract as the raw `keybindings`
   * pass-through above; the value is re-validated by
   * footer/command-trust on every read, so the field rides VERBATIM). */
  footerCommand?: import('../domain/footer/command-trust.ts').FooterCommandSettings
  fullscreen: string
  busyEnter: string
  localShellSandbox: string
  homeEndKeys: string
  /** Mid-turn progress-update cadence ('off' | 'milestones' | 'frequent');
   * absent/invalid values resolve to milestones. */
  progressUpdates?: string
  /** Visible-answer density guidance ('default' | 'concise' |
   * 'explanatory'); absent/invalid values resolve to default. */
  responseStyle?: string
  /** Git attribution guidance mode ('off' | 'product' | 'product-model');
   * absent/invalid values resolve to off. Agent prompt policy only — no
   * Git hooks, no command interception. */
  gitAttribution?: string
  displayPreset?: string
  /** Completion-notification mode: 'unfocused' (default) | 'always' |
   * 'off' — when the main agent's settlement notifies the terminal. */
  notificationMode: string
  /** Completion-notification method: 'auto' (default) | 'osc9' |
   * 'osc777' | 'bell' — how the notification is delivered. */
  notificationMethod: string
  /** Terminal-progress protocol selection ('off' | '9;4' | '7501' | the
   * '9;4+7501' default) for the native terminal status protocols. A
   * presentation selection only — deliberately distinct from `progressUpdates`,
   * which controls the Agent's narration cadence. */
  terminalProgress: string
  /** The fullscreen mouse-wheel step (`1/2/3/5/8`, default `1`). A
   * Client preference persisted in the TUI settings document — never a
   * Session / Agent state; a future Remote adapter round-trips it like
   * every other TUI setting, with no dedicated RPC. */
  wheelScrollLines: string
  /** Companion pane preferences (parsed by the application companion layer);
   * optional in the DTO so existing test literals stay valid, always filled
   * with the schema defaults by the Remote projection. */
  companionOpenMode?: string
  companionHost?: string
  companionMinColumns?: string
  companionSplitPercent?: string
  companionDisabledPanels?: string
  keybindings?: unknown
}

/** The structural 0.1.7 SettingsForms surface the TUI preference writers use
 * (the service resolves from the dsh installation; this is never a package
 * dependency). Shared by the Direct adapter and the Host-owned migration so a
 * non-Direct owner never imports the Direct adapter module. */
export interface SettingsFormsLike {
  describe(options?: { readonly redactSecrets?: boolean }): readonly TuiSettingsDescriptorLike[] | undefined
  mutate(
    ns: string,
    ops: readonly TuiSettingsPathOp[],
    expectedRevision?: number,
  ): Promise<unknown>
}

/** The descriptor slice the TUI preference writers/trust reads consume. */
export interface TuiSettingsDescriptorLike {
  readonly ns: string
  /** The form-projected EFFECTIVE value (volatile fields only). */
  readonly value?: unknown
  /** The form-projected USER profile override. */
  readonly user?: unknown
  readonly revision?: number
}

/** One path-addressed form edit (the 0.1.7 `SettingsPathOp` shape). */
export type TuiSettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** The canonical profile row id / Settings namespace for the durable TUI
 * preferences (M6 PR-A). Every backend reads and writes this ONE row; the
 * retired `tui-app` / `split-host-pi-tui-runtime` namespaces are migration
 * sources only. */
export const CANONICAL_TUI_SETTINGS_NS = 'pi-tui-preferences'

/** The TUI settings document surface (get/replace — the same shape the
 * commands surface consumes; the runner wires the registered settings
 * document). The port is deliberately get/replace ONLY: no watch /
 * subscribe callback. Change observation is explicit on the consumer
 * side — e.g. `/keybindings reload` re-reads the document — because a
 * callback could not map across the process boundary in the future
 * Remote adapter (migration rule: no callbacks across the wire). */
export interface TuiSettingsConfig {
  get(): TuiSettingsDoc
  replace(doc: TuiSettingsDoc): unknown
  /** Optional stable identity when several wrappers share one backend. */
  readonly mutationQueueKey?: object
}

/**
 * Serialize every whole-document TUI-settings transaction in this process.
 * The port has no compare-and-swap token, so a queue keyed only by one wrapper
 * object would still allow two adapters around the same backend to lose a
 * get → modify → replace update. The shared fallback key closes that gap;
 * future adapters may expose a stable object as `mutationQueueKey` when they
 * need independent settings stores while preserving the same queue contract.
 */
const sharedTuiSettingsMutationKey = {}
const tuiSettingsMutationQueues = new WeakMap<object, Promise<void>>()

export function serializeTuiSettingsMutation<T>(
  settings: TuiSettingsConfig,
  task: () => T | PromiseLike<T>,
): Promise<T> {
  const key = settings.mutationQueueKey ?? sharedTuiSettingsMutationKey
  const previous = tuiSettingsMutationQueues.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(task)
  tuiSettingsMutationQueues.set(key, current.then(() => undefined, () => undefined))
  return current
}

/** The USER-layer footer-command trust read (M5, plan §17.4): whether the
 * USER layer of the settings document declares the footer command mode
 * AND a trusted command. The adapter owns the settings descriptor access
 * (a Remote adapter replays the same facts from the wire) — the runner
 * never touches the raw settings service for the trust gate. PR D extends
 * the same read with the SEMANTIC activation projection: the ids the USER
 * layer authorizes for custom command item execution, derived from the
 * USER's OWN mode declarations (never the merged value). */
export interface FooterCommandTrust {
  /** The user layer's declared footer mode ('command' when the user opted
   * in), undefined when the user layer has no opinion. */
  readonly userFooterMode: string | undefined
  /** The trusted command config (the user layer's footerCommand, bounds
   * validated), undefined when untrusted/absent. */
  readonly command: FooterCommandConfig | undefined
  /** The ids the USER layer AUTHORIZES to execute custom command items:
   * the USER custom layout's refs, but ONLY while the USER layer itself
   * declares `footer: custom`. A stale leftover layout under
   * `footer: default/compact` authorizes nothing, and `footer: command`
   * authorizes nothing while the whole-footer surface runs — a project
   * merged layout can render user:* ids, but it can never activate a
   * dormant USER command. */
  readonly userCommandItemActivationIds: ReadonlySet<string>
  /** The ids authorized for the native FALLBACK surface (a merged
   * `footer: command` the USER layer does not own). The FULL semantic is
   * encoded here — no caller can forget the outer mode gate:
   * `USER footer === 'command'` AND `USER footerFallbackMode === 'custom'`
   * AND a valid USER layout → its refs, otherwise empty. A USER who never
   * opted into command mode authorizes nothing even with stale fallback
   * metadata. */
  readonly userCommandItemFallbackActivationIds: ReadonlySet<string>
}

/** The USER-layer Custom Text/Command definition read (PR C + PR D). The
 * adapter reads the settings descriptor's user section. `get()` is the safe
 * runtime projection; `rawForPersistence()` is a detached exact USER-layer
 * storage projection and exists only for whole-document round-trips.
 * Merged/project settings never reach either surface — a project-layer
 * `kind:'command'` definition can therefore never reach the command item
 * runtime (PR D §11: this read is the ONLY executable source). */
export interface FooterCustomItemsConfig {
  /** Valid Custom Text/Command definitions plus a fail-soft invalid-entry
   * count. */
  get(): FooterCustomItemsParseResult
  /** A detached raw value, or `unavailable` when it cannot be read safely. */
  rawForPersistence(): FooterCustomItemsRaw
}

/** Result of reading the USER-layer raw custom-item storage value. */
export type FooterCustomItemsRaw =
  | { readonly kind: 'available'; readonly value: unknown }
  | { readonly kind: 'unavailable' }

/** The TUI settings document surface as the commands surface names it
 * (kept as the public commands-surface type — see commands.ts). Like
 * TuiSettingsConfig: get/replace only, never a watch callback. */
export interface TuiSettingsLike {
  get(): TuiSettingsDoc
  replace(doc: TuiSettingsDoc): unknown
  /** Optional stable identity for shared-backend wrappers. */
  readonly mutationQueueKey?: object
}

/** One /login credential target as the CLIENT sees it — a detached DTO
 * with SEMANTIC facts only. The adapter owns every Host schema fact: a
 * consumer never sees a settings namespace or path, only
 * `canProvisionProfile` (whether a keyless profile write for this route
 * would be accepted by the Host). A Remote adapter computes the same flag
 * from the wire. */
export interface CredentialProviderOption {
  /** The provider route key (the settings dict key, e.g. `acme-gateway`). */
  readonly route: string
  /** The human label (the picker row). */
  readonly label: string
  /** The env-var reference this target names (to set or clear). */
  readonly ref: string
  /** Whether a user profile already exists for the route. */
  readonly configured: boolean
  /**
   * Whether the owning adapter knows this route only because configuration
   * declared it — a hand-written gateway the installed catalog ships nothing
   * about. Only such routes need the full add wizard.
   */
  readonly declared: boolean
  /**
   * Whether the route's profile EXPLICITLY names a credential reference
   * (`apiKeyEnv` set to a non-empty env-var name). False for a keyless
   * profile (provider-native auth — an authorization flow owns the
   * credential record), for a bare profile, and for the unconfigured case
   * where the reference is only the derived convention. An explicitly
   * named reference wins over any authorization flow for the same route.
   */
  readonly namesCredential: boolean
  /** Group label for the picker (configured / available / custom). */
  readonly group: 'configured' | 'available' | 'custom'
  /** Whether a keyless profile write for this route would be ACCEPTED by
   * the Host (a real writable slot exists — false for the deepseek
   * official builtin, which has no provider-profile section, and for a
   * route whose directory entry does not map to one). A directory race
   * after the read is still reported by the write's explicit outcome. */
  readonly canProvisionProfile: boolean
}

/** One provider profile's detached Host facts (the Models detail pane). All
 * fields are semantic presentation facts; no settings namespace or path
 * crosses the port. A route without a profile answers `configured: false`. */
export interface ProviderProfileFacts {
  readonly route: string
  readonly configured: boolean
  readonly api?: string
  readonly baseURL?: string
  readonly displayName?: string
  readonly models: readonly string[]
  /** The explicit `apiKeyEnv` reference, when the profile names one. */
  readonly apiKeyEnv?: string
}

/** The safe manual-edit guidance for a complex profile: the confirmed USER
 * profile patch path (never guessed), when the Host profile context exposes
 * one. */
export interface ProviderConfigGuide {
  readonly profilePatchPath?: string
}

/**
 * ONE detached provider snapshot: the merged provider options (one entry per
 * provider ROUTE) and the profile facts of every route, read in a SINGLE
 * pass.
 *
 * The adapter reads the configurable-provider directory ONCE and the settings
 * ONCE per snapshot: a large installation must never pay one settings read
 * (and one deep copy of a large section) PER PROVIDER ROUTE. The snapshot is
 * the one authoritative read the Models page projects from — the page never
 * re-reads a route on its own.
 *
 * The ROUTE is the provider identity: two routes may name the SAME credential
 * reference, and both stay in the snapshot (the credential READ is
 * deduplicated by reference in the read planner, never by dropping a
 * provider).
 */
export interface ProviderCatalogSnapshot {
  /** The merged provider options, one entry per provider route. */
  readonly options: readonly CredentialProviderOption[]
  /** The detached profile facts of every route in `options`. */
  readonly profiles: readonly ProviderProfileFacts[]
  /**
   * Why the catalog could not be read AUTHORITATIVELY (a failed directory
   * or settings read). `undefined` means the snapshot is authoritative.
   * A failed read is never an empty catalog: a consumer must show the
   * failure instead of presenting "no providers".
   */
  readonly failure?: string
  /**
   * Whether the values are the LAST KNOWN ones and not current (a stale
   * mirror): the directory and the settings may come from different
   * generations, so a consumer must mark them as not current instead of
   * presenting them as a fresh read.
   */
  readonly stale?: boolean
}

/** The provider-profile sub-domain: the add-provider wizard and the
 * /login merge. The adapter owns the Host schema knowledge — a consumer
 * names a ROUTE, never a settings namespace or path: the merged
 * credential options (directory + per-entry sections + the settings-only
 * fallback) arrive as one semantic read of detached DTOs, and the keyless
 * profile write resolves the route's location internally. */
export interface ProviderProfileConfig {
  /** Whether the settings service (the persistence surface) is present. */
  available(): boolean
  /** The merged /login credential options: the llm configurable-provider
   * directory over its PER-ENTRY settings sections when the llm service
   * is present, the settings-only fallback otherwise (the pure
   * domain/catalog/provider.ts merge, wired by the adapter). Detached DTOs with
   * semantic flags only — no settings namespace or path ever crosses. */
  listCredentialOptions(): readonly CredentialProviderOption[]
  /**
   * The ONE provider snapshot: the merged options AND every route's profile
   * facts, from a single directory + settings read. The Models page reads
   * the catalog through this one method, so a refresh never repeats the
   * directory enumeration or the settings read per route.
   */
  readCatalog(): ProviderCatalogSnapshot
  /** The detached profile facts of one route (the Models detail pane). */
  readProfile(route: string): ProviderProfileFacts
  /** The confirmed manual-edit guidance for complex profile fields. */
  configGuide(): ProviderConfigGuide
  /**
   * Persist the profile of a NEW provider route (the add-provider wizard;
   * the adapter owns the llm-pi-ai schema).
   *
   * The write is CONDITIONAL: the adapter refuses when the route already
   * has a profile, and it checks the write against the revision its own
   * decision was read at. A profile configured in the meantime is therefore
   * REFUSED (the caller re-reads and retries) — never overwritten.
   */
  writeProfile(route: string, profile: Record<string, unknown>): Promise<void>
  /** After a successful authorization: write a MINIMAL keyless profile for
   * a catalog route (never an apiKeyEnv — provider-native auth keeps the
   * request path off an unset reference). The adapter resolves the
   * route's profile location internally from the CURRENT directory. The
   * outcome is EXPLICIT: a hostile route (or a route that vanished from
   * the directory) is a `skipped` result with the reason — a caller can
   * never present a non-write as a success. */
  writeKeylessProfile(route: string): Promise<{ kind: 'written' } | { kind: 'skipped'; reason: string }>
}

/** The credentials sub-domain: API-key references and stored credential
 * records. Common DTOs never carry secret values — a secret appears only
 * as the explicit write parameter of `setReference`. */
export interface CredentialConfig {
  /** Whether the credentials service is available in this deployment. */
  available(): boolean
  /** Store one reference credential (the /login API-key path). */
  setReference(ref: string, secret: string): Promise<void>
  /** Clear one reference credential (/logout). */
  unsetReference(ref: string): Promise<void>
  /**
   * Whether this backend can enumerate and delete stored credential RECORDS.
   *
   * The two key spaces are disjoint: the generated `credentials` Remote
   * publishes only REFERENCE `describe/set/unset`, while a stored record is
   * addressed by the official `<scope>/<id>` `CredentialKey`. M6-1 F7B adds the
   * private `piTuiCredentialRecords` namespace for the record half, so Direct
   * (the official store in process) and a Split backend that mounts that
   * namespace both answer `true`.
   *
   * The distinction is the point: a consumer must present "this backend cannot
   * list stored records" instead of treating a rejection as an empty list, and
   * a SUPPORTED backend whose read really failed must still surface that
   * failure rather than being reported as a capability gap.
   */
  recordsSupported(): boolean
  /** Delete one stored credential record (/logout; the authorization
   * flow's durable record). */
  deleteRecord(key: string): Promise<void>
  /** Whether one reference is configured (presence only). */
  describeReference(ref: string): Promise<{ configured: boolean; source?: string }>
  /** Every stored credential record (presence + kind only). */
  listRecords(): Promise<readonly { key: string; kind?: string }[]>
  /** Subscribe to credential surface changes (reference- and
   * record-updated — the footer/welcome refresh; a listener is a LOCAL
   * subscription callback, never a wire callback). Returns the
   * UNSUBSCRIBE — a surface remount/HMR must dispose, never accumulate. */
  onChanged(listener: () => void): () => void
}

/** One authorization flow as the /login surface sees it — a DETACHED DTO with
 * semantic facts only (the application command layer's /login helpers consume
 * it). `key` is the detached key identity, the same string form
 * {@link AuthorizationConfig.begin} accepts; no Host credential object or Host
 * package type crosses this port. The Direct adapter interprets the Host
 * authorization entries into this shape. */
export interface AuthorizationFlowTarget {
  kind: 'authorization'
  /** The provider route the flow authenticates, when the key's scope maps one
   * (llm-pi-ai flows are keyed `llm-pi-ai/<route>`); undefined for flows owned
   * by other plugins that no route profile addresses. */
  route?: string
  /** The detached key identity this flow writes. */
  key: string
  /** User-facing label of what is being authorized. */
  label: string
  /** The offered sign-in methods, most preferred first. */
  methods: readonly { id: string; label: string }[]
  /** Whether an attempt is running for this key right now. */
  inFlight: boolean
}

/** A detached authorization notice (the message, and the page/code the
 * human must act on — never a secret). */
export interface AuthorizationNoticeEvent {
  message: string
  url?: string
  code?: string
}

/** A detached authorization prompt: the QUESTION the human must answer.
 * `select` answers with the chosen option's id. No callback, no signal —
 * the answer rides `respond`, and a flow withdrawing a prompt arrives as
 * a `prompt-withdrawn` event. */
export type AuthorizationPromptEvent =
  | { kind: 'text'; message: string; placeholder?: string }
  | { kind: 'secret'; message: string; placeholder?: string }
  | { kind: 'select'; message: string; options: readonly { id: string; label: string; description?: string }[] }

/** One attempt event as the consumer sees it (detached DTOs only — a
 * Remote adapter replays the same shapes from the wire). */
export type AuthorizationFlowEvent =
  | { kind: 'notice'; attemptId: string; notice: AuthorizationNoticeEvent }
  | { kind: 'prompt'; attemptId: string; promptId: string; prompt: AuthorizationPromptEvent }
  | { kind: 'prompt-withdrawn'; attemptId: string; promptId: string }
  | { kind: 'settled'; attemptId: string; status: 'authorized' | 'cancelled' | 'failed'; code?: string; message?: string }
  | { kind: 'unconfirmed'; attemptId: string; reason: string }

/** The authorization sub-domain: provider sign-in flows. The seam owns
 * the protocol/lifecycle; this port exposes the targets and an
 * EVENT-DRIVEN attempt surface — the TUI never hands the Host a
 * callback-bearing interaction (transport rule: only data, identities,
 * methods and events cross the boundary). */
export interface AuthorizationConfig {
  /** Whether the authorization service is available in this deployment. */
  available(): boolean
  /** The registered flows as detached targets. */
  listTargets(): readonly AuthorizationFlowTarget[]
  /**
   * Re-read the roster from the authoritative Host (one bounded read, never a
   * background poll). Direct reads the official in-process registry; Remote
   * issues the private `piTuiAuthorization/list` call. A failed Remote read
   * leaves the state `stale` (never an empty "ready" roster).
   */
  refreshTargets(): Promise<void>
  /**
   * How current {@link listTargets} is. `ready` = an authoritative read for the
   * CURRENT Connection generation; `unavailable` = the Host has no
   * authorization service (definite, not stale); `stale` = the roster could
   * not be read for this generation (or was never read).
   */
  targetsState(): 'ready' | 'unavailable' | 'stale'
  /** Start one flow. The attempt's notices/prompts/settlement arrive on
   * the event subscription; `respond`/`cancel` answer it. */
  begin(request: {
    key: string
    method?: string
    signal?: AbortSignal
  }): Promise<{ kind: 'started'; attemptId: string } | { kind: 'unavailable' }>
  /** Subscribe to attempt events (a LOCAL listener — never a wire
   * callback); returns the unsubscribe. */
  onEvent(listener: (event: AuthorizationFlowEvent) => void): () => void
  /** Answer the pending prompt of an attempt (null = the human declined).
   */
  respond(attemptId: string, promptId: string, answer: string | null): Promise<void>
  /** Withdraw one whole attempt (a Cancel action). */
  cancel(attemptId: string): Promise<void>
}

/** The permission sub-domain: permission preset names, the persisted
 * default, and preset application (/yolo). The session's INDEPENDENT
 * approval-policy/sandbox read and the approval write moved to
 * `SessionPolicyPort` (M6-1 F8); this sub-domain carries no approval
 * contract. */
export interface PermissionConfig {
  /** The advertised preset names, in the preset table's declaration order.
   *  `undefined` means NO catalog read has succeeded yet (unknown). A failed
   *  catalog read keeps the LAST-KNOWN list readable and is reported through
   *  {@link catalogFailure}; an empty array is an authoritative empty catalog. */
  presetNames(): readonly string[] | undefined
  /** The permission-catalog read failure of the last committed snapshot, or
   *  undefined when the last read succeeded. While set, {@link presetNames}
   *  is last-known, never an authoritative write/candidate authority. */
  catalogFailure(): string | undefined
  /** The persisted default preset (settings), undefined when absent or
   * unreadable. */
  defaultPreset(): string | undefined
  /** Persist the default preset for future sessions. */
  setDefaultPreset(name: string): Promise<void>
  /** Apply one permission preset to a live session (/yolo applies
   * `danger-full-access` through the OFFICIAL command line so the switch
   * takes the exact host path — sandbox + approval writer + policy-change
   * message + preset log).
   *
   * `signal` is REQUIRED: the official `/permission` command reads
   * `signal.aborted` before it dispatches, so every real UI/runner caller
   * must supply its own live lifetime signal (never a fake or orphan
   * controller). */
  applyPermissionPreset(
    sessionId: string,
    presetId: string,
    signal: AbortSignal,
  ): Promise<PermissionPresetApplyOutcome>
}

/** The semantic outcome of one permission-preset apply (PR4 §6.3). An
 * `indeterminate` settle means the write was DISPATCHED but its result is
 * unobservable (e.g. a post-dispatch transport cancellation): it stays
 * observable as indeterminate — never silently downgraded to `unavailable`,
 * never retried. */
export type PermissionPresetApplyOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'unavailable'; readonly cause: 'commands' | 'permission' }
  | { readonly kind: 'indeterminate'; readonly reason: string }

/** One official allowed child-LLM route (the exact provider+model pair
 * the official `subagent-model-selection-settings` section authorizes). */
export interface SubagentAllowedModelRoute {
  readonly provider: string
  readonly model: string
}

/** A staged edit of one field in an official volatile Settings section. */
export type FieldPatch<T> =
  | { readonly kind: 'set'; readonly value: T }
  | { readonly kind: 'reset' }

/** Only semantic field names and values cross the application port. */
export type SectionPatch<T extends object> = {
  readonly [K in keyof T]?: FieldPatch<T[K]>
}

/** One current official Host Settings descriptor projected into typed facts. */
export type SectionRead<T extends object> =
  | {
      readonly kind: 'ready'
      readonly generation: object
      readonly revision: number
      readonly effective: T
      readonly inherited: T
      /** Effective-to-inherited difference; not USER patch key presence. */
      readonly overridden: Readonly<Record<keyof T, boolean>>
    }
  | { readonly kind: 'unavailable' | 'unreadable'; readonly reason: string }

/** The Settings RPC settlement before the required authoritative readback. */
export type SectionMutationOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'conflict'; readonly reason: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'outcome-unconfirmed'; readonly reason: string }

/** Each path is relative to the Config carrier's data field. */
export type ExtensionConfigDataOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** One per-package extension-config read from the official Settings form. */
export type ExtensionConfigRead =
  | {
      readonly kind: 'ready'
      readonly packageName: string
      /** Opaque, current Host/Connection identity; never serialized. */
      readonly generation: object
      readonly revision: number
      /** These are exactly descriptor.value/base/user's .data projections. */
      readonly effective: unknown
      readonly inherited: unknown
      readonly user: unknown
      /** Own-field presence at descriptor.user.data, not value inequality. */
      readonly userDataPresent: boolean
    }
  | { readonly kind: 'stale' | 'unavailable' | 'unreadable'; readonly reason: string }

/**
 * The per-package extension configuration sub-domain (R8-E PR-2).
 *
 * The ONLY business identity is the real npm package name from the official
 * package resolution; the adapter derives the profile-owned Config row id from
 * it. A read projects the row's `data` field from ONE authoritative Settings
 * descriptor into detached JSON values. A write is ONE official
 * revision-checked path mutation whose paths are relative to `data` and whose
 * outcome is accepted only after a fresh authoritative read-back.
 */
export interface ExtensionConfigsConfig {
  /** Read one package's current `data` projection, never a fabricated `{}`. */
  read(packageName: string): ExtensionConfigRead
  /** Direct resolves; Remote refreshes the EXISTING shared Settings mirror. */
  refresh(): Promise<void>
  /** ONE batch against the caller's captured current revision/generation. */
  mutate(
    packageName: string,
    ops: readonly ExtensionConfigDataOp[],
    expectedRevision: number,
    pinnedGeneration: object,
  ): Promise<SectionMutationOutcome>
}

/** Official DSH subagent limits, read from the volatile `subagent` section. */
export interface SubagentLimits {
  readonly maxDepth: number
  readonly maxActiveSubagents: number
}

/** One typed section of the official Host configuration. */
export interface SubagentLimitsConfig {
  read(): SectionRead<SubagentLimits>
  /** Direct already reads the Host; Remote refreshes the existing shared mirror. */
  refresh(): Promise<void>
  /** Dispatches one operation batch at the user's exact revision and generation. */
  mutate(
    patch: SectionPatch<SubagentLimits>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
}

export interface SubagentModelSelection {
  readonly enabled: boolean
  readonly allowedModels: readonly SubagentAllowedModelRoute[]
  /** Optional route used when a delegation omits route fields; independent
   *  of whether explicit selection is enabled. Omitted = inherit parent. */
  readonly defaultModel?: SubagentAllowedModelRoute
}

/** Official live Host model-selection preference, consulted on each delegation. */
export interface SubagentModelSelectionConfig {
  read(): SectionRead<SubagentModelSelection>
  /** Direct already reads the Host; Remote refreshes the existing shared mirror. */
  refresh(): Promise<void>
  /** Dispatches one operation batch at the user's exact revision and generation. */
  mutate(
    patch: SectionPatch<SubagentModelSelection>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
}

/** Official `agent-loop.maxParallelToolCalls`: the per-step budget of
 * concurrently executed tool calls. A volatile Host setting sampled by the
 * next Agent step; already-dispatched tool calls are never rewritten. */
export interface AgentLoopSettings {
  readonly maxParallelToolCalls: number
}

/** The official Agent-loop scheduling budget (FR5-B). Reset is the official
 * field `unset`; the next step's budget is whatever the Host then computes. */
export interface AgentLoopSettingsConfig {
  read(): SectionRead<AgentLoopSettings>
  /** Direct already reads the Host; Remote refreshes the existing shared mirror. */
  refresh(): Promise<void>
  /** Dispatches one operation batch at the user's exact revision and generation. */
  mutate(
    patch: SectionPatch<AgentLoopSettings>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
}

/** The Host-observed identity of the ACTIVE model-tool shell executor row. It
 * is never a Client-side choice: POSIX Hosts mount `bash-sandbox`, Windows
 * Hosts mount `pwsh-sandbox`, and exactly one of them is current. */
export type HostShellExecutor = 'bash' | 'pwsh'

/** The two official numeric caps of the Host-served shell executor row. The
 * executor is a Host observation for display/fencing, not an editable field. */
export interface ShellExecutionSettings {
  readonly executor: HostShellExecutor
  readonly timeoutMs: number
  readonly maxOutputBytes: number
}

/** The official model-tool shell execution caps (FR5-B). Both fields live in
 * the SAME Host-served row and are dispatched as ONE revision-checked mutation.
 * These are NOT the `!` / `!!` user-shell policy. */
export interface ShellExecutionSettingsConfig {
  read(): SectionRead<ShellExecutionSettings>
  /** Direct already reads the Host; Remote refreshes the existing shared mirror. */
  refresh(): Promise<void>
  /**
   * Dispatches one operation batch against the exact served row the caller
   * read: the adapter refuses when the Host served namespace changed since.
   */
  mutate(
    patch: SectionPatch<ShellExecutionSettings>,
    expectedRevision: number,
    generation: object,
    expectedExecutor: HostShellExecutor,
  ): Promise<SectionMutationOutcome>
}

/** Official `session-log-deepseek.enabled`: whether the official plugin
 * contributes this session's log to DeepSeek API requests. */
export interface SessionLogUpload {
  readonly enabled: boolean
}

/** The official session-log upload switch (FR5-B). `false` is a real USER
 * value; Reset is the official `unset` and may read back `true`. */
export interface SessionLogUploadConfig {
  read(): SectionRead<SessionLogUpload>
  /** Direct already reads the Host; Remote refreshes the existing shared mirror. */
  refresh(): Promise<void>
  /** Dispatches one operation batch at the user's exact revision and generation. */
  mutate(
    patch: SectionPatch<SessionLogUpload>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
}

/** Official `action-cards.enabled`: whether action-card skills are offered. */
export interface ActionCardsConfig {
  readonly enabled: boolean
}

/** The official action-cards switch. A missing Host section is unavailable,
 * never a fabricated default. */
export interface ActionCardsConfigPort {
  read(): SectionRead<ActionCardsConfig>
  setEnabled(enabled: boolean, expectedRevision: number, expectedGeneration: object): Promise<SectionMutationOutcome>
}

/** The official `agent-team.defaultEnabled` preference for new root Sessions. */
export interface AgentTeamDefault {
  readonly defaultEnabled: boolean
}

/** The official `agent-team` Host default-mode configuration sub-domain. */
export interface AgentTeamDefaultConfig {
  read(): SectionRead<AgentTeamDefault>
  setDefaultEnabled(
    enabled: boolean,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
}

/** One exact auxiliary model provider/model route. */
export interface AuxiliaryModelRoute {
  readonly provider: string
  readonly model: string
}

/** The shared auxiliary default's model choice. */
export type AuxiliaryDefaultModelChoice = 'automatic' | AuxiliaryModelRoute
/** One task override's model choice; an omitted model falls back to the task policy. */
export type AuxiliaryTaskModelChoice = 'auxiliary' | 'primary' | AuxiliaryModelRoute

/** The shared auxiliary default (`auxiliary-model`): no model = `automatic`. */
export interface AuxiliaryDefaultPreference {
  readonly model: AuxiliaryDefaultModelChoice
  readonly reasoningEffort?: string
}

/** One task override (`auxiliary-model-<taskId>`): omitted fields inherit. */
export interface AuxiliaryTaskPreferenceValue {
  readonly model?: AuxiliaryTaskModelChoice
  readonly reasoningEffort?: string
}

/** One user intent against the auxiliary model preference. */
export type AuxiliaryModelMutation<TModel> =
  | { readonly kind: 'set-model'; readonly model: TModel }
  | { readonly kind: 'set-effort'; readonly reasoningEffort: string }
  | { readonly kind: 'clear-effort' }

/** The official auxiliary-model Settings sub-domain (shared default + task overrides). */
export interface AuxiliaryModelsConfigPort {
  readDefault(): SectionRead<AuxiliaryDefaultPreference>
  readTask(settingsNs: string): SectionRead<AuxiliaryTaskPreferenceValue>
  refresh(): Promise<void>
  mutateDefault(
    mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
  mutateTask(
    settingsNs: string,
    mutation: AuxiliaryModelMutation<AuxiliaryTaskModelChoice>,
    expectedRevision: number,
    generation: object,
  ): Promise<SectionMutationOutcome>
}

/**
 * ONE current Host authority that produced the effective preset default
 * (SUX-08 §6.4). Process-local and never serialized: the opaque settings
 * authority plus the exact `agent-preset-registry` descriptor revision. A
 * guarded write may only dispatch while BOTH still describe the live
 * authority; a replaced authority or a moved revision is a definite
 * pre-dispatch refusal with zero mutation.
 */
export interface PresetDefaultDecision {
  /** Opaque Host settings authority (Direct service identity / Remote
   *  Connection generation); never serialized. */
  readonly generation: object
  /** The exact `agent-preset-registry` descriptor revision that was read. */
  readonly revision: number
  /** The effective default at that observation (saved value or roster default). */
  readonly value: string | undefined
}

/** The saved agent-preset default sub-domain (`/preset default`): the
 * persisted default (settings `agent-preset-registry.selectedDefault`),
 * falling back to the roster's own default. */
export interface PresetDefaultConfig {
  /** Whether the settings service (the persistence surface) is present. */
  available(): boolean
  /** The saved default preset id (settings), falling back to the roster
   * default when no user value is saved. */
  get(): string | undefined
  /** The agent-preset roster read failure of the last committed snapshot, if
   *  any. While set, get() keeps the last-known roster default and
   *  readDecision() offers no write authorization. */
  rosterFailure?(): string | undefined
  /** Persist the default preset for future sessions. */
  set(id: string): Promise<void>
  /**
   * SUX-08: the Computer Use-only guarded decision read. `undefined` means the
   * current authority cannot prove the settings generation, the exact
   * descriptor revision and the effective default, so a caller must not offer
   * a write. Never a fabricated default or a last-known value presented as
   * current.
   */
  readDecision?(): PresetDefaultDecision | undefined
  /**
   * SUX-08: the Computer Use-only guarded write. Dispatches ONE
   * `agent-preset-registry.selectedDefault` mutation against the EXACT captured
   * decision; a replaced settings authority or a moved revision refuses before
   * dispatch (zero mutation, no CAS rebase). The one-argument `set(id)`
   * contract and its callers are unchanged.
   */
  setGuarded?(id: string, decision: PresetDefaultDecision, stillCurrent?: () => boolean): Promise<SectionMutationOutcome>
}

/**
 * The OFFICIAL billing mode of one DeepSeek Search/Fetch API capability
 * (`web-deepseek-api.searchBilling` / `fetchBilling`, rc.2's closed enum). The
 * default `auto` follows the credential the CURRENT conversation's DeepSeek
 * route selects; `account` uses only the signed-in account and `api-key` only
 * the API-key credential reference — the three are explicit, non-fallback
 * choices.
 */
export type WebApiBilling = 'auto' | 'account' | 'api-key'

/** The SAME coherent Host observation a Web provider decision was captured
 *  under: the opaque settings-authority generation and BOTH official namespace
 *  revisions. The generation is process-local and is never serialized; the two
 *  revisions are the exact CAS tokens an original decision may dispatch with.
 *  A read that cannot prove all three is unavailable, never a write
 *  authorization. */
export interface WebProviderAuthority {
  readonly generation: object
  readonly webRevision: number
  readonly apiRevision: number
}

/**
 * The OFFICIAL web provider selection and DeepSeek Search/Fetch API options
 * (the DSH `web` / `web-deepseek-api` settings sections, S2/PR-B §3.2).
 *
 * The provider ids are the OFFICIAL registered ones: the selection never
 * accepts an arbitrary provider id, and a custom id already present in the Host
 * configuration is read and reported as-is rather than silently replaced.
 * A read is a snapshot of the Host configuration; it does NOT claim to be the
 * provider the NEXT operation will use — `ctx.web` decides that at call time,
 * which the qualification proves by executing the real tool.
 */
export interface WebProviderSettings {
  /** `web.searchProvider`: the configured id, or `undefined` when the Host has
   *  no explicit selection (the official auto-selection then applies). */
  searchProvider: string | undefined
  /** `web.fetchProvider`, with the same absent-selection semantics. */
  fetchProvider: string | undefined
  /** The SAME `web` descriptor's per-capability layering facts: the deployment
   *  `baseId`, the USER own-field presence and its raw id. These are NOT
   *  derivable from the effective ids above (`value === base` does not mean the
   *  USER layer is empty), and they are what an official reset decision and its
   *  stale guard read. */
  providerSelection: {
    readonly search: WebProviderSelectionFacts
    readonly fetch: WebProviderSelectionFacts
  }
  /** The `web-deepseek-api` API options (official defaults when unset). */
  api: {
    /** `searchBilling`: the Search API's official billing mode. */
    searchBilling: WebApiBilling
    /** `fetchBilling`: the Fetch API's official billing mode. */
    fetchBilling: WebApiBilling
    count: number
    sendOriginalQuestion: boolean
  }
  /** The rc.2 YAML-only advanced Search/Fetch endpoint fields, as DETACHED
   *  read-only facts: the client never writes them and never derives a request
   *  route from them. A non-empty `search*` field overrides the Search billing
   *  choice, a non-empty `fetch*` field the Fetch billing choice (the official
   *  Host operation still owns the real routing). Legacy single-endpoint keys
   *  (`baseURL`/`apiKeyEnv`/`apiKey`) are NOT rc.2 schema fields; when a Host
   *  descriptor happens to project them, only their PRESENCE is reported —
   *  never their values. */
  advanced: {
    searchBaseURL?: string
    searchApiKeyEnv?: string
    fetchBaseURL?: string
    fetchApiKeyEnv?: string
    legacyOverrideDetected?: boolean
  }
  /** Credential-presence facts from the official credential store (never the
   *  value): `configured` is the store's own answer, `source` its layer when
   *  it reports one. */
  credential: {
    configured: boolean
    source?: string
  }
  /** The SAME observation's authority. Required: a capture without a proven
   *  generation and both revisions is not a write authorization. */
  authority: WebProviderAuthority
}

/** The settlement of ONE Web provider write. A legal zero-write request is the
 *  distinct `no-changes` outcome (never an accepted RPC or a verified save);
 *  every actual mutation reuses the existing `SectionMutationOutcome`. */
export type WebProviderMutationOutcome =
  | { readonly kind: 'no-changes' }
  | SectionMutationOutcome

/**
 * The Web provider configuration sub-domain: the ONLY write path to the
 * official `web` / `web-deepseek-api` sections. Every write goes through the
 * official revision-checked settings mutation, and a caller must re-`read()`
 * after it to establish the committed value (a resolved write is not a
 * read-back).
 */
export interface WebProviderConfig {
  /** Whether the official Host settings section for the web providers is
   *  mounted (false = the UI presents the section as unavailable and offers no
   *  write). */
  available(): boolean
  /**
   * The current Host facts, or `undefined` when the official descriptors cannot
   * be read. `undefined` is UNAVAILABLE — never the shipped defaults presented
   * as a successful read (a caller may still show the shipped defaults
   * separately, as a documented expectation rather than a fact).
   */
  read(): Promise<WebProviderSettings | undefined>
  /**
   * ONE explicit fresh official observation. Unlike `read()` it must prove the
   * observation was started at this call's boundary (the Remote adapter uses
   * the mirror's `describeFresh`, never a ready cache); page entry, explicit
   * refresh, queue admission and post-write verification use THIS path.
   */
  readFresh(): Promise<WebProviderSettings | undefined>
  /**
   * Whether `capture` still describes the adapter's KNOWN current Web
   * authority: the same Direct service identity/coherent descriptor revisions
   * or the same current Remote mirror generation and both namespace revisions.
   * It is a synchronous fact query over already-known authority state, never a
   * Host RPC; a stale/not-ready observation is not current.
   */
  isObservationCurrent(capture: WebProviderSettings, target?: 'both' | 'web' | 'api'): boolean
  /** Pin the official search provider (`web.searchProvider`) against the
   *  caller's original capture. */
  setSearchProvider(
    id: 'deepseek-official' | 'deepseek-search-api',
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome>
  /** Pin the official fetch provider (`web.fetchProvider`) against the
   *  caller's original capture. */
  setFetchProvider(
    id: 'http' | 'deepseek-fetch-api',
    capture: WebProviderSettings,
  ): Promise<WebProviderMutationOutcome>
  /** Restore the deployment selection for Search: the ONE official `unset`
   *  path op, which lets the `base` layer apply again. It carries NO id (an
   *  automatic choice is not a provider id). A readable section with no USER
   *  own-field is a no-op; an UNREADABLE USER layer is an error, never an
   *  assumed absence. */
  restoreSearchProvider(capture: WebProviderSettings): Promise<WebProviderMutationOutcome>
  /** Restore the deployment selection for Fetch (the same official `unset`). */
  restoreFetchProvider(capture: WebProviderSettings): Promise<WebProviderMutationOutcome>
  /** `web-deepseek-api.count`: an integer from 1 through 50 (the official rule). */
  setSearchApiCount(count: number, capture: WebProviderSettings): Promise<WebProviderMutationOutcome>
  /** `web-deepseek-api.sendOriginalQuestion`: whether the next API search may
   *  send the triggering human question (the provider bounds it to 128
   *  characters). */
  setSendOriginalQuestion(enabled: boolean, capture: WebProviderSettings): Promise<WebProviderMutationOutcome>
  /** `web-deepseek-api.searchBilling`: one explicit official billing choice
   *  for the Search API (`auto` is a persisted choice, never a reset of the
   *  YAML-only overrides). */
  setSearchBilling(mode: WebApiBilling, capture: WebProviderSettings): Promise<WebProviderMutationOutcome>
  /** `web-deepseek-api.fetchBilling`: the same explicit official billing
   *  choice for the Fetch API. */
  setFetchBilling(mode: WebApiBilling, capture: WebProviderSettings): Promise<WebProviderMutationOutcome>
}

/** The effective state of the Host `pi-tui-visual-tools` row — the ONE
 *  profile-wide switch that decides whether the built-in `dsh_pi_tui_chart`,
 *  `dsh_pi_tui_svg` and `present_visual` tools are registered for every Agent
 *  of this Host. It is one switch for all three: there is no per-tool field.
 *
 *  This is a Host CONFIGURATION fact, not a TUI preference and not a Session
 *  property: the persistent authority is the `pi-tui-visual-tools` profile
 *  entry's `enabled` volatile field, and the runtime sink is the official
 *  `ToolRuntime` registry. */
export interface VisualToolsState {
  /** The effective `enabled` value the Host will apply. */
  readonly enabled: boolean
  /** The namespace revision this state was read at. A Confirm submits it back
   *  as the official `expectedRevision`, so an external write between the read
   *  and the Confirm is a conflict instead of a silent last-write-wins. */
  readonly revision: number
  /** The opaque Host settings authority this observation belongs to. It is
   *  `undefined` when the last-known value is not current; an `undefined` value
   *  is displayable but NEVER writable, and the mutation carries the captured
   *  generation through the serialized write queue to the actual adapter
   *  boundary. Same revision/value on a replacement Host is NOT the same
   *  authority. */
  readonly generation: object | undefined
  /** Whether the USER profile layer declares the value. `false` means the
   *  effective value is inherited/default — the only provenance the Host form
   *  exposes — so the UI may mark it `[default]` instead of claiming a user
   *  choice; the schema default itself is never re-derived here. */
  readonly userOverridden: boolean
  /** Whether ALL THREE tool registrations are live, as the owning Host row
   *  reports them. `undefined` when this backend cannot observe the Host
   *  registry (Remote has no such wire), in which case neither success nor
   *  failure may be claimed. */
  readonly applied: boolean | undefined
}

/**
 * The profile-wide visual-tools switch. The write is the official
 * revision-checked settings mutation of the `pi-tui-visual-tools` entry; the
 * Loader then commits `enabled` into the row's live reference and reconciles
 * the registry. A resolved write is NOT a read-back: the caller must
 * {@link VisualToolsConfig.read} again and only that read earns `Verified`.
 */
export interface VisualToolsConfig {
  /** The current Host state, or `undefined` when the profile section cannot be
   *  read at all (missing namespace/service). Never a fabricated default. */
  read(): VisualToolsState | undefined
  /** Persist `enabled` through the official settings write at the revision and
   *  Host authority the user's decision was read at. The generation travels to
   *  the actual mutation/queue boundary: a replaced Host or a superseded queued
   *  decision is a refusal, never a silent write to the new authority. A stale
   *  revision is the official conflict. */
  setEnabled(enabled: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome>
}

/** The official built-in Computer Use enabled field, not provider readiness. */
export interface ComputerUseConfig {
  readFresh(): Promise<{ readonly enabled: boolean; readonly revision: number; readonly generation: object } | undefined>
  setEnabled(enabled: boolean, decision: { readonly revision: number; readonly generation: object }, stillCurrent: () => boolean): Promise<SectionMutationOutcome>
}

/**
 * The profile-owned Web startup preference (`pi-tui-web-preferences.autoStart`):
 * whether a NEW Split Host enables the official Web frontend while it boots.
 *
 * This is a CONFIGURATION fact, never the current Web state: the live
 * `enabled/disabled/changing/unavailable` authority stays the Host's private
 * `piTuiWebAccess` service, and saving this preference must never enable or
 * disable a running Host. The preference applies to the next Host launch only.
 */
export interface WebStartupPreferenceState {
  /** The effective `autoStart` value the next Host cold boot will apply. */
  readonly autoStart: boolean
  /** The namespace revision this state was read at; a Confirm submits it back
   *  as the official `expectedRevision`, so an external write between the read
   *  and the Confirm is a conflict instead of a silent last-write-wins. */
  readonly revision: number
  /** The opaque Host settings authority this observation belongs to. It is
   *  `undefined` when the last-known value is not current; an `undefined` value
   *  is displayable but NEVER writable, and the mutation carries the captured
   *  generation through the serialized write queue to the actual adapter
   *  boundary. */
  readonly generation: object | undefined
  /** Whether the USER profile layer declares the value. Otherwise the value
   * is inherited or the schema default. */
  readonly userOverridden: boolean
  /** The next-cold-start network fields when the Host projects them; absent on
   *  older Hosts (where the existing `autoStart` controls stay usable). */
  readonly network?: RemoteNetworkPreferenceState
}

/**
 * The four next-cold-start Host network fields of `pi-tui-web-preferences`.
 * They share the namespace revision/generation fence with `autoStart`.
 */
export interface RemoteNetworkPreferenceState {
  readonly bindHost: string
  readonly port: 'auto' | number
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
  /** Which of the four fields the USER profile layer declares. */
  readonly userOverridden: {
    readonly bindHost: boolean
    readonly port: boolean
    readonly publicUrl: boolean
    readonly trustedHosts: boolean
  }
}

/** The four network field values a single revision+generation-checked write carries. */
export interface RemoteNetworkPreferenceUpdate {
  readonly bindHost: string
  readonly port: 'auto' | number
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
}

/**
 * The profile-wide Web startup preference. The write is the official
 * revision- and generation-checked settings mutation of the
 * `pi-tui-web-preferences` entry. A resolved write is NOT a read-back: the
 * caller must {@link WebStartupPreferenceConfig.read} again and only a
 * same-generation read earns `Verified`.
 */
export interface WebStartupPreferenceConfig {
  /** The current Host preference, or `undefined` when the profile section
   *  cannot be read at all. Never a fabricated default. */
  read(): WebStartupPreferenceState | undefined
  /** Persist `autoStart` through the official settings write at the revision
   *  and Host authority the user's decision was read at. The generation travels
   *  to the actual mutation/queue boundary: a replaced Host or a superseded
   *  queued decision is a refusal, never a silent write to the new authority.
   *  A stale revision is the official conflict. */
  setAutoStart(value: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome>
  /** Persist the four network fields atomically under the same revision and
   *  generation fence. Absent where the Host does not expose the network
   *  projection (older Host) or in a reduced test implementation. */
  setNetwork?(value: RemoteNetworkPreferenceUpdate, expectedRevision: number, generation: object): Promise<SectionMutationOutcome>
}

/** Stable internal error code attached when a generic TUI settings document
 *  write fails locally BEFORE dispatching the Host `settings.mutate` RPC. */
export const SETTINGS_WRITE_NOT_DISPATCHED_CODE = 'settings/write-not-dispatched'

/**
 * The profile-owned ACP startup preference (`pi-tui-acp-preferences.autoStart`):
 * whether a NEW Split Host binds the local ACP v1 listener while it
 * boots.
 *
 * This is a CONFIGURATION fact, never the current listener state: the live
 * `enabled/disabled/changing/unavailable` authority stays the Host's private
 * `piTuiAcpAccess` service, and saving this preference must never enable or
 * disable a running Host. The preference applies to the next Host launch only.
 */
export interface AcpStartupPreferenceState {
  /** The effective `autoStart` value the next Host cold boot will apply. */
  readonly autoStart: boolean
  /** The namespace revision this state was read at; a Confirm submits it back
   *  as the official `expectedRevision`, so an external write between the read
   *  and the Confirm is a conflict instead of a silent last-write-wins. */
  readonly revision: number
  /** The opaque Host settings authority this observation belongs to. It is
   *  `undefined` when the last-known value is not current; a `undefined` value
   *  is therefore displayable but NEVER writable, and the mutation carries the
   *  captured generation through the serialized write queue to the actual
   *  adapter boundary. */
  readonly generation: object | undefined
  /** Whether the USER profile layer declares the value. `false` means the
   *  effective value is the schema default, so the UI may mark it `[default]`;
   *  the default is never re-derived here. */
  readonly userOverridden: boolean
}

/**
 * The profile-wide ACP startup preference. The write is the official
 * revision-and-generation-checked settings mutation of the
 * `pi-tui-acp-preferences` entry. A resolved write is NOT a read-back: the
 * caller must {@link AcpStartupPreferenceConfig.read} again and only a
 * same-generation read earns `Verified`.
 */
export interface AcpStartupPreferenceConfig {
  /** The current Host preference, or `undefined` when the profile section
   *  cannot be read at all. Never a fabricated default. A last-known value is
   *  still returned when the backend is stale, with an undefined generation. */
  read(): AcpStartupPreferenceState | undefined
  /** Persist `autoStart` through the official settings write at the revision
   *  and Host authority the user's decision was read at. The generation travels
   *  to the actual mutation/queue boundary: a replaced Host or a superseded
   *  queued decision is a refusal, never a silent write to the new authority.
   *  A stale revision is the official conflict. */
  setAutoStart(value: boolean, expectedRevision: number, generation: object): Promise<SectionMutationOutcome>
}

/**
 * How current this backend's config reads are (M3-3B, plan §9.1).
 *
 * `ready` — the values below are authoritative for the live backend;
 * `stale` — they are the LAST KNOWN values of a backend that is reconnecting
 * or whose authority just changed; the UI must mark them non-current and
 * refuse writes until a read makes them current again;
 * `unavailable` — there is no authority to read at all (disconnected).
 *
 * This is deliberately part of the SEMANTIC contract rather than a
 * Remote-adapter detail: a consumer must be able to tell "this is the value"
 * from "this was the value", and a backend that cannot know must say so.
 */
export type ConfigReadiness = 'ready' | 'stale' | 'unavailable'

/** Identity of the requesting UI for one DeepSeek Account operation. The Host
 * derives the Platform request headers from it, so the Client samples it per
 * request (never caches an old timezone offset across a DST change). */
export interface AccountClientMetadata {
  /** The installed DSH runtime version; the official Host Account service
   * maps it to the Platform `x-client-version` header. Never the TUI bundle
   * version. */
  readonly version: string
  /** Active UI language; the Host reduces it to the Platform wire locale. */
  readonly locale: string
  /** Offset from UTC in seconds, positive east of Greenwich. */
  readonly timezoneOffsetSeconds: number
}

/** One browser sign-in attempt as the account surface sees it. The attempt id
 * is the only cancellation identity; it is passed straight back to
 * {@link AccountConfig.cancelSignIn} and never derived from a URL or label. */
export interface AccountSignInAttempt {
  readonly id: string
  readonly phase:
    | 'initializing'
    | 'waiting-browser'
    | 'exchanging'
    | 'committing'
    | 'succeeded'
    | 'cancelled'
    | 'expired'
    | 'failed'
  readonly authorizeUrl?: string
  readonly expiresAt?: number
  readonly errorCode?: 'no-response' | 'network' | 'protocol' | 'expired' | 'storage'
}

/** Stored-account presence plus the latest attempt. `credential-stored` is a
 * STORAGE fact, never a claim that the Platform validated the grant. */
export interface AccountView {
  readonly status: 'signed-out' | 'credential-stored'
  readonly links: { readonly usageUrl: string; readonly topUpUrl: string }
  readonly attempt: AccountSignInAttempt | null
}

declare const accountObservationLeaseBrand: unique symbol

/** Opaque, process-local provenance for one Account snapshot. It is never part
 *  of the generated Remote payload or persisted state. Direct validates it
 *  against the installed Host Account service identity/epoch; Remote validates
 *  it against the authenticated Connection generation/watch epoch. */
export interface AccountObservationLease {
  readonly [accountObservationLeaseBrand]: never
}

/** One detached Host AccountView plus the local authority that proves which
 *  Host observation/generation produced it. */
export interface AccountObservation {
  readonly view: AccountView
  readonly lease: AccountObservationLease
}

export type AccountWatchInvalidationReason = 'service-unavailable' | 'service-changed' | 'connection-changed' | 'watch-failed' | 'watch-ended'

/** The logical Account watch's state transitions. A terminal invalidation
 *  makes the previous snapshot last-known only; it is never a signed-out fact. */
export type AccountWatchEvent =
  | { readonly kind: 'current'; readonly observation: AccountObservation }
  | { readonly kind: 'invalidated'; readonly reason: AccountWatchInvalidationReason }

/** The Platform profile projection (contacts already masked by Platform). */
export interface AccountProfile {
  readonly id: string | null
  readonly name: string | null
  readonly contact: string | null
  readonly avatarUrl?: string | null
}

/** One recharge or bonus wallet; the decimal string is retained verbatim. */
export interface AccountWallet {
  readonly currency: string
  readonly balance: string
}

/** Profile and balance settle INDEPENDENTLY: each may be ready or failed, and
 * `null` means signed out / the grant changed under the query. */
export type AccountProfileOutcome =
  | { readonly status: 'ready'; readonly value: AccountProfile }
  | { readonly status: 'failed' }
  | null

export type AccountBalanceOutcome =
  | {
      readonly status: 'ready'
      readonly value: readonly AccountWallet[]
      readonly bonusWallets: readonly AccountWallet[]
    }
  | { readonly status: 'failed' }
  | null

/**
 * The DeepSeek Account sub-domain — the ONLY Host authority for browser
 * account sign-in, profile/balance reads, cancellation and sign-out. It never
 * exposes a token, grant payload, PKCE value, Platform session or generic
 * account service object; every DTO is detached, and the callback origin is
 * the Host webserver's own bound loopback root (never a Client-supplied URL).
 * `available()` answers only whether the Account namespace/service exists;
 * `isObservationCurrent()` validates the exact opaque local provenance carried
 * with one complete Host snapshot. A known AccountView without a current lease
 * is last-known presentation data, never authority for a mutation or risk read.
 * `getCallbackOrigin()` is the separate browser-callback capability: undefined
 * means the listener is missing or not bound.
 */
export interface AccountConfig {
  available(): boolean
  isObservationCurrent(lease: AccountObservationLease): boolean
  getState(): Promise<AccountObservation>
  getProfile(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountProfileOutcome>
  getBalance(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountBalanceOutcome>
  /** Subscribe with a complete current initial state; invalidation is distinct
   *  from signed-out and never cancels an in-flight browser attempt. */
  watch(signal: AbortSignal): AsyncIterable<AccountWatchEvent>
  getCallbackOrigin(): string | undefined
  /** Start (or join) a browser attempt against the Host's own callback origin
   *  and fixed `web` source, only for the exact current observation. */
  startSignIn(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountObservation>
  cancelSignIn(id: string, lease: AccountObservationLease): Promise<AccountObservation>
  signOut(client: AccountClientMetadata, lease: AccountObservationLease): Promise<AccountObservation>
  /** Whether a running Agent's latest bound request used the account provider
   *  for the exact Host observation (an asynchronous Host authority read). */
  hasRunningAccountTasks(lease: AccountObservationLease): Promise<boolean>
}

/**
 * The configured MCP server KEY SET as the official Host Settings expose it —
 * the ONLY evidence of which manager entries are configuration-owned.
 *
 * `ready` carries the EFFECTIVE `servers` keys of the `mcp-manager` settings
 * namespace for a current Host read (plus that namespace's revision when the
 * Host exposes one). `stale` means a last-known read is on screen but is not
 * current; `unavailable` means no authority could be read at all. A consumer
 * MUST turn both non-`ready` states into "source unknown": it may never infer
 * `plugin-owned` from a missing key set, and an empty `ready` list is a real
 * "no configured servers" fact, not an unavailable one.
 */
export type McpServerSources =
  | {
      readonly kind: 'ready'
      /** The effective configured `servers` keys (never registration names). */
      readonly configuredNames: readonly string[]
      /**
       * Opaque identity of the Host generation this key set was read from. A
       * consumer MUST compare it with the roster generation it wants to
       * classify and treat a mismatch as `Unknown`: a key set from another
       * Host authority is never combined with a roster.
       */
      readonly generation: object
      /** The namespace revision the keys were read at, when exposed. */
      readonly revision?: number
    }
  | { readonly kind: 'stale'; readonly reason: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

/**
 * The MCP configuration-source read. It answers ONLY "which manager names are
 * held by the official `mcp-manager.servers` configuration right now"; it
 * exposes no namespace, entry, transport, credential or secret. There is no
 * write path (server CRUD belongs to a later milestone).
 */
export interface McpServerSourcesConfig {
  /** The current verdict for THIS Host generation. */
  read(): McpServerSources
  /**
   * Ask the backend for a fresh authoritative read before the next
   * {@link read}. Direct is always current and resolves immediately; Remote
   * drives the existing settings `describe()` refresh so a just-opened page
   * never has to wait for an unrelated invalidation. A rejection is recorded by
   * the backend's own readiness fact (the following `read()` reports
   * `stale`/`unavailable`), never presented as a source verdict.
   */
  refresh(): Promise<void>
}

/**
 * FR4 — the complete configured-server CONFIGURATION read of the official
 * `mcp-manager` settings namespace, from ONE descriptor.
 *
 * `ready` carries the effective/base/user `servers` facts AND every entry's
 * provenance classification (`user-added` / `inherited` / `overridden`),
 * derived from the SAME descriptor read (never mixed with a manager roster or
 * another generation's key set). `stale` is a last-known read that is not
 * current; `unavailable` means no authority could be read at all. A consumer
 * must turn both non-`ready` states into "no edit permission" — never into an
 * empty configured list.
 *
 * The DTO carries NO resolved secret: sensitive values ride the official
 * descriptor's redacted shape (or the stored `${credential:REF}` reference
 * strings), and no namespace/path/loader fact crosses the port.
 */
export type McpServerConfiguration =
  | {
      readonly kind: 'ready'
      /** Opaque identity of the Host generation this descriptor was read from
       *  (the SAME identity the manager roster carries). */
      readonly generation: object
      /** The descriptor's revision — the CAS token every write must pin. */
      readonly revision: number
      /** The classified effective entries, in the descriptor's own key order. */
      readonly entries: readonly McpClassifiedServerEntry[]
    }
  | { readonly kind: 'stale'; readonly reason: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

/** Why one configuration write did not produce a saved, verified result. */
export type McpConfigWriteFailure =
  /** The official revision CAS refused the write (another editor changed the
   *  namespace); the draft is NOT lost — the caller re-reads and re-confirms. */
  | { readonly kind: 'conflict'; readonly reason: string }
  /** A PROVEN refusal before or at the Host (not mounted, validation, no
   *  permission): the write did not take effect. */
  | { readonly kind: 'rejected'; readonly reason: string }
  /** The write was DISPATCHED but its settlement can no longer be observed
   *  (transport lost after dispatch). Never retried, never reported as saved
   *  or refused. */
  | { readonly kind: 'outcome-unconfirmed'; readonly reason: string }

/** The settlement of ONE official `mcp-manager` settings mutation. */
export type McpConfigWriteOutcome =
  /** The write settled AND a fresh read-back confirmed the current authority. */
  | { readonly kind: 'saved'; readonly revision: number }
  | { readonly kind: 'failed'; readonly failure: McpConfigWriteFailure }

/**
 * FR4 — the configuration WRITE surface of the official `mcp-manager` settings
 * namespace. This is the ONLY server CRUD path: every mutation is ONE official
 * `SettingsForms.mutate('mcp-manager', ops, expectedRevision)` call carrying
 * the revision the caller's decision was read at. There is no manager
 * add/remove/update RPC, no Client-side spawn and no second persistence.
 *
 * A saved configuration is NOT a connected server: the manager's own watch
 * reconciles instances afterwards, and status facts stay with the FR3 roster
 * surface — this port reports only the config write settlement.
 */
export interface McpServerConfigurationConfig {
  /** The current complete configuration verdict for THIS Host generation. */
  read(): McpServerConfiguration
  /**
   * Ask the backend for a fresh authoritative read before the next
   * {@link read} (the same refresh contract as `McpServerSourcesConfig`).
   */
  refresh(): Promise<void>
  /**
   * Dispatch EXACTLY ONE official revision-checked mutation. The ops are the
   * domain's `SettingsPathOp[]` projection (path-scoped edits — never a
   * whole-section rewrite); `expectedRevision` MUST be the revision the
   * caller's decision was read at (a stale revision is the official
   * `conflict`, never a silent overwrite); `pinnedGeneration` fences a Host
   * replacement: a write whose captured generation is no longer current is
   * refused before dispatch.
   */
  mutate(
    ops: readonly { readonly op: 'set' | 'unset'; readonly path: readonly string[]; readonly value?: unknown }[],
    expectedRevision: number,
    pinnedGeneration: object,
  ): Promise<McpConfigWriteOutcome>
}

/** The config assembly — one narrow sub-interface per config domain.
 * Consumers depend on the sub-interface they use, never on the whole
 * assembly (no generic settings god API). */
export interface ConfigPort {
  /** Optional native Timeline settings view read from the Host-owned section. */
  readonly timeline?: TimelineSettingsConfig
  /** How current the reads below are (§9.1). Direct is always `ready`: its
   *  reads hit the in-process Host authority. A Remote backend reports its
   *  settings mirror's currentness, and a non-`ready` value means the UI
   *  must mark the values non-current and refuse writes with an explicit
   *  reason instead of presenting last-known values as authoritative. */
  configReadiness(): ConfigReadiness
  /**
   * Whether a configuration WRITE this port already accepted has not reached a
   * trustworthy terminal settlement. Each adapter registers its OWN write
   * sinks here (the Remote settings mirror and credential references); a
   * read-only command never registers, so a settings/preset refresh does not
   * block. The Client reload safety gate reads this synchronously: retiring the
   * Client while a persisted configuration write is in flight could lose the
   * write's final result.
   */
  hasUnsettledWrites(): boolean
  /** The TUI settings document (theme/footer/...). */
  readonly tuiSettings: TuiSettingsConfig | undefined
  /** The M5 footer-command trust read (USER-layer only). */
  readonly footerCommandTrust: FooterCommandTrust
  /** The PR C Custom Text definitions (USER-layer only). */
  readonly footerCustomItems: FooterCustomItemsConfig
  /** Provider profiles (the add-provider wizard + /login section reads). */
  readonly providers: ProviderProfileConfig
  /** Credentials (API keys + stored records). */
  readonly credentials: CredentialConfig
  /** Provider authorization flows. */
  readonly authorization: AuthorizationConfig
  /** DeepSeek Account (browser sign-in, profile/balance, sign-out). */
  readonly account: AccountConfig
  /** Permission presets (names/default/apply). */
  readonly permissions: PermissionConfig
  /** The saved default agent preset. */
  readonly presetDefault: PresetDefaultConfig
  /** The official volatile subagent depth/capacity settings. */
  readonly subagentLimits: SubagentLimitsConfig
  /** The official next-session subagent model-selection preference. */
  readonly subagentModelSelection: SubagentModelSelectionConfig
  /** The official Agent-loop parallel-tool-call budget. */
  readonly agentLoopSettings: AgentLoopSettingsConfig
  /** The two numeric caps of the Host-served model-tool shell executor. */
  readonly shellExecutionSettings: ShellExecutionSettingsConfig
  /** The official DeepSeek session-log upload switch. */
  readonly sessionLogUpload: SessionLogUploadConfig
  /** The official Action Cards skill/switch configuration. */
  readonly actionCards: ActionCardsConfigPort
  /** The official `agent-team.defaultEnabled` preference for new root Sessions. */
  readonly teamDefault?: AgentTeamDefaultConfig
  /** The official auxiliary-model shared default and task override sections. */
  readonly auxiliaryModels?: AuxiliaryModelsConfigPort
  /** The official Web provider selection + Search/Fetch API options. */
  readonly web: WebProviderConfig
  /** The profile-wide built-in visual tools (Chart + SVG) availability switch. */
  readonly visualTools: VisualToolsConfig
  readonly computerUse: ComputerUseConfig
  /** The profile-owned Web startup preference for the NEXT Split Host launch. */
  readonly webStartupPreference: WebStartupPreferenceConfig
  /** The profile-owned ACP startup preference for the NEXT Split Host launch. */
  readonly acpStartupPreference: AcpStartupPreferenceConfig
  /** The per-package extension configuration (R8-E PR-2). */
  readonly extensionConfigs: ExtensionConfigsConfig
  /** The READ-ONLY MCP configuration-source keys (FR3). */
  readonly mcpServerSources: McpServerSourcesConfig
  /** The MCP server configuration read/write sub-domain (FR4). */
  readonly mcpServerConfiguration: McpServerConfigurationConfig
}
