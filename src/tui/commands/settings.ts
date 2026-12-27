/**
 * Built-in command definitions for the TUI settings/display domain
 * (/settings, /footer, /display, /focus, /keybindings) plus their
 * domain-local helpers.
 *
 * Registration is explicit: the coordinator (src/commands.ts) calls each
 * registrar at its frozen position in the built-in registration sequence and
 * owns catalog/provenance/disposal state. This module owns command-definition
 * and presentation logic only — never TUI settings persistence authority:
 * every write still goes through the same runner settings/config seams.
 * @module @xmoon76/dsh-pi-tui/commands/settings
 */

import { getKeybindings } from '@xmoon76/pi-tui'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { TuiApp } from '../../tui-app.ts'
import { applyHomeEndKeyMode, homeEndKeysModeOf } from '../keybindings/home-end-mode.ts'
import { isDisplayPreset, isDisplayPresetAvailable, type DisplayPreset, type DisplayPresetApplyResult } from '../../domain/display/preset.ts'
import { parseNotificationMethod, parseNotificationMode } from '../../domain/notification/settings.ts'
import { parseTerminalProgressMode } from '../../domain/terminal-progress/settings.ts'
import { localShellSandboxPreferenceOf } from '../../app/submission/shell-context.ts'
import { SESSION_ARCHIVED_NOTICE, SESSION_ARCHIVE_UNKNOWN_NOTICE } from '../../app/session/archive-admission.ts'
import { WHEEL_SCROLL_LINE_VALUES, wheelScrollLinesOf } from '../../domain/display/wheel-scroll.ts'
import { iconStyleOf } from '../../domain/display/icons.ts'
import { parseUserKeybindings } from '../keybindings/config.ts'
import { formatKeyId } from '../keybindings/hints.ts'
import type { AppKeybindingId } from '../keybindings/types.ts'
import { KeybindingEditorController } from '../keybindings/ui/controller.ts'
import { KeybindingEditorPanel, KeybindingEditorUnavailablePanel, type KeybindingEditorFilter } from '../keybindings/ui/list.ts'
import { buildKeybindingEditorModel, type KeybindingEditorModel } from '../keybindings/ui/model.ts'
import { parseFooterLayout, isFooterLayout } from '../../domain/footer/layout.ts'
import { DEFAULT_FOOTER_LAYOUT } from '../../domain/footer/presets.ts'
import { FooterComposer } from '../footer/composer.ts'
import { FooterCustomItemCatalog } from '../footer/custom-item-catalog.ts'
import {
  parseFooterCustomItem,
  parseFooterCustomItems,
  type FooterCustomItemSettings,
} from '../../domain/footer/custom-items.ts'
import { FooterItemRegistry } from '../footer/item-registry.ts'
import { FooterConfiguratorModel, sameFooterCustomItem } from '../footer/configurator-model.ts'
import { runDetached, runOwned } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { color } from '../theme/runtime.ts'
import { themeDisplayName as themeDisplayNameOf } from '../pickers/theme-menu.ts'
import { SubagentSettingsController } from '../../app/command/subagent-settings.ts'
import { SubagentSettingsPage } from '../panels/subagent-settings-page.ts'
import { AuxiliaryModelsSettingsController } from '../../app/command/auxiliary-models-settings.ts'
import { AuxiliaryModelsSettingsPage } from '../panels/auxiliary-models-settings-page.ts'
import type { AuxiliaryDefaultPreference } from '../../runtime/config-port.ts'
import { HostNumericSettingsController, type HostNumericSettingsField, type HostNumericSettingsPort } from '../../app/command/host-numeric-settings.ts'
import { HostNumericSettingsPage } from '../panels/host-numeric-settings-page.ts'
import { formatShellSettingValue } from '../presentation/settings-values.ts'
import { resolveThemeSelection, themePickerRows } from '../../app/surface/theme-selection.ts'
import { commitPersistedSetting, readPersistedSetting, resolvePersistedSettingOwner, type PersistedSettingCommitOutcome, type PersistedSettingRecord } from '../../app/client-extensions/persisted-setting.ts'
import { normalizePersistedTheme } from '../../domain/display/theme-selection.ts'
import { SETTINGS_WRITE_NOT_DISPATCHED_CODE, serializeTuiSettingsMutation, type ActionCardsConfig, type AgentTeamDefault, type ConfigPort, type TuiSettingsDoc, type VisualToolsState, type WebProviderMutationOutcome, type WebProviderSettings, type WebStartupPreferenceState, type SectionRead, type SectionMutationOutcome, type SessionLogUpload, type AgentLoopSettings, type ShellExecutionSettings, type RemoteNetworkPreferenceUpdate } from '../../runtime/config-port.ts'
import { GATEWAY_PRE_INVOCATION_CODES } from '../../runtime/write-outcome.ts'
import { webBillingEligibilityReason, webProviderSelectRefusal } from '../../domain/web-provider-settings.ts'
import {
  WEB_FETCH_PROVIDER_CANDIDATES,
  WEB_SEARCH_PROVIDER_CANDIDATES,
  WEB_SETTINGS_PAGE_TITLE,
  WebSettingsPage,
  webAdvancedFactsText,
  webAdvancedOverrideFields,
  webBillingLabel,
  type WebCommitResult,
  type WebSettingRowId,
  type WebSettingsDecision,
  type WebSettingsFacts,
} from '../panels/web-settings-page.ts'
import { ModelsWorkspacePage, type ModelsInitialView, type ModelsWorkspaceSource } from '../panels/models-workspace-page.ts'
import { McpServersPage } from '../panels/mcp-servers-page.ts'
import { McpServersController } from '../../app/command/mcp-servers.ts'
import { ComputerUseSettingsPage, COMPUTER_USE_PAGE_TITLE } from '../panels/computer-use-settings-page.ts'
import { WebUiSettingsPage } from '../panels/web-ui-settings-page.ts'
import { AcpAccessSettingsPage } from '../panels/acp-access-settings-page.ts'
import { RemoteAccessSettingsPage } from '../panels/remote-access-settings-page.ts'
import { commitRemoteAccessNetwork } from '../panels/remote-access-network-commit.ts'
import { CompanionPaneConfiguratorPage, type CompanionPaneField } from '../panels/companion-pane-configurator.ts'
import {
  COMPANION_HOST_SETTINGS,
  COMPANION_OPEN_MODES,
  isPanelSplitEnabled,
  parseCompanionSettings,
  serializeDisabledPanels,
  type CompanionHostSetting,
} from '../../app/companion/settings.ts'
import { createCompanionPanelCatalog, type CompanionPaneSettingsPort } from '../../app/companion/panel-registry.ts'
import { CuaAccessSettingsController } from '../../app/command/cua-access-settings.ts'
import { AccountWorkspacePage, type AccountInitialView } from '../panels/account-workspace-page.ts'
import { CredentialWorkflow, type AuthDestination } from '../../app/command/credential-workflow.ts'
import { AccountWorkflow } from '../../app/command/account-workflow.ts'
import { AboutStatusController } from '../../app/command/about-status.ts'
import { bundleVersion, dshVersion } from '../../client/launcher/version.ts'
import { openExternalUrl } from '../../client/url/open.ts'
import {
  daemonSetupActionIntent,
  type DaemonSetupActionOutcome,
  type DaemonSetupCapability,
  type DaemonSetupConfirm,
  type DaemonSetupReadStatus,
  type DaemonSetupStatusOutcome,
} from '../presentation/daemon-setup.ts'
import type {
  SettingsWorkspaceCategoryId,
  SettingsWorkspaceCommitOutcome,
  SettingsWorkspaceCommitRequest,
  SettingsWorkspaceEdit,
  SettingsWorkspaceEditOption,
  SettingsWorkspaceFreshness,
  SettingsWorkspaceRow,
  SettingsWorkspaceRowId,
  SettingsWorkspaceSnapshot,
  SettingsWorkspaceWritableField,
} from '../panels/settings-workspace-panel.ts'
import { SETTINGS_SPECIALIST_ROUTE_ROW } from '../panels/settings-workspace-panel.ts'
import { displaySessionId } from './sessions.ts'
import type {
  DetachTask,
  RegisterOne,
  RegisterTuiCommand,
  TuiCommandRunner,
} from '../../commands.ts'

/** The runner operations the settings/display commands consume. */
type SettingsCommandRunner = Pick<
  TuiCommandRunner,
  | 'applyFooterSettings'
  | 'acpAccess'
  | 'backendKind'
  | 'webAccess'
  | 'remoteAccess'
  | 'captureLiveSessionScope'
  | 'captureSessionScope'
  | 'requestExit'
  | 'catalog'
  | 'clientCommands'
  | 'config'
  | 'createPluginManagerPage'
  | 'cuaAccess'
  | 'pluginManager'
  | 'policy'
  | 'sessionPolicyGeneration'
  | 'currentNotificationMethod'
  | 'currentNotificationMode'
  | 'currentPreset'
  | 'currentSessionId'
  | 'currentSessionRouting'
  | 'currentSessionStats'
  | 'diag'
  | 'displayPreset'
  | 'extensions'
  | 'mcpServers'
  | 'forceContextMeasurementResult'
  | 'isSessionScopeCurrent'
  | 'onDisplayPresetMutated'
  | 'refreshStatus'
  | 'sessionCwd'
  | 'sessionReader'
  | 'setDisplayPreset'
  | 'setNotificationMethod'
  | 'setNotificationMode'
  | 'setTerminalProgressMode'
  | 'setSessionApprovalPolicy'
  | 'signal'
  | 'subscribeSessionScopeInvalidation'
  | 'copyToClipboard'
  | 'tuiSettings'
  | 'companionPaneSettings'
  | 'profileDaemonAdmin'
>

/** The R1 candidate identities, in their FROZEN order: the raw values the
 *  document stores and the commit sends. The labels are the same lowercase
 *  identities, so a candidate never round-trips through presentation text. */
const ICON_STYLE_CANDIDATES = ['emoji', 'symbols', 'minimal'] as const
const DISCLOSURE_CANDIDATES = ['collapsed', 'expanded'] as const
const PROGRESS_UPDATES_CANDIDATES = ['off', 'milestones', 'frequent'] as const
const RESPONSE_STYLE_CANDIDATES = ['default', 'concise', 'explanatory'] as const

/** C2-R2: the eight migrated Conversation / Input & Terminal candidates, in
 *  their frozen order. Each list is the EXACT raw string the document stores,
 *  so a confirmed candidate never round-trips through presentation text. */
const BUSY_ENTER_CANDIDATES = ['queue', 'steer'] as const
const GIT_ATTRIBUTION_CANDIDATES = ['off', 'product', 'product-model'] as const
const HOME_END_CANDIDATES = ['input', 'viewport'] as const
const FULLSCREEN_CANDIDATES = ['off', 'on'] as const
const NOTIFICATION_MODE_CANDIDATES = ['unfocused', 'always', 'off'] as const
const NOTIFICATION_METHOD_CANDIDATES = ['auto', 'osc9', 'osc777', 'bell'] as const
const TERMINAL_PROGRESS_CANDIDATES = ['9;4+7501', '9;4', '7501', 'off'] as const

/** C2-R3: the Agent category's raw candidate identities. Approval and the
 *  subagent toggle are the official `ask|never` / `off|on` values; the user
 *  shell sandbox policy is the RAW TUI-document value (never the consumer's
 *  bypass fallback). The default-permission roster is NOT a constant: its
 *  candidates are the Host's own advertised preset ids, in Host order. */
const APPROVAL_CANDIDATES = ['ask', 'never'] as const
const LOCAL_SHELL_SANDBOX_CANDIDATES = ['bypass', 'sandbox'] as const

/** C2-R5: the Footer page's native-mode candidates, in their frozen order. The
 *  raw stored `command` value is a USER opt-in that this page DISPLAYS but
 *  never offers as a candidate (choosing a native mode replaces it). */
const FOOTER_MODE_CANDIDATES = ['default', 'compact', 'custom'] as const

/** Whether a confirmed value really is one of a field's frozen candidates. The
 *  parsers' default fallbacks are NOT a validation substitute: a writer must
 *  refuse an unknown identity BEFORE it mutates anything. */
function isCandidateOf<T extends string>(value: string, candidates: readonly T[]): value is T {
  return (candidates as readonly string[]).includes(value)
}

/** Render one detached JSON value for a persisted-setting fact. `undefined`
 *  is the honest "not set" (never `{}`); a scalar keeps its literal identity. */
function persistedValueText(value: unknown): string {
  if (value === undefined) return 'not set'
  if (typeof value === 'string') return value === '' ? '(empty string)' : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  try {
    return JSON.stringify(value) ?? 'not set'
  } catch {
    return 'unreadable value'
  }
}

export interface SettingsCommandDeps {
  runner: SettingsCommandRunner
  app: TuiApp
  registerOne: RegisterOne
  registerTuiCommand: RegisterTuiCommand
  detach: DetachTask
  recordExtensionError: TuiCommandRunner['recordExtensionError']
  clearExtensionError: TuiCommandRunner['clearExtensionError']
  captureExtensionHealthRef: TuiCommandRunner['captureExtensionHealthRef']
}

export interface SettingsCommandRegistrars {
  registerSettings(): void
  registerFooter(): void
  registerDisplay(): void
  registerFocus(): void
  registerKeybindings(): void
  /** The ONE `/login` / `/logout` navigation entry: resolve the semantic
   *  destination and open the Settings workspace at it. It never executes a
   *  credential operation itself. */
  openAuthWorkspace(destination: AuthDestination): CommandResult
  /**
   * `/plugins`: the canonical sessionless entry into `Settings → Plugins`.
   * It takes the SAME Settings workspace lease (no second screen, no Session
   * create/switch) and lands on the Plugin List with the keyboard on it.
   */
  openPluginsWorkspace(): CommandResult
  /**
   * PR-A `/web`: the ONE PiTui deep link into `Settings · Host · Web UI`. It
   * takes the SAME Settings workspace lease, mounts the page on its first
   * really-painted frame and resolves only after that mount settled — a
   * failure closes the lease and is the command's real error, never a silent
   * navigation to the Rows level or a second overlay.
   */
  openWebUiWorkspace(): Promise<CommandResult>
  /**
   * PR-B `/acp`: the ONE PiTui deep link into `Settings · Host · ACP access`.
   * It takes the SAME Settings workspace lease, mounts the page on its first
   * really-painted frame and resolves only after that mount settled — a
   * failure closes the lease and is the command's real error, never a silent
   * navigation to the Rows level or a second overlay. Direct and Remote both
   * land on the truthful page.
   */
  openAcpAccessWorkspace(): Promise<CommandResult>
}

/**
 * Create the settings/display registrars over the coordinator's primitives.
 * The factory only closes over its dependencies; it registers nothing until
 * one of the returned registrars is called at its frozen position.
 */
export function createSettingsCommands(deps: SettingsCommandDeps): SettingsCommandRegistrars {
  const {
    runner,
    app,
    registerOne,
    registerTuiCommand,
    detach,
    recordExtensionError,
    clearExtensionError,
    captureExtensionHealthRef,
  } = deps

  // ── Phase 3C / C2-MA: the ONE credential workflow and the two direct pages ──
  //
  // The workflow owns target resolution + provider/key/record operations over
  // the ConfigPort; the pages own view/draft state only. Both are constructed
  // ONCE per command coordinator (the ConfigPort is stable for the process
  // run) and every page instance receives the SAME semantics.
  let credentialWorkflowInstance: CredentialWorkflow | undefined
  /** Construct the workflows LAZILY: ordinary startup (and every non-Models
   *  command) must not require a ConfigPort at all. */
  const credentialWorkflowOf = (): CredentialWorkflow => {
    credentialWorkflowInstance ??= new CredentialWorkflow({
      providers: runner.config.providers,
      credentials: runner.config.credentials,
      authorization: runner.config.authorization,
      account: runner.config.account,
      catalog: runner.catalog,
      signal: runner.signal,
      diag: runner.diag,
    })
    return credentialWorkflowInstance
  }
  const copyText = (text: string): void => {
    detach('settings copy', () => runner.copyToClipboard(text), { notify: true })
  }
  let accountWorkflowInstance: AccountWorkflow | undefined
  const accountWorkflowOf = (): AccountWorkflow => {
    accountWorkflowInstance ??= new AccountWorkflow({
      account: runner.config.account,
      version: dshVersion(),
      openUrl: (url: string) => openExternalUrl(url),
      copy: copyText,
      run: (label: string, task: () => Promise<void>) => { detach(label, task, { notify: false }) },
      diag: runner.diag,
    })
    return accountWorkflowInstance
  }
  const createModelsSource = (): ModelsWorkspaceSource => {
    const workflow = credentialWorkflowOf()
    return {
    available: runner.config.credentials.available() && runner.config.providers.available(),
    // The ONE catalog read: every provider row comes from ONE provider
    // snapshot, so a refresh never repeats the directory enumeration or the
    // settings read per route.
    readCatalog: async () => {
      // Re-read the Host authorization roster ONCE for this page snapshot: a
      // Remote page must never paint "no provider flow" from a roster that was
      // not loaded for the CURRENT Connection generation. A failure leaves the
      // catalog stale instead of failing the provider list.
      try {
        await workflow.refreshAuthorizationTargets()
      } catch {
        // `targetsState()` reports `stale`; the catalog below carries it.
      }
      const catalog = workflow.readCatalog()
      if (catalog.failure !== undefined) return { kind: 'failed' as const, reason: catalog.failure }
      const profileOf = (route: string) => catalog.profiles.get(route) ?? { route, configured: false, models: [] }
      const optionOf = (route: string) => catalog.options.find(option => option.route === route)
      const rows = catalog.targets.map(target => target.kind === 'reference'
        ? {
            kind: 'reference' as const,
            identity: `route:${target.route}`,
            route: target.route,
            label: target.label,
            ref: target.ref,
            configured: target.configured,
            declared: target.declared,
            namesCredential: target.namesCredential,
            canProvisionProfile: optionOf(target.route)?.canProvisionProfile === true,
            ...(optionOf(target.route)?.group === undefined ? {} : { group: optionOf(target.route)!.group }),
            methods: [],
            inFlight: false,
            profile: profileOf(target.route),
          }
        : {
            kind: 'authorization' as const,
            identity: `auth:${target.key}`,
            route: target.route ?? '',
            label: target.label,
            key: target.key,
            configured: false,
            declared: false,
            namesCredential: false,
            canProvisionProfile: false,
            // A flow that no provider option addresses (a foreign scope) has
            // no group: it is an "Other sign-in", not a provider row.
            ...(optionOf(target.route ?? '')?.group === undefined ? {} : { group: optionOf(target.route!)!.group }),
            methods: target.methods.map(method => ({ ...method })),
            inFlight: target.inFlight,
            profile: target.route === undefined
              ? { route: '', configured: false, models: [] }
              : profileOf(target.route),
          })
      const authorizationNotice = catalog.authorizationUnavailable
      // A stale mirror: the LAST KNOWN rows, explicitly not current.
      if (catalog.stale === true) {
        return { kind: 'stale' as const, rows, ...(authorizationNotice === undefined ? {} : { authorizationNotice }) }
      }
      return { kind: 'ready' as const, rows, ...(authorizationNotice === undefined ? {} : { authorizationNotice }) }
    },
    accountSummary: () => workflow.accountSummary(),
    credentialState: async (ref: string) => {
      const info = await workflow.describeReference(ref)
      return {
        kind: 'known' as const,
        configured: info.configured,
        ...(info.source === undefined ? {} : { source: info.source }),
      }
    },
    recordPresence: () => workflow.recordPresence(),
    storedCredentials: () => workflow.storedCredentials(),
    describeReference: (ref: string) => workflow.describeReference(ref),
    setReference: (ref: string, secret: string) => workflow.setReference(ref, secret),
    clearReference: (ref: string) => workflow.clearReference(ref),
    deleteRecord: (key: string) => workflow.deleteRecord(key),
    beginAuthorization: (key: string, method: string | undefined, signal: AbortSignal) =>
      workflow.beginAuthorization(key, method, signal),
    authorizationEvents: listener => workflow.authorizationEvents(listener),
    respondAuthorization: (attemptId: string, promptId: string, answer: string | null) =>
      workflow.respondAuthorization(attemptId, promptId, answer),
    cancelAuthorization: (attemptId: string) => workflow.cancelAuthorization(attemptId),
    provisionKeylessProfile: (route: string | undefined) => workflow.provisionKeylessProfile(route),
    discoverModels: request => workflow.discoverModels(request),
    createProvider: draft => workflow.createProvider(draft),
    configGuide: () => workflow.configGuide(),
    openUrl: (url: string) => openExternalUrl(url),
    copy: copyText,
    run: (label: string, task: () => Promise<void>) => { detach(label, task, { notify: false }) },
    }
  }
  const createModelsPage = (initial: ModelsInitialView, openAccount: () => void) =>
    new ModelsWorkspacePage(createModelsSource(), () => app.requestRender(), initial, openAccount)
  const createAccountPage = (initial: AccountInitialView) =>
    new AccountWorkspacePage(accountWorkflowOf(), () => app.requestRender(), initial)

  // ── S2/PR-B §3.3 / §B3.4: the Web Search / Fetch settings section ──────
  //
  // The Host owns the values (the `web` / `web-deepseek-api` settings sections
  // and the `ctx.web` selection at CALL time); this command owns only the
  // presentation and the ONE serialized write entry. State vocabulary is the
  // frozen design language §4A.2: `Loading…` / `Saving…` are textDim words,
  // `Verified` is success, `Not saved` is error, `Outcome unknown` is warning,
  // and `Unavailable` states a fact with its reason. `[current]` and
  // `[default]` are INDEPENDENT state chips (§4.5): `[current]` only moves
  // after a mutation AND its authoritative read-back agree.

  /** The `Tools`-category Web page row id (a NAVIGATION row: it never becomes a
   *  Workspace editable field, so the editable-row count is unchanged). */
  const WEB_LAUNCHER_ROW_ID = 'web-settings'
  /** FR3: the Tools navigation row that opens the embedded MCP servers page. */
  const MCP_SERVERS_ROW_LABEL = 'MCP servers'
  const COMPUTER_USE_ROW_SUMMARY = 'Permissions · applications · PTC'
  const MCP_SERVERS_ROW_SUMMARY = 'Inspect · probe · restart'
  /** The SAME official candidate identities the Web page renders and the ONE
   *  commit entry accepts (one source, so the page and the writer can never
   *  disagree). */
  const WEB_SEARCH_PROVIDER_VALUES = WEB_SEARCH_PROVIDER_CANDIDATES
  const WEB_FETCH_PROVIDER_VALUES = WEB_FETCH_PROVIDER_CANDIDATES

  /** The last AUTHORITATIVE Web provider read. Never a defaulted value: while
   *  it is undefined the section shows Loading…/Unavailable, never a shipped
   *  default presented as the Host's answer. */
  let webSettings: WebProviderSettings | undefined
  let webReadFailure: string | undefined
  /** The LATEST read: its serial decides which settlement may commit facts (a
   *  read that STARTED earlier must never overwrite a newer observation). */
  let webReadInFlight: { readonly serial: number; readonly promise: Promise<WebProviderSettings | undefined> } | undefined
  let webReadSerial = 0
  /** Whether at least one read COMPLETED (a resolved `undefined` is
   *  Unavailable, never an eternal `Loading…`). */
  let webReadSettled = false

  /**
   * ONE Host read per call: the LATEST settlement owns the facts. A read that
   * started earlier but settles later cannot commit (another read may already
   * have observed the Host AFTER a write), and every commit repaints the panel
   * generation that currently owns the surface — so a Workspace reopened
   * mid-write can never leave the surface permanently on a pre-write snapshot.
   */
  const readWebSettings = async (): Promise<{ settings: WebProviderSettings | undefined; fresh: boolean }> => {
    const serial = ++webReadSerial
    const promise = (async (): Promise<WebProviderSettings | undefined> => await runner.config.web.readFresh())()
    webReadInFlight = { serial, promise }
    let settings: WebProviderSettings | undefined
    let failure: string | undefined
    try {
      settings = await promise
    } catch (error) {
      failure = safeErrorMessage(error)
    }
    const fresh = serial === webReadSerial
    if (fresh) {
      // A resolved read (including `undefined` = no readable authority)
      // REPLACES the previous value; a failure is UNKNOWN and drops it.
      webSettings = failure === undefined ? settings : undefined
      webReadFailure = failure
      webReadSettled = true
      // The committed facts repaint whichever generation owns the surface: a
      // write's verification read must converge a Workspace reopened mid-write.
      // Only the Web launcher ROW changes here — never a second document read.
      activeSettingsWorkspace?.refreshWebRow()
    }
    if (webReadInFlight?.serial === serial) webReadInFlight = undefined
    return { settings: failure === undefined ? settings : undefined, fresh }
  }

  /** Wait until the NEWEST read has SETTLED (its facts are committed): a write
   *  verdict is then decided by the newest authority facts, never by a snapshot
   *  a later read superseded. A read STARTED during the wait is the newer
   *  authority and must settle first too, so the loop re-checks the in-flight
   *  serial after every await. Every iteration awaits a read the Host already
   *  accepted, so the loop can only continue while reads keep being started — it
   *  never spins without an await, and judging from a still-pending snapshot
   *  would be exactly the bug this wait exists to prevent. */
  const awaitWebSettled = async (): Promise<void> => {
    for (;;) {
      const inFlight = webReadInFlight
      if (inFlight === undefined) return
      try {
        await inFlight.promise
      } catch {
        // The failure is recorded by `readWebSettings`; the caller decides from
        // the committed facts (an unreadable authority is never a verdict).
      }
    }
  }

  /** A read issued AFTER a write. It starts from the pending state and reports
   *  whether its settlement was still the LATEST one: a newer read may have
   *  observed the Host after this one was issued, and then THIS snapshot must
   *  not decide a verdict. */
  const rereadWebSettings = async (): Promise<{ settings: WebProviderSettings | undefined; fresh: boolean }> => {
    beginWebSettingsRead()
    return await readWebSettings()
  }

  const acpAutostartValueOf = (value: string): boolean | undefined =>
    value === 'On' ? true : value === 'Off' ? false : undefined

  /** A known-accepted write earns Verified ONLY from a CURRENT readback that
   *  still belongs to the SAME Host generation the decision was made under.
   *  Accepted-but-unreadable, a different generation or a disagreeing value is
   *  Unverified: the mutation may have committed, so it is neither a refusal
   *  nor a verification claim. */
  const verifyCommittedAcpAutostart = (
    expected: boolean,
    generation: object,
  ): SettingsWorkspaceCommitOutcome => {
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'unverified', reason: `The configuration is ${readiness}; the save could not be checked.` }
    }
    const state = runner.config.acpStartupPreference.read()
    if (state === undefined || state.generation === undefined || !Object.is(state.generation, generation)) {
      return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
    }
    if (state.autoStart !== expected) {
      return {
        outcome: 'unverified',
        reason: `The Host now reads ${state.autoStart ? 'On' : 'Off'}.`,
      }
    }
    return { outcome: 'verified' }
  }

  /** Commit the next-launch preference through the official revision-checked
   *  settings write. It never touches the current Host's ACP listener. */
  const commitAcpAutostart = async (
    value: string,
    revision: number | undefined,
    generation: object | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const autoStart = acpAutostartValueOf(value)
    if (autoStart === undefined) {
      return { outcome: 'not-saved', reason: `"${value}" is not an ACP startup preference candidate` }
    }
    if (revision === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
    }
    if (generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no current authority generation this choice could be based on' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; the ACP startup preference was not changed` }
    }
    const base = runner.config.acpStartupPreference.read()
    if (base === undefined) {
      return { outcome: 'not-saved', reason: 'the Host ACP startup preference is unavailable; nothing was changed' }
    }
    // The decision fences are proved AGAIN against the live observation before
    // the port is entered; the port then carries the captured generation through
    // its own serialized queue to the dispatch boundary.
    if (!Object.is(base.generation, generation) || base.revision !== revision) {
      return { outcome: 'not-saved', reason: 'the Host settings authority changed since this choice was read; nothing was changed' }
    }
    let outcome: SectionMutationOutcome
    try {
      outcome = await runner.config.acpStartupPreference.setAutoStart(autoStart, revision, generation)
    } catch (error) {
      // The adapter contract returns a typed settlement; an unexpected throw is
      // an unattributable outcome, never a refusal derived from a later value.
      return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
    }
    switch (outcome.kind) {
      case 'accepted': return verifyCommittedAcpAutostart(autoStart, generation)
      case 'rejected': return { outcome: 'not-saved', reason: outcome.reason }
      case 'conflict': return { outcome: 'not-saved', reason: outcome.reason }
      case 'outcome-unconfirmed': return { outcome: 'indeterminate', reason: outcome.reason }
    }
  }

  const webSettingsAvailable = (): boolean => runner.config.web.available()

  /** Why the Web page may not commit right now. The page keeps painting the
   *  LAST read facts (they are readable), but it offers no confirmable
   *  candidate and no credential action while the backend is not current — the
   *  commit entry would refuse every one of them at its turn, so offering them
   *  would be a false affordance. */
  /** Which of the TWO namespace observations a write actually depends on. */
  type WebWriteTarget = 'both' | 'web' | 'api'
  const webDecisionTarget = (request: WebSettingsDecision): WebWriteTarget =>
    request.kind === 'provider-select' || request.kind === 'provider-restore'
      ? 'web'
      : request.kind === 'set-search-billing' || request.kind === 'set-fetch-billing'
        ? 'both'
        : 'api'
  const webRowTarget = (rowId: WebSettingRowId): WebWriteTarget =>
    rowId === 'web-search-provider' || rowId === 'web-fetch-provider'
      ? 'web'
      : rowId === 'web-search-billing' || rowId === 'web-fetch-billing'
        ? 'both'
        : rowId === 'web-search-count' || rowId === 'web-send-original-question'
          ? 'api'
          : 'both'

  const webWritableRefusal = (rowId?: WebSettingRowId): string | undefined => {
    if (!webSettingsAvailable()) return 'the Host Web provider settings are not available on this backend'
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return readiness === 'stale'
        ? 'the configuration is not current (reconnecting): Web settings are read-only until it reconnects'
        : 'the configuration backend is unavailable: Web settings are read-only'
    }
    const target = rowId === undefined ? 'both' : webRowTarget(rowId)
    if (webSettings !== undefined && !runner.config.web.isObservationCurrent(webSettings, target)) {
      return target === 'web'
        ? 'the Host Web provider settings changed since they were read; refresh before saving'
        : target === 'api'
          ? 'the Host DeepSeek API settings changed since they were read; refresh before saving'
          : 'the Host Web settings changed since they were read; refresh before saving'
    }
    return undefined
  }

  /** The LATEST authority facts the Web page renders. A pending read is
   *  `pending` (never a last-known value presented as current); an unavailable
   *  backend, a failed read and a resolved-but-unreadable read each state their
   *  OWN reason. */
  const webSettingsFacts = (): WebSettingsFacts => {
    if (!webSettingsAvailable()) {
      return { kind: 'unavailable', reason: 'the Host Web provider settings are not available on this backend' }
    }
    if (!webReadSettled) return { kind: 'pending' }
    if (webReadFailure !== undefined) return { kind: 'unavailable', reason: webReadFailure }
    if (webSettings === undefined) return { kind: 'unavailable', reason: 'the Host Web settings could not be read' }
    return { kind: 'ready', settings: webSettings }
  }

  /** A provider's official display name, or the configured custom id verbatim
   *  (a custom route is reported as-is and never silently replaced). */
  const providerLabel = (
    values: readonly { readonly id: string; readonly label: string }[],
    id: string | undefined,
  ): string | undefined => id === undefined ? undefined : (values.find(entry => entry.id === id)?.label ?? id)

  /** The launcher row's facts. The Settings workspace snapshot is SYNCHRONOUS
   *  and the command reads the Host BEFORE the workspace leases the screen, so
   *  the first frame already carries authoritative values; a missing or failed
   *  read is stated, never defaulted. */
  const webWorkspaceRowFacts = (): { summary: string; freshness: SettingsWorkspaceFreshness; description: string } => {
    const description = 'Host Web settings for the base profile, not an Optional Bundle. Search: with no explicit provider the Host routes AUTOMATICALLY (DSH rc.5; older Host versions may decide differently) — DeepSeek model routes prefer DeepSeek server-side search (no per-search charge), while other models and requests outside a model route prefer the DeepSeek Search API (billed separately per call; a Messages plan does not guarantee coverage), an explicit provider always overrides the automatic routing, and the Host may pick another single usable provider or fail when no preferred provider is usable. Fetch: the official Host base configures HTTP (no billed API); DeepSeek Fetch API is the opt-in, separately billed alternative; other bundles never change these settings. Share Original Question is on by default: it sends up to 128 characters of the human question as ori_question (never the full history or system prompt). Each Search/Fetch API billing mode (Automatic/Account/API key) is one explicit choice; the YAML-only Search/Fetch endpoint overrides are read-only facts here and, when set, own their capability over the billing choice. Old baseURL/apiKeyEnv/apiKey keys no longer control Search/Fetch. The key stays in the official credential reference and is never shown. Enter opens the Web Search / Fetch page in this same workspace: each value is written only by its own explicit Confirm and reads Saved only after the Host write and authoritative read-back agree.'
    if (!webSettingsAvailable()) {
      return { summary: 'Unavailable', freshness: 'unavailable', description: `${description} Not supported on this backend.` }
    }
    if (webReadFailure !== undefined) {
      return { summary: 'Unavailable', freshness: 'read-error', description: `${description} Read error: ${webReadFailure}` }
    }
    if (webSettings === undefined) {
      return webReadSettled
        ? { summary: 'Unavailable', freshness: 'unavailable', description }
        : { summary: 'Loading…', freshness: 'runtime', description }
    }
    const current = runner.config.web.isObservationCurrent(webSettings, 'both')
    return {
      summary: `Search: ${providerLabel(WEB_SEARCH_PROVIDER_VALUES, webSettings.searchProvider) ?? 'Automatic'} · Fetch: ${providerLabel(WEB_FETCH_PROVIDER_VALUES, webSettings.fetchProvider) ?? 'Automatic'}`,
      freshness: current ? 'ready' : 'last-known',
      description: current
        ? description
        : `${description} The Host Web settings changed since this read; refresh to review.`,
    }
  }

  /** The ONE Web write chain of this command owner. Every Web mutation (every
   *  writable page row) joins THIS chain: a slow earlier mutation can never
   *  land after a newer one. */
  let webWriteChain: Promise<void> = Promise.resolve()

  /** Queue one Web-section operation on the ONE owner FIFO. */
  const queueWebOperation = <T>(task: () => Promise<T>): Promise<T> => {
    const run = webWriteChain.then(task)
    webWriteChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** A read issued AFTER a dispatched write, judged by the NEWEST settlement:
   *  a superseded snapshot never decides the verdict. */
  const settleWebReadAfterWrite = async (): Promise<void> => {
    const verified = await rereadWebSettings()
    if (!verified.fresh) {
      // A newer read owns the facts: WAIT for its settlement and judge by what
      // it committed, never by the superseded snapshot.
      await awaitWebSettled()
    }
  }

  /** One provider's display identity (the raw Automatic state is a fact, not a
   *  missing read). */
  const webProviderDisplay = (capability: 'search' | 'fetch', id: string | undefined): string => {
    if (id === undefined) return 'Automatic'
    return providerLabel(capability === 'search' ? WEB_SEARCH_PROVIDER_VALUES : WEB_FETCH_PROVIDER_VALUES, id) ?? id
  }

  /** The raw committed identity one decision's verification compares against. */
  const webDecisionActual = (settings: WebProviderSettings, request: WebSettingsDecision): string => {
    switch (request.rowId) {
      case 'web-search-provider': return webProviderDisplay('search', settings.searchProvider)
      case 'web-fetch-provider': return webProviderDisplay('fetch', settings.fetchProvider)
      case 'web-search-count': return String(settings.api.count)
      case 'web-send-original-question': return settings.api.sendOriginalQuestion ? 'on' : 'off'
      case 'web-search-billing': return settings.api.searchBilling
      case 'web-fetch-billing': return settings.api.fetchBilling
    }
  }

  /** The FIFO admission re-proof. It NEVER takes the newest revision as a new
   *  authorization: the capture's generation, target revision and semantic
   *  facts must still hold, otherwise the decision is refused with zero
   *  writes. */
  const webAdmissionFailure = (request: WebSettingsDecision, base: WebProviderSettings): string | undefined => {
    if (!Object.is(base.authority.generation, request.capture.authority.generation)) {
      return 'the Host authority changed since the page read it; nothing was written'
    }
    switch (request.kind) {
      case 'provider-select':
      case 'provider-restore': {
        if (base.authority.webRevision !== request.capture.authority.webRevision) {
          return 'the Host Web settings section changed since the page read it; nothing was written'
        }
        const capability = request.rowId === 'web-search-provider' ? 'search' : 'fetch'
        const current = base.providerSelection[capability]
        const captured = request.capture.providerSelection[capability]
        const currentEffective = capability === 'search' ? base.searchProvider : base.fetchProvider
        const capturedEffective = capability === 'search' ? request.capture.searchProvider : request.capture.fetchProvider
        if (current.baseId !== captured.baseId || current.userSet !== captured.userSet
          || current.userId !== captured.userId || currentEffective !== capturedEffective) {
          return 'the Host Web selection changed since the page read it; nothing was written'
        }
        if (request.kind === 'provider-select') {
          const refusal = webProviderSelectRefusal(capability, currentEffective)
          if (refusal !== undefined) return refusal
        }
        return undefined
      }
      case 'set-count':
      case 'set-original-question':
        return base.authority.apiRevision === request.capture.authority.apiRevision
          ? undefined
          : 'the Host Web API settings section changed since the page read it; nothing was written'
      case 'set-search-billing':
      case 'set-fetch-billing': {
        if (base.authority.apiRevision !== request.capture.authority.apiRevision
          || base.authority.webRevision !== request.capture.authority.webRevision) {
          return 'the Host Web settings section changed since the page read it; nothing was written'
        }
        const capability = request.kind === 'set-search-billing' ? 'search' : 'fetch'
        return webBillingEligibilityReason(
          capability,
          capability === 'search' ? base.searchProvider : base.fetchProvider,
          webAdvancedOverrideFields(base.advanced, capability).map(entry => entry.field),
        )
      }
    }
  }

  /** ONE typed decision → the existing ConfigPort operation. The original
   *  capture travels with every call; the adapter re-proves it at its actual
   *  dispatch boundary. */
  const dispatchWebDecision = async (
    request: WebSettingsDecision,
  ): Promise<WebProviderMutationOutcome> => {
    const capture = request.capture
    switch (request.kind) {
      case 'provider-select':
        return request.rowId === 'web-search-provider'
          ? await runner.config.web.setSearchProvider(request.id as 'deepseek-official' | 'deepseek-search-api', capture)
          : await runner.config.web.setFetchProvider(request.id as 'http' | 'deepseek-fetch-api', capture)
      case 'provider-restore':
        return request.rowId === 'web-search-provider'
          ? await runner.config.web.restoreSearchProvider(capture)
          : await runner.config.web.restoreFetchProvider(capture)
      case 'set-count':
        return await runner.config.web.setSearchApiCount(request.count, capture)
      case 'set-original-question':
        return await runner.config.web.setSendOriginalQuestion(request.enabled, capture)
      case 'set-search-billing':
        return await runner.config.web.setSearchBilling(request.mode, capture)
      case 'set-fetch-billing':
        return await runner.config.web.setFetchBilling(request.mode, capture)
    }
  }

  /** The accepted-write verification: ONLY a trusted fresh read STARTED after
   *  the terminal receipt may earn `Saved`, and only when it still belongs to
   *  the captured generation and proves the requested raw value/action. An
   *  accepted write whose readback is unavailable, different or superseded is
   *  `unverified` — never `not-saved`. */
  const verifyWebDecision = (
    request: WebSettingsDecision,
    capture: WebProviderSettings,
    after: WebProviderSettings,
  ): WebCommitResult => {
    if (!Object.is(after.authority.generation, capture.authority.generation)) {
      return {
        kind: 'unverified',
        reason: 'the Host authority changed after the write; the saved value could not be checked',
        authority: after.authority,
      }
    }
    switch (request.kind) {
      case 'provider-select': {
        const capability = request.rowId === 'web-search-provider' ? 'search' : 'fetch'
        const selection = after.providerSelection[capability]
        const effective = capability === 'search' ? after.searchProvider : after.fetchProvider
        return effective === request.id && selection.userSet && selection.userId === request.id
          ? { kind: 'verified', actual: webDecisionActual(after, request), authority: after.authority }
          : {
              kind: 'unverified',
              reason: `the Host readback does not confirm the requested ${capability} USER selection`,
              authority: after.authority,
            }
      }
      case 'provider-restore': {
        const capability = request.rowId === 'web-search-provider' ? 'search' : 'fetch'
        const selection = after.providerSelection[capability]
        const effective = capability === 'search' ? after.searchProvider : after.fetchProvider
        return effective === selection.baseId
          ? { kind: 'verified', actual: webDecisionActual(after, request), authority: after.authority }
          : {
              kind: 'unverified',
              reason: `the Host readback keeps "${webProviderDisplay(capability, effective)}" instead of the deployment default`,
              authority: after.authority,
            }
      }
      case 'set-count':
        return after.api.count === request.count
          ? { kind: 'verified', actual: String(after.api.count), authority: after.authority }
          : { kind: 'unverified', reason: `the Host readback keeps "${String(after.api.count)}"`, authority: after.authority }
      case 'set-original-question':
        return after.api.sendOriginalQuestion === request.enabled
          ? { kind: 'verified', actual: after.api.sendOriginalQuestion ? 'on' : 'off', authority: after.authority }
          : { kind: 'unverified', reason: `the Host readback keeps "${after.api.sendOriginalQuestion ? 'on' : 'off'}"`, authority: after.authority }
      case 'set-search-billing':
        return after.api.searchBilling === request.mode
          ? { kind: 'verified', actual: after.api.searchBilling, authority: after.authority }
          : { kind: 'unverified', reason: `the Host readback keeps "${after.api.searchBilling}"`, authority: after.authority }
      case 'set-fetch-billing':
        return after.api.fetchBilling === request.mode
          ? { kind: 'verified', actual: after.api.fetchBilling, authority: after.authority }
          : { kind: 'unverified', reason: `the Host readback keeps "${after.api.fetchBilling}"`, authority: after.authority }
    }
  }

  const commitWebIntent = async (request: WebSettingsDecision): Promise<WebCommitResult> =>
    queueWebOperation(async (): Promise<WebCommitResult> => {
      if (!webSettingsAvailable()) {
        return { kind: 'not-saved', reason: 'the Host Web provider settings are unavailable on this backend' }
      }
      const readiness = runner.config.configReadiness()
      if (readiness !== 'ready') {
        return { kind: 'not-saved', reason: `the configuration is ${readiness}; the Web setting was not changed` }
      }
      await awaitWebSettled()
      // The queue head takes a FRESH official snapshot; the capture is then
      // re-proven against it. A newer revision is NEVER adopted as a new
      // authorization.
      await settleWebReadAfterWrite()
      const base = webSettings
      if (base === undefined) {
        return { kind: 'not-saved', reason: 'the current Web settings could not be read' }
      }
      if (!runner.config.web.isObservationCurrent(base, webDecisionTarget(request))) {
        return {
          kind: 'not-saved',
          reason: 'the Host Web settings changed since they were read; refresh before saving',
          actual: webDecisionActual(base, request),
        }
      }
      const admission = webAdmissionFailure(request, base)
      if (admission !== undefined) {
        return { kind: 'not-saved', reason: admission, actual: webDecisionActual(base, request) }
      }
      let outcome: WebProviderMutationOutcome
      try {
        outcome = await dispatchWebDecision(request)
      } catch (error) {
        // The adapter contract returns typed settlements; an unexpected throw
        // is an unattributable outcome, never a refusal derived from a value.
        outcome = { kind: 'outcome-unconfirmed', reason: safeErrorMessage(error) }
      }
      // After ANY actual adapter settlement (including no-changes, conflict,
      // rejection, unknown and throw) the command owner takes ONE fresh
      // postterminal observation with the existing serial read owner. The
      // classification stays independent of that fact; the fresh facts only
      // update what the surface can truthfully show and diagnose.
      await settleWebReadAfterWrite()
      const after = webSettings
      const actual = after !== undefined ? webDecisionActual(after, request) : undefined
      let result: WebCommitResult
      switch (outcome.kind) {
        case 'no-changes':
          // A validated no-op is not a save. Its actual is the fresh
          // observation when available (else the admission fact), while its
          // RECEIPT is bound to the admission observation so a replacement
          // after the no-op retires it.
          result = {
            kind: 'no-changes',
            actual: after !== undefined ? webDecisionActual(after, request) : webDecisionActual(base, request),
            authority: base.authority,
          }
          break
        case 'rejected':
        case 'conflict':
          result = { kind: 'not-saved', reason: outcome.reason, ...actual === undefined ? {} : { actual } }
          break
        case 'outcome-unconfirmed':
          result = { kind: 'outcome-unconfirmed', reason: outcome.reason }
          break
        case 'accepted':
          result = after === undefined
            ? { kind: 'unverified', reason: 'the Host readback after the write was unavailable' }
            : !runner.config.web.isObservationCurrent(after, webDecisionTarget(request))
              ? {
                  kind: 'unverified',
                  reason: 'the Host Web observation changed after the write; the saved value could not be attributed',
                  authority: after.authority,
                }
              : verifyWebDecision(request, request.capture, after)
          break
      }
      // The write OWNER records the safe field/outcome/reason even if the page
      // was disposed by the time the terminal settlement arrived. This is the
      // diagnostic, never a second user-facing error; no authority object,
      // credential, token or secret enters it.
      const reason = 'reason' in result ? result.reason : undefined
      const diagnostic = {
        row: request.rowId,
        field: request.kind,
        outcome: result.kind,
        ...reason === undefined ? {} : { reason },
      }
      if (result.kind === 'verified' || result.kind === 'no-changes') {
        runner.diag.debug('settings web write', diagnostic)
      } else {
        runner.diag.warn('settings web write', diagnostic)
      }
      return result
    })

  /** The ONE Settings workspace open path: the lease is taken SYNCHRONOUSLY
   *  (the first frame is immediate), then the Host Web facts are read for THIS
   *  panel generation and the SAME generation repaints its OWN row when the read
   *  settles. A newer/closed generation never receives the result. The repaint is
   *  ROW-scoped: the Web authority changed, so the TUI settings document is never
   *  read a second time (one guarded document read per surface). */
  let activeSettingsWorkspace: { readonly token: object; readonly refreshWebRow: () => void } | undefined
  /** FR4: the ONE open MCP page's controller (a Settings refresh re-reads it). */
  let activeMcpController: McpServersController | undefined

  const daemonAdmin = runner.profileDaemonAdmin
  const daemonSetup: DaemonSetupCapability = (() => {
    if (daemonAdmin === undefined) return { reason: 'Local Profile administration is unavailable.' }
    const platform = daemonAdmin.platform
    if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
      return { reason: 'Daemon setup is not supported on this platform.', profile: daemonAdmin.profile }
    }
    return { profile: daemonAdmin.profile, platform }
  })()

  const readTuiSettingsDocSafely = (): TuiSettingsDoc | undefined => {
    const settings = runner.tuiSettings
    if (settings === undefined) return undefined
    try {
      return settings.get()
    } catch {
      return undefined
    }
  }
  const createUnavailableCompanionPaneSettingsPort = (): CompanionPaneSettingsPort => {
    const catalog = createCompanionPanelCatalog()
    return {
      catalog,
      isAvailable: () => false,
      probeStatus: () => ({ hostSetting: parseCompanionSettings(readTuiSettingsDocSafely()).host, state: 'unavailable' }),
      warmProbe: async () => undefined,
      subscribeProbeChange: () => () => {},
    }
  }
  const injectedCompanionPort = runner.companionPaneSettings
  const companionPort: CompanionPaneSettingsPort = injectedCompanionPort !== undefined
    && typeof injectedCompanionPort.isAvailable === 'function'
    ? injectedCompanionPort
    : createUnavailableCompanionPaneSettingsPort()

  const readDaemonSetupStatus: DaemonSetupReadStatus | undefined = daemonAdmin === undefined || 'reason' in daemonSetup
    ? undefined
    : settle => {
      runOwned('settings daemon status', async (): Promise<DaemonSetupStatusOutcome> => {
        if (runner.signal.aborted) return { kind: 'not-attempted', reason: 'Client is closing.' }
        return { kind: 'reported', result: await daemonAdmin.run({ verb: 'status' }) }
      }, {
        diag: runner.diag,
        sessionId: () => runner.currentSessionId,
        onResult: settle,
        onError: () => settle({ kind: 'unknown' }),
        onCancel: () => settle({ kind: 'unknown' }),
      })
    }

  const runDaemonSetup: DaemonSetupConfirm | undefined = daemonAdmin === undefined || 'reason' in daemonSetup
    ? undefined
    : (action, settle) => {
      runOwned('settings daemon setup', async (): Promise<DaemonSetupActionOutcome> => {
        if (runner.signal.aborted) return { kind: 'not-attempted', action, reason: 'Client is closing.' }
        return { kind: 'reported', action, result: await daemonAdmin.run(daemonSetupActionIntent(action)) }
      }, {
        diag: runner.diag,
        sessionId: () => runner.currentSessionId,
        onResult: settle,
        onError: () => settle({ kind: 'unknown', action }),
        onCancel: () => settle({ kind: 'unknown', action }),
      })
    }

  interface WorkspaceOpenSpec {
    readonly initialRowId?: SettingsWorkspaceRowId
    readonly initialCategory?: import('../panels/settings-workspace-panel.ts').SettingsWorkspaceCategoryId
    readonly initialModelsView?: ModelsInitialView
    readonly initialAccountView?: AccountInitialView
    /** C2-R5: the typed professional page the first painted body mounts. It is
     *  valid ONLY with the exact `initialRowId` the panel's route table names. */
    readonly initialSpecialist?: import('../panels/settings-workspace-panel.ts').SettingsWorkspaceSpecialistRoute
    /** PR2: the initial transient view of the Keyboard shortcuts page. It is a
     *  command-local, per-open value captured by THIS closure; it is stripped
     *  before the root intents are built (the Settings root/TuiApp API does not
     *  know about it). */
    readonly initialKeybindingsFilter?: KeybindingEditorFilter
    /** PR2: the concrete error from the per-open Keyboard page factory (the
     *  conflicts deeplink owns its exact reason instead of a second notice). */
    readonly onKeybindingsPageFailure?: (error: unknown) => void
  }

  const openSettingsWorkspaceWith = (spec: WorkspaceOpenSpec): import('../../tui-app.ts').SettingsWorkspaceHandle => {
    const { initialKeybindingsFilter, onKeybindingsPageFailure, ...workspaceSpec } = spec
    // The typed conflicts deeplink owns ONLY the FIRST Keyboard page mount of
    // this workspace. Re-entering the same row from Rows is the ordinary
    // launcher and must default to All.
    let keybindingsFilterPending = initialKeybindingsFilter
    // C2-R5: a typed deeplink NEVER guesses its row. Validate the exact pair
    // BEFORE the screen lease is taken, so a mismatched request fails as a real
    // command error and leaves no Settings/overlay behind.
    if (workspaceSpec.initialSpecialist !== undefined) {
      const requires = SETTINGS_SPECIALIST_ROUTE_ROW[workspaceSpec.initialSpecialist]
      if (workspaceSpec.initialRowId !== requires) {
        throw new Error(`the ${workspaceSpec.initialSpecialist} deeplink requires the ${requires} row`)
      }
    }
    // The transient Keyboard filter is valid ONLY on the one typed Keyboard
    // specialist pair; any other command request fails closed.
    if (initialKeybindingsFilter !== undefined
      && (workspaceSpec.initialSpecialist !== 'keybindings' || workspaceSpec.initialRowId !== 'keyboard-shortcuts')) {
      throw new Error('the keybindings conflicts view requires the keyboard-shortcuts keybindings deeplink')
    }
    const token = {}
    // C2-R3: ONE pinned session scope per workspace open. The approval row
    // targets EXACTLY this captured owner generation: a session switch never
    // re-targets the row to the replacement Session (the user must reopen the
    // workspace to speak about the new one). No Session is created here.
    //
    // The capture is LAZY: the panel's first snapshot (inside the app's own
    // open, after the lease was granted) is what pins it, so a REFUSED open
    // captures no scope at all.
    let approvalScope: import('../../app/session/scope.ts').LiveSessionScope | undefined
    let approvalScopePinned = false
    const pinnedApprovalScope = (): import('../../app/session/scope.ts').LiveSessionScope | undefined => {
      if (!approvalScopePinned) {
        approvalScopePinned = true
        approvalScope = runner.captureLiveSessionScope()
      }
      return approvalScope
    }
    // The panel snapshots its source in its CONSTRUCTOR, so the pending state
    // must be in place before the lease is taken.
    if (webSettingsAvailable()) beginWebSettingsRead()
    // M6-1 F8: the initial session-policy read starts only after this
    // workspace's lease was granted. The panel's FIRST snapshot (constructor,
    // inside the granted open) already starts the observation's controlled
    // read, so the initial call only forces one when that snapshot is NOT
    // `checking` (a proven old value that must be re-read). `r` forces it.
    const startPolicyRead = (force: boolean): void => {
      const scope = pinnedApprovalScope()
      if (scope === undefined) return
      if (!force && runner.policy.readSnapshot(scope.sessionId).kind === 'checking') return
      runDetached('session policy read', async () => {
        await runner.policy.refresh(scope.sessionId)
        runner.refreshStatus()
      }, { diag: runner.diag, sessionId: () => scope.sessionId })
    }
    // C3: the ONE per-open About owner. Its subscription is acquired HERE
    // (page open), its `enter()` runs only AFTER `openSettingsWorkspace`
    // returned the live handle (no synchronous callback can target an
    // unmounted page), and its dispose rides the workspace `onClose`.
    let aboutController: AboutStatusController | undefined
    const aboutStatusSource = (): AboutStatusController => {
      aboutController ??= new AboutStatusController({
        backendKind: runner.backendKind,
        captureLiveSessionScope: () => runner.captureLiveSessionScope(),
        isSessionScopeCurrent: (scope) => runner.isSessionScopeCurrent(scope),
        currentSessionStats: (scope, signal) => runner.currentSessionStats(scope, signal),
        readSessionStatus: (sessionId) => runner.sessionReader.sessionStatus(sessionId),
        sessionStatusFailed: (sessionId) => runner.sessionReader.sessionStatusFailed?.(sessionId) === true,
        ...(runner.backendKind === 'remote' ? {
          loadModelDirectory: () => runner.catalog.models.loadDirectory(runner.signal),
          readEffectiveModel: (sessionId: string) => runner.catalog.models.sessionSelection(sessionId),
          displayModelEffort: (selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }) =>
            runner.catalog.models.displayEffort?.(selection),
        } : {}),
        forceContextMeasurementResult: () => runner.forceContextMeasurementResult(),
        versionFacts: { tui: bundleVersion(), dsh: dshVersion() },
        subscribeSessionScopeInvalidation: (listener) => runner.subscribeSessionScopeInvalidation(listener),
        diag: runner.diag,
        sessionIdForDiagnostics: () => runner.currentSessionId,
      })
      return aboutController
    }
    let handle: import('../../tui-app.ts').SettingsWorkspaceHandle | undefined
    /** M6-1 F8: the observation settlement that repaints THIS open workspace's
     *  rows. The panel captures its row facts at construction; the async Host
     *  policy read settles later, so the settle must go through the existing
     *  runtime-facts re-read seam (never a second observation state). Released
     *  with the workspace lease. */
    let disposePolicyWatch: (() => void) | undefined
    // C2-R2: the per-open VERIFIED fullscreen intent. A Fullscreen confirm that
    // really stored its preference records the target here; the post-close
    // hand-off applies the LAST verified choice of THIS open only. It is not a
    // second persistence authority — it is the navigation action the stored
    // preference already implies, released with the workspace.
    let verifiedFullscreenIntent: 'on' | 'off' | undefined
    // R8-E PR-4: ONE per-open extension Config refresh, started only after the
    // workspace lease exists and re-entered on the explicit Refresh key. A late
    // settlement from a closed/superseded open never repaints a newer page.
    const hasPersistedExtensionSettings = (): boolean =>
      runner.extensions?.settings.rows().some(record => record.mode === 'persisted') === true
    const startExtensionConfigRefresh = (): void => {
      if (!hasPersistedExtensionSettings()) return
      detach('extension config refresh', async () => {
        await runner.config.extensionConfigs.refresh()
        if (activeSettingsWorkspace?.token !== token) return
        app.refreshSettingsWorkspaceRuntimeFacts()
      }, { notify: false })
    }
    handle = app.openSettingsWorkspace(
      {
        readSnapshot: () => readSettingsWorkspaceSnapshot(pinnedApprovalScope()),
        // The LIVE extension settings directory: the in-process registry's own
        // `{revision,count}`. It is a synchronous projection with no write and
        // no second registry; its revision fences same-id re-registration too.
        extensionDirectory: () => {
          const registry = runner.extensions?.settings.snapshot()
          return { revision: registry?.revision ?? 0, count: registry?.rows.length ?? 0 }
        },
        onRefresh: () => {
          startWebSettingsRead()
          startPolicyRead(true)
          // R8-E PR-4: an explicit refresh re-reads the Host per-package Config
          // mirror for the persisted extension rows of THIS open.
          startExtensionConfigRefresh()
          // FR4: the open MCP page re-reads its roster + configuration on an
          // explicit refresh (never a background poll).
          activeMcpController?.refresh()
        },
      },
      {
        onOpenPlugins: (onYieldNavigation, onManageComputerUse) => runner.createPluginManagerPage(onYieldNavigation, onManageComputerUse),
        onCommit: async (request) => {
          const result = await commitSettingsWorkspaceField(request, pinnedApprovalScope())
          // Only a session that still belongs to THIS open may update the
          // intent, and only a VERIFIED Fullscreen result may set it. Any
          // non-verified Fullscreen attempt CLEARS the earlier intent, so a
          // stale success can never fire behind a newer failed choice.
          if (request.field === 'fullscreen' && activeSettingsWorkspace?.token === token) {
            verifiedFullscreenIntent = result.outcome === 'verified' && (request.value === 'on' || request.value === 'off')
              ? request.value
              : undefined
          }
          return result
        },
        daemonSetup,
        ...(readDaemonSetupStatus === undefined ? {} : { onDaemonSetupStatus: readDaemonSetupStatus }),
        ...(runDaemonSetup === undefined ? {} : { onDaemonSetupConfirm: runDaemonSetup }),
        createModelsPage,
        createAccountPage,
        createHostNumericSettingsPage: (kind, done, onAuthoritativeChange, entry) => {
          const requestRender = (): void => { if (!app.isDisposed()) app.requestRender() }
          const runOwnedTask = (label: string, task: () => Promise<void>): void => {
            runOwned(label, task, { diag: runner.diag, sessionId: () => runner.currentSessionId })
          }
          if (kind === 'agent-loop') {
            const fields = [{ key: 'maxParallelToolCalls' as const, label: 'Parallel tool calls' }]
            const controller = new HostNumericSettingsController<AgentLoopSettings>({
              port: runner.config.agentLoopSettings,
              fields,
              requestRender,
              onAuthoritativeChange,
              runOwned: runOwnedTask,
            })
            return new HostNumericSettingsPage<AgentLoopSettings>({
              controller,
              fields,
              spec: {
                title: 'Parallel tool calls',
                commitMode: 'single',
                // SUX-01: the single-value Detail tenant paints ONE current
                // value, its effect sentence and the Advanced disclosure; the
                // staged Apply/Save form below belongs to the Shell route only.
                sourceHeading: source => source.kind === 'ready'
                  ? `Host profile · effective settings · revision ${source.revision}`
                  : `Host profile · ${source.kind === 'unavailable' ? 'Unavailable' : 'Unreadable'}`,
                help: [],
                effect: 'Applies to the next Agent step.',
                dispatched: 'Already dispatched calls are unchanged.',
                scope: 'Host profile · every agent on this Host',
              },
              requestRender,
              done,
              entryIntent: entry === 'details' ? 'details' : 'change',
            })
          }
          const shell = runner.config.shellExecutionSettings
          const positiveFiniteText = (text: string): boolean => {
            if (text.trim() === '') return false
            const value = Number(text)
            return Number.isFinite(value) && value > 0
          }
          const fields: readonly HostNumericSettingsField<ShellExecutionSettings>[] = [
            {
              key: 'timeoutMs' as const,
              label: 'Command timeout (ms)',
              unit: 'ms',
              validate: positiveFiniteText,
              invalidHint: 'Enter a positive finite number.',
            },
            {
              key: 'maxOutputBytes' as const,
              label: 'Output cap per stream (bytes)',
              unit: 'bytes',
              validate: positiveFiniteText,
              invalidHint: 'Enter a positive finite number.',
            },
          ]
          // The controller's captured revision/generation and served-row
          // identity stay current; the port re-resolves that row at dispatch.
          const port: HostNumericSettingsPort<ShellExecutionSettings> = {
            read: () => shell.read(),
            refresh: () => shell.refresh(),
            mutate: (patch, revision, generation, base) => shell.mutate(patch, revision, generation, base.effective.executor),
          }
          const controller = new HostNumericSettingsController<ShellExecutionSettings>({
            port,
            fields,
            requestRender,
            onAuthoritativeChange,
            runOwned: runOwnedTask,
            valueIdentity: value => value.executor,
          })
          return new HostNumericSettingsPage<ShellExecutionSettings>({
            controller,
            fields,
            spec: {
              title: 'Shell execution',
              commitMode: 'grouped',
              sourceHeading: source => source.kind === 'ready'
                ? `Host model-tool executor · ${source.effective.executor === 'bash' ? 'POSIX Bash' : 'Windows PowerShell'}`
                : source.kind === 'unavailable'
                  ? 'Host model-tool executor · unavailable'
                  : 'Host model-tool executor · unreadable',
              help: [
                'The caps belong to the Host-served executor row; the Host chooses the executor, not this client.',
                'This is not the ! / !! user-shell sandbox policy.',
              ],
              effect: 'New shell executions use the caps; a running subprocess keeps its current timeout.',
              scope: 'DSH Host profile · Host-served model-tool shell executor',
            },
            requestRender,
            done,
          })
        },
        createSubagentSettingsPage: (done, onAuthoritativeChange) => {
          const controller = new SubagentSettingsController({
            limits: runner.config.subagentLimits,
            selection: runner.config.subagentModelSelection,
            requestRender: () => app.requestRender(),
            onAuthoritativeChange,
            runOwned: (label, task) => {
              runOwned(label, task, { diag: runner.diag, sessionId: () => runner.currentSessionId })
            },
          })
          // The page's constructor is the ONE controller.start(): a second
          // start here would issue a duplicate authoritative read.
          return new SubagentSettingsPage({
            controller,
            catalog: runner.catalog.models,
            requestRender: () => app.requestRender(),
            done,
            runOwned: (label, task, options) => {
              runOwned(label, task, { diag: runner.diag, sessionId: () => runner.currentSessionId, ...options })
            },
          })
        },
        createAuxiliaryModelsPage: (done, onAuthoritativeChange) => {
          const port = runner.config.auxiliaryModels
          if (port === undefined) return undefined
          const requestRender = (): void => { if (!app.isDisposed()) app.requestRender() }
          const controller = new AuxiliaryModelsSettingsController({
            config: port,
            configReadiness: () => runner.config.configReadiness(),
            catalog: runner.catalog.models,
            requestRender,
            onAuthoritativeChange,
            runOwned: (label, task) => {
              runOwned(label, task, { diag: runner.diag, sessionId: () => runner.currentSessionId })
            },
          })
          return new AuxiliaryModelsSettingsPage({ controller, requestRender, done })
        },
        // C2-R4: the ONE embedded Web Search / Fetch page, mounted in this same
        // workspace body on the Tools row's explicit activation. The page reads
        // the LATEST command-owned Host read, commits through the SAME single
        // Web FIFO, and hands the credential row's typed Models initial view to
        // the root — it never touches a secret and never runs `/login` text.
        createWebSettingsPage: (done, navigateToModels) => {
          // Entering the page triggers a FRESH authoritative read: the first
          // frame states Loading… instead of presenting a snapshot from an
          // earlier open as the current value.
          startWebSettingsRead()
          const page = new WebSettingsPage({
            readFacts: webSettingsFacts,
            writableRefusal: webWritableRefusal,
            credentialAvailable: () => runner.config.credentials.available(),
            commit: (request) => commitWebIntent(request),
            refresh: () => { startWebSettingsRead() },
            navigateToModels: initial => { navigateToModels(initial) },
            requestRender: () => { if (!app.isDisposed()) app.requestRender() },
            run: (label, task) => detach(label, task, { notify: false }),
            done,
          })
          return page
        },
        // PR-A: the ONE `Host · Web UI` page. It paints the CURRENT Host
        // runtime facts (through the semantic WebAccessPort) beside the
        // persisted next-start preference, and writes each through its OWN
        // existing owner: `runner.webAccess.setEnabled` and the revision-checked
        // `web-autostart` field of `commitSettingsWorkspaceField`. The page
        // starts its authoritative Host read on THIS factory call (the first
        // frame that can really paint it), never while a snapshot is built.
        createWebUiPage: (done) => {
          const requestRender = (): void => { if (!app.isDisposed()) app.requestRender() }
          const remoteAccess = runner.remoteAccess
          return new WebUiSettingsPage({
            backendKind: runner.backendKind === 'remote' ? 'remote' : 'direct',
            readStatus: () => runner.webAccess.getStatus(),
            ...(remoteAccess === undefined ? {} : {
              readRemoteStatus: () => remoteAccess.getStatus(),
            }),
            setEnabled: (enabled, expectedGeneration) => runner.webAccess.setEnabled(enabled, expectedGeneration),
            getAuthenticatedUrl: (expectedGeneration) => runner.webAccess.getAuthenticatedUrl(expectedGeneration),
            // The Client-local opener/clipboard are the ONLY consumers of the
            // authenticated URL; the Host never opens a browser. The opener is
            // the app's OWN external-URL seam (the same one fullscreen link
            // clicks use), so a composition without one reports a real failure.
            openUrl: (url) => app.activateExternalUrl(url),
            copyToClipboard: (text) => runner.copyToClipboard(text),
            readPreference: () => runner.config.webStartupPreference.read(),
            configReadiness: () => runner.config.configReadiness(),
            commitAutostart: (value, revision, generation) =>
              commitSettingsWorkspaceField({ field: 'web-autostart', value, revision, generation }, undefined),
            currentGeneration: () => runner.webAccess.currentGeneration(),
            subscribeGeneration: (listener) => runner.webAccess.subscribeGeneration(listener),
            runOwned: (label, task, onError) => runOwned(label, task, {
              diag: runner.diag,
              sessionId: () => runner.currentSessionId,
              onError,
            }),
            diagnose: (label, detail) => runner.diag.warn(label, detail),
            requestRender,
            done,
          })
        },
        // PR-B: the ONE `Host · ACP access` page. It paints the CURRENT Host
        // listener facts (through the semantic AcpAccessPort) beside the
        // persisted next-start preference and the Client Setup command, and
        // writes each through its OWN existing owner: `runner.acpAccess`
        // (one Host controller) and the revision-checked `acp-autostart` field
        // of `commitSettingsWorkspaceField`. The page starts its authoritative
        // Host read on THIS factory call (the first frame that can really paint
        // it), never while a snapshot is built.
        createAcpAccessPage: (done) => {
          const requestRender = (): void => { if (!app.isDisposed()) app.requestRender() }
          return new AcpAccessSettingsPage({
            backendKind: runner.backendKind === 'remote' ? 'remote' : 'direct',
            readStatus: () => runner.acpAccess.getStatus(),
            setEnabled: (enabled, expectedGeneration) => runner.acpAccess.setEnabled(enabled, expectedGeneration),
            readPreference: () => runner.config.acpStartupPreference.read(),
            configReadiness: () => runner.config.configReadiness(),
            commitAutostart: (value, revision, generation) =>
              commitSettingsWorkspaceField({ field: 'acp-autostart', value, revision, generation }, undefined),
            // The Client command is a pure Client-local clipboard operation: it
            // never reaches the Host, reads no socket path and starts no stdio.
            copyToClipboard: (text) => runner.copyToClipboard(text),
            // The OFFICIAL current Profile identity, already proven by the
            // composition (Direct profileContext / verified Split Profile). A
            // composition that cannot prove it offers no Copy target at all.
            profileName: runner.profileDaemonAdmin?.profile,
            currentGeneration: () => runner.acpAccess.currentGeneration(),
            subscribeGeneration: (listener) => runner.acpAccess.subscribeGeneration(listener),
            runOwned: (label, task, onError) => runOwned(label, task, {
              diag: runner.diag,
              sessionId: () => runner.currentSessionId,
              onError,
            }),
            diagnose: (label, detail) => runner.diag.warn(label, detail),
            requestRender,
            done,
          })
        },
        // PR-3A: the ONE `General · Remote access` page. It paints the CURRENT
        // Host network/reachability state (through the semantic
        // RemoteAccessPort) beside the persisted next-start network
        // preference and writes them through their OWN existing owners:
        // `runner.remoteAccess.getLoginUrl` for the explicit link copy and the
        // revision/generation-checked `setNetwork` Config writer for a save.
        // The page starts its authoritative Host read on THIS factory call
        // (the first frame that can really paint it), never while a snapshot
        // is built.
        createRemoteAccessPage: (done) => {
          const requestRender = (): void => { if (!app.isDisposed()) app.requestRender() }
          const remoteAccess = runner.remoteAccess
          return new RemoteAccessSettingsPage({
            ...(remoteAccess === undefined ? {} : { readStatus: () => remoteAccess.getStatus() }),
            getLoginUrl: async (expectedGeneration) => {
              if (remoteAccess === undefined) throw new Error('remote access is unavailable')
              return remoteAccess.getLoginUrl(undefined, expectedGeneration)
            },
            currentGeneration: () => remoteAccess?.currentGeneration(),
            subscribeGeneration: remoteAccess === undefined
              ? () => () => {}
              : (listener) => remoteAccess.subscribeGeneration(listener),
            copyToClipboard: (text) => runner.copyToClipboard(text),
            readPreference: () => runner.config.webStartupPreference.read(),
            configReadiness: () => runner.config.configReadiness(),
            commitNetwork: commitRemoteAccessNetworkPreference,
            profileName: runner.profileDaemonAdmin?.profile,
            runOwned: (label, task, onError) => runOwned(label, task, {
              diag: runner.diag,
              sessionId: () => runner.currentSessionId,
              onError,
            }),
            diagnose: (label, detail) => runner.diag.warn(label, detail),
            requestRender,
            done,
          })
        },
        createCompanionPanePage: (done, onAuthoritativeChange) => {
          const requestRender = (): void => { if (!app.isDisposed()) app.requestRender() }
          return new CompanionPaneConfiguratorPage({
            companion: companionPort,
            readDocument: readTuiSettingsDocSafely,
            commit: commitCompanionField,
            runOwned: (label, task, onError) => {
              runOwned(label, task, {
                diag: runner.diag,
                sessionId: () => runner.currentSessionId,
                ...(onError === undefined ? {} : { onError }),
              })
            },
            requestRender,
            done,
            onAuthoritativeChange,
          })
        },
        // C2-R5: the two same-lease professional pages. Each factory returns
        // the EXISTING editor over its ONE authority; the root mounts it in this
        // workspace's body and never opens a second overlay.
        createFooterConfiguratorPage: (done, onAuthoritativeChange) => createFooterWorkspacePage(done, onAuthoritativeChange),
        createKeybindingsPage: (done, onAuthoritativeChange) => {
          const filter = keybindingsFilterPending ?? 'all'
          const notifyOnFailure = keybindingsFilterPending !== 'conflicts'
          const onFailure = keybindingsFilterPending === 'conflicts' ? onKeybindingsPageFailure : undefined
          keybindingsFilterPending = undefined
          return createKeybindingsWorkspacePage(done, onAuthoritativeChange, filter, notifyOnFailure, onFailure)
        },
        // FR3: the ONE per-open MCP servers page. The controller holds only
        // this open's transient state; it starts its ONE watch only after the
        // real Settings lease is live (here), and the page's dispose retires it.
        createMcpServersPage: (done) => {
          const port = runner.mcpServers
          if (port === undefined) return undefined
          const controller = new McpServersController({
            port,
            sources: runner.config.mcpServerSources,
            configuration: runner.config.mcpServerConfiguration,
            requestRender: () => { if (!app.isDisposed()) app.requestRender() },
            runOwned: (label, task, options) => runOwned(label, task, {
              diag: runner.diag,
              sessionId: () => runner.currentSessionId,
              ...(options?.signal === undefined ? {} : { isCancellation: () => options.signal?.aborted === true }),
            }),
          })
          const page = new McpServersPage({
            controller,
            requestRender: () => { if (!app.isDisposed()) app.requestRender() },
            done: () => { done() },
            // SUX-07: every real close route (explicit done, category switch,
            // forced workspace teardown) retires the EXACT command-level
            // reference through the page's existing dispose lifecycle.
            onDispose: () => {
              if (activeMcpController === controller) activeMcpController = undefined
            },
          })
          activeMcpController = controller
          controller.start()
          return page
        },
        // PR-5/MAC-09 v2: the ONE per-open Computer Use page. The controller
        // reads the official CUA access port and reuses the existing Plugin
        // Manager roster + preset-default writer; the page is disposed by the
        // Settings lease and owns no second permission store.
        createComputerUsePage: (done, openPlugins) => {
          const cuaAccess = runner.cuaAccess
          const pluginManager = runner.pluginManager
          if (cuaAccess === undefined || pluginManager === undefined) return undefined
          const controller = new CuaAccessSettingsController({
            cuaAccess,
            pluginManager,
            computerUse: runner.config.computerUse,
            presetDefault: runner.config.presetDefault,
            diag: runner.diag,
            locale: () => {
              const locale = Intl.DateTimeFormat().resolvedOptions().locale
              return locale === '' ? 'en-US' : locale
            },
          })
          return new ComputerUseSettingsPage({
            controller,
            requestRender: () => { if (!app.isDisposed()) app.requestRender() },
            done,
            openPlugins,
            diag: runner.diag,
          })
        },
        // The About page's two version facts: read ONCE per workspace open on
        // the Client side. `tui` is this bundle's own version and `dsh` the
        // installed Harness version — neither is derived from the other, and
        // an unreadable DSH version stays `Unknown`.
        aboutVersionFacts: { tui: bundleVersion(), dsh: dshVersion() },
        // C3: the per-open About source (the panel renders its snapshot and
        // the workspace token fences its repaints) + the explicit entry hooks.
        aboutStatusSource,
        onAboutEnter: () => { aboutStatusSource().enter() },
        onAboutLeave: () => { aboutStatusSource().leave() },
        ...workspaceSpec,
        onClose: (reason) => {
          // Retire the token FIRST: every late callback of this open becomes
          // inert before any physical switch is attempted.
          const wasActive = activeSettingsWorkspace?.token === token
          if (wasActive) activeSettingsWorkspace = undefined
          // The policy observation subscription dies with this workspace.
          disposePolicyWatch?.()
          disposePolicyWatch = undefined
          // The controller dies with the workspace: the subscription and any
          // in-flight read are released exactly once.
          aboutController?.dispose()
          aboutController = undefined
          // C2-R2: apply the last VERIFIED Fullscreen choice only on a real user
          // exit of the workspace that owned it, and only when the stored
          // preference still reads exactly that target. Everything else (a
          // forced teardown, a question/approval takeover) keeps the stored
          // preference for the next mount and swaps NOTHING.
          const target = verifiedFullscreenIntent
          verifiedFullscreenIntent = undefined
          if (!wasActive || reason !== 'user-exit' || app.isDisposed()) return
          // The stored preference is re-read from the SAME authority the write
          // verified: a value another writer changed in the meantime (or a
          // non-ready/unreadable document) means this open no longer owns the
          // decision, so nothing is switched.
          if (target !== undefined) {
            const settings = runner.tuiSettings
            if (settings !== undefined && runner.config.configReadiness() === 'ready') {
              let stored: string | undefined
              try { stored = settings.get().fullscreen } catch { /* unavailable stored preference */ }
              if (stored === target) {
                app.setFullscreen(target === 'on', { persistPreference: false, onlyWhenIdle: true })
              }
            }
          }
        },
      },
    )
    activeSettingsWorkspace = { token, refreshWebRow: () => handle?.refreshRow(WEB_LAUNCHER_ROW_ID, webWorkspaceRowFacts()) }
    // R8-E PR-4: the FIRST authoritative per-package Config read for the
    // persisted extension rows of this open (never a background poll).
    startExtensionConfigRefresh()
    // The observation's committed reads re-read THIS open workspace's rows
    // through the existing runtime-facts seam: a Host read that settles after
    // the first frame replaces `Checking…` without a key press.
    // BOTH events repaint the OPEN page: a committed read paints the proven
    // facts, and a revocation (Connection generation/subject change) drops the
    // old Host's fact back to `Checking…` immediately — this listener only
    // re-reads the panel snapshot, so it is safe outside the commit callback.
    disposePolicyWatch = runner.policy.subscribe(() => {
      if (activeSettingsWorkspace?.token !== token) return
      app.refreshSettingsWorkspaceRuntimeFacts()
    })
    startWebSettingsRead()
    // M6-1 F8: the initial session-policy read starts only now that the
    // workspace lease was granted (a refused open captures no scope and
    // starts no read); the panel's first snapshot already started it.
    startPolicyRead(false)
    // C3 (plan §3.2 step 6): the workspace's OWN home is About, so a plain
    // open IS a semantic About entry — exactly ONE scoped snapshot refresh,
    // started only now that `openSettingsWorkspace` returned its live handle
    // (no synchronous callback can target an unmounted page). A deeplink
    // that landed on another category (a /login Models/Account target, a Web
    // row) is NOT an About entry: the page is not About, no read may start
    // behind it, and the panel's own onAboutEnter hook owns the real entry
    // when the user later navigates to About.
    if (workspaceSpec.initialCategory === undefined && workspaceSpec.initialRowId === undefined
      && workspaceSpec.initialModelsView === undefined && workspaceSpec.initialAccountView === undefined) {
      aboutStatusSource().enter()
    }
    return handle
  }

  const openSettingsWorkspaceAt = (initialRowId?: SettingsWorkspaceRowId): void => {
    openSettingsWorkspaceWith(initialRowId === undefined ? {} : { initialRowId })
  }

  /** Enter the PENDING state synchronously: the previous value AND the
   *  previous error are dropped, so no snapshot taken from here on (including
   *  the very first frame of a workspace) can present either as current. */
  const beginWebSettingsRead = (): void => {
    webSettings = undefined
    webReadFailure = undefined
    webReadSettled = false
  }

  /** Start ONE authority read: the pending state is applied and the launcher
   *  row repainted BEFORE the async read, and the generation that currently
   *  owns the surface repaints its own row (and the mounted Web page) when the
   *  read settles. Used on workspace open, on entering the Web page and on `r`. */
  const startWebSettingsRead = (): void => {
    beginWebSettingsRead()
    activeSettingsWorkspace?.refreshWebRow()
    detach('web provider settings read', async () => {
      // The read's own commit refreshes the generation that currently owns the
      // surface (never a superseded one).
      await readWebSettings()
    }, { notify: false })
  }

  /** Keep USER-owned Custom Text definitions out of whole-document writes that
   * start from a merged settings document. A project layer may contribute the
   * pass-through `footerCustomItems` field, but it must never be copied into
   * USER settings merely because an unrelated setting changed. The raw USER
   * value is intentional here: parsed runtime items would erase unknown/future
   * definitions during a downgrade or a fail-soft read. */
  function withUserFooterCustomItems(doc: TuiSettingsDoc, config: ConfigPort): TuiSettingsDoc {
    const raw = config.footerCustomItems.rawForPersistence()
    if (raw.kind === 'unavailable') {
      throw Object.assign(
        new Error('custom footer definitions unavailable; settings write aborted'),
        { code: SETTINGS_WRITE_NOT_DISPATCHED_CODE },
      )
    }
    return { ...doc, footerCustomItems: raw.value }
  }

  /**
   * Merge an intentional `/footer` save into the detached USER raw collection.
   * The editor owns every recognized v1 text definition: an existing known id
   * is replaced by its validated draft, and a missing known id is a deliberate
   * delete. Entries this client cannot parse (future kinds or future fields)
   * remain unchanged in their original slots so opening and saving the
   * current UI does not destroy definitions owned by a newer client.
   */
  function mergeFooterCustomItemsForSave(raw: unknown, saved: readonly FooterCustomItemSettings[]): readonly unknown[] {
    if (!Array.isArray(raw)) return saved.map(item => ({ ...item }))
    const savedById = new Map(saved.map(item => [item.id, item] as const))
    const emittedKnown = new Set<string>()
    const result: unknown[] = []
    for (const candidate of raw) {
      const known = parseFooterCustomItem(candidate)
      if (known !== undefined) {
        const replacement = savedById.get(known.id)
        if (replacement !== undefined && !emittedKnown.has(known.id)) {
          result.push({ ...replacement })
          emittedKnown.add(known.id)
        }
        continue
      }
      // An explicitly-created v1 item wins an id collision with a future
      // definition; otherwise preserving both would make the raw collection
      // ambiguous to the newer owner.
      const candidateId = typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
        ? (candidate as { id?: unknown }).id
        : undefined
      if (typeof candidateId !== 'string' || !savedById.has(candidateId)) result.push(candidate)
    }
    for (const item of saved) {
      if (!emittedKnown.has(item.id)) result.push({ ...item })
    }
    return result
  }

  /** Apply through the canonical setter. */
  function applyDisplayPreset(runner: Pick<TuiCommandRunner, 'setDisplayPreset'>, preset: DisplayPreset): DisplayPresetApplyResult {
    if (!isDisplayPresetAvailable(preset)) return { kind: 'unsupported', preset }
    return runner.setDisplayPreset(preset)
  }

  /** The EFFECTIVE key label for user-facing descriptions (plan §18): a
   * remap updates every row; a disabled action shows a neutral dash. */
  const keyHint = (id: AppKeybindingId): string => {
    const hint = app.keybindingsManager().keyHint(id)
    return hint === '' ? '—' : hint
  }

  /** Build the one editor used by /keybindings and the /settings submenu.
   * The settings row is only a launcher; all reads/writes still go through
   * the controller and the same panel state machine. */
  const createKeybindingEditorPanel = (
    onClose: () => void,
    onModelChange: (model: KeybindingEditorModel) => void = () => {},
    initialFilter: KeybindingEditorFilter = 'all',
    notifyOnFailure = true,
    onFailure?: (error: unknown) => void,
  ): KeybindingEditorPanel | undefined => {
    const settings = runner.tuiSettings
    if (settings === undefined) return undefined
    const controller = new KeybindingEditorController({
      settings,
      manager: app.keybindingsManager(),
      projectSettingsForWrite: doc => withUserFooterCustomItems(doc, runner.config),
      onDiagnostic: diagnostic => runner.diag.debug('keybinding configuration', { error: diagnostic }),
    })
    let panel: KeybindingEditorPanel | undefined
    try {
      const model = controller.readModel()
      let unregister = (): void => {}
      panel = new KeybindingEditorPanel({
        model,
        initialFilter,
        onClose,
        onModelChange,
        onDispose: () => unregister(),
        maxRows: () => app.keybindingEditorMaxRows(),
        requestRender: () => app.requestRender(),
        runMutation: (mutation, onResult, onError) => {
          runOwned('keybinding editor mutation', () => controller.mutate(mutation), {
            diag: runner.diag,
            sessionId: () => runner.currentSessionId,
            onResult,
            onError,
          })
        },
      })
      unregister = app.trackKeybindingEditor(panel)
      return panel
    } catch (error) {
      // The conflicts deeplink owns its own degraded report (with the live
      // runtime records and this exact cause); the ordinary entries keep the
      // historical notification.
      onFailure?.(error)
      if (notifyOnFailure) {
        app.notify(`Could not open keyboard shortcuts: ${safeErrorMessage(error)}`, 'error')
      }
      return undefined
    }
  }

  /**
   * Phase 3B / B2-B: the LIVE runtime palette fact of the theme row — the
   * palette the surface is really painted with, never the persisted document
   * value. A plugin selection reports its source-qualified display name (a gone
   * source falls back to the raw value: the row must not lie about the stored
   * identity).
   */
  const runtimeThemeFact = (): string => {
    const plugin = app.activePluginTheme()
    if (plugin !== undefined) return themeDisplayNameOf(plugin, runner.extensions?.themes)
    const theme = app.currentTheme()
    return theme === 'custom' ? 'custom palette' : theme
  }

  /** The persisted document fact AS THE READ PROVED IT: the stored value, `not
   *  set` for a readable document with no value, or an explicit unknown when there
   *  was no document to read. The panel renders it verbatim and never guesses. */
  const persistedFactOf = (value: string | undefined, readable: boolean): string =>
    !readable
      ? 'unknown — the TUI settings document could not be read'
      : value === undefined || value === ''
        ? 'not set'
        : value

  /**
   * C2-R2: the primary fact of a PERSIST-FIRST row (`busy-enter`, `fullscreen`).
   * These two fields report the stored document, so an unreadable document is
   * an explicit unknown, a legal raw value is reported exactly, and anything
   * else is named as the invalid stored value it is — never replaced by the
   * consumer's default.
   */
  const storedCandidateFactOf = (
    raw: string | undefined,
    readable: boolean,
    candidates: readonly string[],
    unreadable: string,
  ): string => {
    if (!readable) return unreadable
    if (raw === undefined || raw === '') return 'not set'
    return isCandidateOf(raw, candidates) ? raw : `invalid stored value: ${raw}`
  }

  /**
   * C2-R2: the Home/End preset the LIVE keymap really resolves. The Fact is the
   * pair of chords `applyHomeEndKeyMode` writes, read from the keymap the
   * resolver itself uses — never a copied chord table and never the stored
   * document value. `input` is the pair the fork's own definitions resolve to;
   * `viewport` is the pair the preset writes; anything else is a custom mapping
   * named as such rather than labelled with a preset the user is not running.
   */
  const homeEndLiveModeOf = (): string => {
    // The preset is the PAIR OF USER BINDINGS `applyHomeEndKeyMode` writes; the
    // fork's `input` default IS that same pair, so the two presets are the only
    // pairs a preset can produce. Any other pair is a user's own mapping and is
    // reported as such instead of being labelled with a preset it is not.
    const bindings = getKeybindings().getUserBindings()
    const asList = (value: string | readonly string[] | undefined): readonly string[] =>
      value === undefined ? [] : typeof value === 'string' ? [value] : value
    const same = (left: readonly string[], right: readonly string[]): boolean =>
      left.length === right.length && left.every((entry, index) => entry === right[index])
    const top = asList(bindings['tui.altScreen.top'])
    const bottom = asList(bindings['tui.altScreen.bottom'])
    // The fork's own `input` defaults, read from the resolver's definitions
    // rather than restating the chords here.
    const manager = getKeybindings()
    const defaultTop = asList(manager.getDefinition('tui.altScreen.top').defaultKeys)
    const defaultBottom = asList(manager.getDefinition('tui.altScreen.bottom').defaultKeys)
    if (same(top, defaultTop) && same(bottom, defaultBottom)) return 'input'
    if (same(top, ['home']) && same(bottom, ['end'])) return 'viewport'
    return 'custom/unrecognized'
  }

  /**
   * The candidate source of ONE writable pilot row. A stored value whose source
   * is gone is still listed (the row must not lose the real stored identity) but
   * marked unavailable, so it can never be confirmed back into a write.
   */
  const themeEditOf = (persistedTheme: string | undefined, readable: boolean): SettingsWorkspaceEdit => {
    const options: SettingsWorkspaceEditOption[] = themePickerRows(runner.extensions?.themes).map(row => ({
      value: row.value,
      label: row.displayName,
      available: true,
      current: row.value === persistedTheme,
    }))
    if (persistedTheme !== undefined && !options.some(option => option.value === persistedTheme)) {
      options.push({
        value: persistedTheme,
        label: themeDisplayNameOf(persistedTheme, runner.extensions?.themes),
        available: false,
        current: true,
      })
    }
    return {
      field: 'theme',
      primary: 'persisted',
      options,
      runtime: runtimeThemeFact(),
      persisted: persistedFactOf(persistedTheme, readable),
    }
  }

  const displayEditOf = (persistedPreset: string | undefined, readable: boolean): SettingsWorkspaceEdit => ({
    field: 'display-preset',
    primary: 'runtime',
    options: (['full', 'compact', 'focus'] as const).map(preset => ({
      value: preset,
      label: preset,
      available: isDisplayPresetAvailable(preset),
      current: preset === persistedPreset,
    })),
    runtime: runner.displayPreset(),
    persisted: persistedFactOf(persistedPreset, readable),
  })

  /**
   * The candidate source of ONE runtime-only disclosure field (`expand`,
   * `thinking`). The live value is the ONE fact that exists: these two rows have
   * no settings-document field, so the persisted half states that it does not
   * apply instead of inventing a stored fact.
   */
  const disclosureEditOf = (
    field: 'expand' | 'thinking',
    runtime: 'expanded' | 'collapsed',
  ): SettingsWorkspaceEdit => ({
    field,
    primary: 'runtime',
    options: DISCLOSURE_CANDIDATES.map(value => ({
      value,
      label: value,
      available: true,
      current: value === runtime,
    })),
    runtime,
    persisted: 'not applicable — runtime-only',
  })

  /**
   * The candidate source of ONE apply-first + persisted TUI-document field. The
   * `[current]` chip follows the LIVE value (the runtime the surface really
   * uses), never the possibly stale stored preference: the Detail's own
   * `Persisted` fact is what names the stored value, so the two can never be
   * conflated.
   */
  const persistedPreferenceEditOf = (
    field: 'icon-style' | 'progress-updates' | 'response-style' | 'git-attribution'
      | 'home-end-keys' | 'wheel-scroll-lines' | 'notification-mode' | 'notification-method'
      | 'terminal-progress',
    runtime: string,
    candidates: readonly string[],
    persisted: string | undefined,
    readable: boolean,
  ): SettingsWorkspaceEdit => ({
    field,
    primary: 'runtime',
    options: candidates.map(value => ({
      value,
      label: value,
      available: true,
      current: value === runtime,
    })),
    runtime,
    persisted: persistedFactOf(persisted, readable),
  })

  /**
   * C2-R2: the candidate source of ONE PERSIST-FIRST field (`busy-enter`,
   * `fullscreen`). The stored document is the authority the Detail reports as
   * its primary `Value`, so a missing or invalid raw value must never be
   * replaced by the consumer's default; the `Runtime` half states the effect
   * the NEXT read of that document will have (or the live screen mode).
   * `[current]` lights up only on an exact raw match.
   */
  const persistedOnlyEditOf = (
    field: 'progress-updates' | 'response-style' | 'git-attribution' | 'busy-enter' | 'fullscreen' | 'local-shell-sandbox' | 'footer-mode',
    candidates: readonly string[],
    raw: string | undefined,
    readable: boolean,
    runtime: string,
    persisted: string,
  ): SettingsWorkspaceEdit => ({
    field,
    primary: 'persisted',
    // The row's primary Value/summary is the STORED fact: an exact raw match is
    // the only candidate that may claim `[current]`.
    options: candidates.map(value => ({
      value,
      label: value,
      available: true,
      current: readable && raw === value,
    })),
    runtime,
    persisted,
  })

  /**
   * The profile-wide Visual tools switch (PR-D follow-up). The row's authority
   * is the Host `pi-tui-visual-tools` Config section, never a TUI settings
   * document field: `enabled` decides whether BOTH built-in tools are offered
   * to every agent of this Host profile. Its candidates are literal `on` /
   * `off` identities; the value never round-trips through a display string.
   */
  const visualToolsSummaryOf = (state: VisualToolsState | undefined): string => {
    if (state === undefined) return 'Unavailable'
    // `[default]` marks a value the USER layer does not declare. The Host form
    // exposes exactly that provenance; no schema default is re-derived here.
    return `${state.enabled ? 'On' : 'Off'}${state.userOverridden ? '' : ' [default]'}`
  }

  /** The runtime half of the row: the owning Host row's live registration
   *  fact INTERPRETED against the desired configuration. "Not applied" is a
   *  mismatch between the two facts, never the normal Off state; a backend that
   *  cannot observe the Host registry says so instead of presenting the
   *  committed configuration as a live registration. */
  const visualToolsRuntimeOf = (state: VisualToolsState | undefined): string => {
    if (state === undefined) return 'not read — the Host profile section is unavailable'
    if (state.applied === undefined) return 'Runtime status unobservable — the Host registry has no wire read'
    if (state.enabled) {
      return state.applied
        ? 'Both tools registered'
        : 'Not applied — registration failed'
    }
    return state.applied
      ? 'Not applied — tools remain registered'
      : 'Both tools disabled'
  }

  const visualToolsEditOf = (
    state: VisualToolsState | undefined,
    readiness: 'ready' | 'stale' | 'unavailable',
  ): SettingsWorkspaceEdit => {
    // A non-ready backend, an unreadable section or a last-known value with no
    // current Host authority identity still shows the row (the Tools category
    // exists) but offers NO candidate, so Confirm is impossible instead of
    // writing against a value the Client cannot vouch for.
    const editable = state !== undefined && readiness === 'ready' && state.generation !== undefined
    return {
      field: 'visual-tools',
      primary: 'persisted',
      ...(state === undefined ? {} : { revision: state.revision }),
      ...(state === undefined || state.generation === undefined ? {} : { generation: state.generation }),
      options: editable
        ? [
            { value: 'On', label: 'On', available: true, current: state.enabled },
            { value: 'Off', label: 'Off', available: true, current: !state.enabled },
          ]
        : [],
      runtime: visualToolsRuntimeOf(state),
      persisted: visualToolsSummaryOf(state),
      // A non-verified outcome requires a fresh explicit Change -> Confirm;
      // an old Retry must never re-dispatch an unproven Host decision.
      retryable: false,
    }
  }

  /** The profile-wide switch's folder freshness: an unreadable section is
   *  `unavailable` (never a fabricated default), and a stale backend keeps a
   *  readable value only as `last-known`. */
  const visualToolsFreshnessOf = (
    state: VisualToolsState | undefined,
    readiness: 'ready' | 'stale' | 'unavailable',
  ): SettingsWorkspaceFreshness => state === undefined
    ? 'unavailable'
    : readiness === 'ready' ? 'ready' : 'last-known'

  /** A candidate identity ('On'/'Off') as the Host boolean, or undefined for a
   *  value this row never paints. */
  const visualToolsValueOf = (value: string): boolean | undefined =>
    value === 'On' ? true : value === 'Off' ? false : undefined

  /** The authoritative re-read of the committed switch. `Verified` requires a
   *  CURRENT same-generation readback that carries the requested value; when
   *  the backend also observes the registry (Direct), the live registration
   *  must agree as well. An accepted write this readback cannot attribute (a
   *  stale/replaced generation, an unreadable section or a different value) is
   *  `unverified` — the mutation may have committed, so it is neither a
   *  refusal nor a verification claim. */
  const verifyCommittedVisualTools = (expected: boolean, generation: object): SettingsWorkspaceCommitOutcome => {
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'unverified', reason: `The configuration is ${readiness}; the save could not be checked.` }
    }
    const state = runner.config.visualTools.read()
    if (state === undefined || state.generation === undefined || !Object.is(state.generation, generation)) {
      return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
    }
    if (state.enabled !== expected) {
      return {
        outcome: 'unverified',
        reason: `The Host now reads ${state.enabled ? 'On' : 'Off'}.`,
      }
    }
    if (state.applied !== undefined && state.applied !== expected) {
      return {
        outcome: 'unverified',
        reason: expected
          ? 'The Host profile now stores On, but the tools are not active.'
          : 'The Host profile now stores Off, but the tools are still active.',
      }
    }
    return { outcome: 'verified', verifiedValue: expected ? 'On' : 'Off' }
  }

  /** Commit the ONE profile-wide switch through the official revision- and
   *  generation-checked settings write. The decision fences are proved AGAIN
   *  against the live observation before the port is entered; the port then
   *  carries the captured generation through its own serialized queue to the
   *  dispatch boundary. */
  const commitVisualTools = async (
    value: string,
    revision: number | undefined,
    generation: object | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const enabled = visualToolsValueOf(value)
    if (enabled === undefined) {
      return { outcome: 'not-saved', reason: `"${value}" is not a visual tools candidate` }
    }
    if (revision === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
    }
    if (generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no current authority generation this choice could be based on' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; the visual tools switch was not changed` }
    }
    const base = runner.config.visualTools.read()
    if (base === undefined) {
      return { outcome: 'not-saved', reason: 'the Host visual tools setting is unavailable; the switch was not changed' }
    }
    if (base.generation === undefined || !Object.is(base.generation, generation) || base.revision !== revision) {
      return { outcome: 'not-saved', reason: 'the Host settings authority changed since this choice was read; nothing was changed' }
    }
    let outcome: SectionMutationOutcome
    try {
      outcome = await runner.config.visualTools.setEnabled(enabled, revision, generation)
    } catch (error) {
      // The adapter contract returns a typed settlement; an unexpected throw is
      // an unattributable outcome, never a refusal derived from a later value.
      return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
    }
    switch (outcome.kind) {
      case 'accepted': return verifyCommittedVisualTools(enabled, generation)
      case 'rejected': return { outcome: 'not-saved', reason: outcome.reason }
      case 'conflict': return { outcome: 'not-saved', reason: outcome.reason }
      case 'outcome-unconfirmed': return { outcome: 'indeterminate', reason: outcome.reason }
    }
  }

  /**
   * The profile-owned Web startup preference (`pi-tui-web-preferences`). It is
   * a NEXT-Host-launch fact only: the `Host → Web UI` page never reports it as
   * the CURRENT Host's Web state, and committing it never calls the Web
   * frontend toggle. The page paints the value itself from the same read, so
   * this command owns only the writer + its authoritative re-read.
   */

  /** A candidate identity ('On'/'Off') as the Host boolean. */
  const webAutostartValueOf = (value: string): boolean | undefined =>
    value === 'On' ? true : value === 'Off' ? false : undefined

  /** The authoritative re-read of the committed PREFERENCE (never the current
   *  Web state, which this row does not own). `Verified` requires a CURRENT
   *  same-generation readback carrying the requested value; an accepted write
   *  this read cannot attribute is `unverified`. */
  const verifyCommittedWebAutostart = (expected: boolean, generation: object): SettingsWorkspaceCommitOutcome => {
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'unverified', reason: `The configuration is ${readiness}; the save could not be checked.` }
    }
    const state = runner.config.webStartupPreference.read()
    if (state === undefined || state.generation === undefined || !Object.is(state.generation, generation)) {
      return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
    }
    if (state.autoStart !== expected) {
      return {
        outcome: 'unverified',
        reason: `The Host now reads ${state.autoStart ? 'On' : 'Off'}.`,
      }
    }
    return { outcome: 'verified' }
  }

  /** Commit the next-launch preference through the official revision- and
   *  generation-checked settings write. It never touches the current Host's
   *  Web frontend. */
  const commitWebAutostart = async (
    value: string,
    revision: number | undefined,
    generation: object | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const autoStart = webAutostartValueOf(value)
    if (autoStart === undefined) {
      return { outcome: 'not-saved', reason: `"${value}" is not a Web startup preference candidate` }
    }
    if (revision === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
    }
    if (generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no current authority generation this choice could be based on' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; the Web startup preference was not changed` }
    }
    const base = runner.config.webStartupPreference.read()
    if (base === undefined) {
      return { outcome: 'not-saved', reason: 'the Host Web startup preference is unavailable; nothing was changed' }
    }
    if (base.generation === undefined || !Object.is(base.generation, generation) || base.revision !== revision) {
      return { outcome: 'not-saved', reason: 'the Host settings authority changed since this choice was read; nothing was changed' }
    }
    let outcome: SectionMutationOutcome
    try {
      outcome = await runner.config.webStartupPreference.setAutoStart(autoStart, revision, generation)
    } catch (error) {
      return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
    }
    switch (outcome.kind) {
      case 'accepted': return verifyCommittedWebAutostart(autoStart, generation)
      case 'rejected': return { outcome: 'not-saved', reason: outcome.reason }
      case 'conflict': return { outcome: 'not-saved', reason: outcome.reason }
      case 'outcome-unconfirmed': return { outcome: 'indeterminate', reason: outcome.reason }
    }
  }

  /** Commit the next-start network preference through the official
   *  revision- and generation-checked `setNetwork` write. It never migrates
   *  the running Host listener and never treats an accepted reply as a save
   *  before the authoritative same-authority reread agrees. */
  const commitRemoteAccessNetworkPreference = (
    update: RemoteNetworkPreferenceUpdate,
    revision: number,
    generation: object,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const webStartupPreference = runner.config.webStartupPreference
    const setNetwork = webStartupPreference.setNetwork
    return commitRemoteAccessNetwork({
      configReadiness: () => runner.config.configReadiness(),
      readPreference: () => webStartupPreference.read(),
      // The real RemoteWebStartupPreferenceConfig reads `this.mirror` inside
      // its prototype setNetwork: a bare method extraction loses `this` and
      // turns every real Save into an indeterminate failure. Keep the receiver
      // and preserve the older-Host undefined writer branch.
      setNetwork: setNetwork === undefined
        ? undefined
        : (next, expectedRevision, expectedGeneration) =>
            setNetwork.call(webStartupPreference, next, expectedRevision, expectedGeneration),
      update,
      expectedRevision: revision,
      expectedGeneration: generation,
    })
  }

  /** The ONE General `Session log upload` row: the official
   *  `session-log-deepseek.enabled` contributor. `Reset` is a real third
   *  candidate (official `unset` + Host readback), not a hidden toggle. */
  const sessionLogUploadRowOf = (
    read: SectionRead<SessionLogUpload>,
    readiness: 'ready' | 'stale' | 'unavailable',
  ): SettingsWorkspaceRow[] => {
    // No official namespace = no row at all: an absent contributor is never
    // presented as a default-off switch.
    if (read.kind === 'unavailable') return []
    const ready = read.kind === 'ready'
    const editable = ready && readiness === 'ready'
    const value = ready ? read.effective.enabled ? 'On' : 'Off' : 'Current unknown'
    return [{
      id: 'session-log-upload',
      category: 'general',
      label: 'Session log upload',
      summary: value,
      ...(ready ? { value } : {}),
      scope: 'DSH Host profile · official DeepSeek API requests',
      freshness: ready && readiness === 'ready' ? 'ready' : ready ? 'last-known' : 'last-known',
      description: 'Send session log data with requests to the official DeepSeek API. '
        + 'Session data can include conversation content. This is the official session-log-deepseek contributor: '
        + 'it uploads the not-yet-accepted session-log suffix only when the official Host conditions are met. '
        + 'Turning it Off stops future contributions; it does not retract data already sent. '
        + 'Reset sends the official unset and then shows whatever current value the Host reads back — which may be On again. '
        + 'Whether data is really contributed is decided only by the current official Host descriptor.',
      edit: {
        field: 'session-log-upload',
        primary: 'persisted',
        // The L2 confirmation flow paints this risk as a scrollable fact and
        // requires it to have been fully read before Confirm settles.
        confirmationWarning: 'Risk: May send chat content to DeepSeek API',
        // Only a definite refusal may offer a manual Retry; a lost ACK or a
        // mismatched readback must not be blindly replayed.
        retryOnlyWhenDefinite: true,
        ...(ready ? { revision: read.revision, generation: read.generation } : {}),
        options: editable
          ? [
              { value: 'On', label: 'On', available: true, current: read.effective.enabled },
              { value: 'Off', label: 'Off', available: true, current: !read.effective.enabled },
              // The official unset is always a legitimate intent while the
              // current Host serves the section; it may read back On.
              { value: 'Reset', label: 'Reset', available: true, current: false },
            ]
          : [],
        runtime: 'Applies to future requests that meet the official contribution conditions; already-sent data is not retracted',
        persisted: ready
          ? `${read.effective.enabled ? 'On' : 'Off'} · ${read.overridden.enabled ? 'Differs from base' : 'Matches base'}${read.effective.enabled ? ' · may upload conversation content' : ''}`
          : 'Current unknown',
      },
    }]
  }

  /** Commit the ONE official `session-log-deepseek.enabled` field. The write is
   *  the caller's exact revision and Host generation; Reset is the official
   *  field `unset`, and the verdict comes from a fresh current readback. */
  const commitSessionLogUpload = async (
    value: string,
    revision: number | undefined,
    generation: object | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const patch = value === 'Reset'
      ? { enabled: { kind: 'reset' as const } }
      : value === 'On'
        ? { enabled: { kind: 'set' as const, value: true } }
        : value === 'Off'
          ? { enabled: { kind: 'set' as const, value: false } }
          : undefined
    if (patch === undefined) {
      return { outcome: 'not-saved', reason: `"${value}" is not a Session log upload candidate` }
    }
    if (revision === undefined || generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
    }
    if (runner.config.configReadiness() !== 'ready') {
      return { outcome: 'not-saved', reason: 'the Host settings are not current; the session log upload setting was not changed' }
    }
    const base = runner.config.sessionLogUpload.read()
    if (base.kind !== 'ready') {
      return { outcome: 'not-saved', reason: 'the Host session log upload setting is unavailable; nothing was changed' }
    }
    if (base.revision !== revision || base.generation !== generation) {
      return { outcome: 'not-saved', reason: 'the Host settings changed since this choice was read; refresh to review' }
    }
    let outcome: SectionMutationOutcome
    try {
      outcome = await runner.config.sessionLogUpload.mutate(patch, revision, generation)
    } catch (error) {
      return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
    }
    if (outcome.kind === 'conflict') {
      return { outcome: 'not-saved', reason: `${outcome.reason}; refresh to review` }
    }
    if (outcome.kind === 'rejected') {
      return { outcome: 'not-saved', reason: outcome.reason }
    }
    if (outcome.kind === 'outcome-unconfirmed') {
      return { outcome: 'indeterminate', reason: outcome.reason }
    }
    const readback = runner.config.configReadiness() === 'ready'
      ? runner.config.sessionLogUpload.read()
      : undefined
    if (readback === undefined || readback.kind !== 'ready' || readback.generation !== generation) {
      return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
    }
    // Reset is verified by the accepted official unset + current readback; the
    // effective value may be On again and the USER field may stay materialized.
    if (value === 'Reset') {
      return { outcome: 'verified', verifiedValue: readback.effective.enabled ? 'On' : 'Off' }
    }
    const expected = value === 'On'
    if (readback.effective.enabled !== expected) {
      // An accepted official write whose fresh readback differs cannot be
      // called a refusal: another writer may have overwritten it after the
      // commit. It is an unverified accepted settlement, not "Not saved".
      return {
        outcome: 'unverified',
        reason: `The Host now reads ${readback.effective.enabled ? 'On' : 'Off'}; another writer may have changed it.`,
      }
    }
    return { outcome: 'verified', verifiedValue: expected ? 'On' : 'Off' }
  }

  /** The official `action-cards.enabled` row in Conversation. An absent
   * namespace hides the row; only a ready Host section is editable. */
  const actionCardsRowOf = (
    read: SectionRead<ActionCardsConfig>,
    readiness: 'ready' | 'stale' | 'unavailable',
  ): SettingsWorkspaceRow[] => {
    if (read.kind === 'unavailable') return []
    const ready = read.kind === 'ready'
    const editable = ready && readiness === 'ready'
    const value = ready ? (read.effective.enabled ? 'On' : 'Off') : 'Current unknown'
    return [{
      id: 'action-cards',
      category: 'conversation',
      label: 'Action cards',
      summary: value,
      ...(ready ? { value } : {}),
      scope: 'DSH Host profile · action-cards',
      freshness: ready && readiness === 'ready' ? 'ready' : 'last-known',
      description: 'Show optional Action Cards below answers and report your choices back to the conversation. '
        + 'Off stops listing and loading the recommendation skills; existing cards remain visible and dismissible. '
        + 'This is the official action-cards Host switch.',
      edit: {
        field: 'action-cards',
        primary: 'persisted',
        retryOnlyWhenDefinite: true,
        ...(ready ? { revision: read.revision, generation: read.generation } : {}),
        options: editable
          ? [
              { value: 'On', label: 'On', available: true, current: read.effective.enabled },
              { value: 'Off', label: 'Off', available: true, current: !read.effective.enabled },
            ]
          : [],
        runtime: 'Applies to future recommendation skills; existing cards remain visible',
        persisted: ready
          ? `${read.effective.enabled ? 'On' : 'Off'} · ${read.overridden.enabled ? 'Differs from base' : 'Matches base'}`
          : 'Current unknown',
      },
    }]
  }

  /** Commit `action-cards.enabled` at the exact revision/generation and verify
   * a same-generation authoritative readback before reporting Saved. */
  const commitActionCards = async (
    value: string,
    revision: number | undefined,
    generation: object | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    if (value !== 'On' && value !== 'Off') {
      return { outcome: 'not-saved', reason: `"${value}" is not an Action cards candidate` }
    }
    if (revision === undefined || generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
    }
    if (runner.config.configReadiness() !== 'ready') {
      return { outcome: 'not-saved', reason: 'the Host settings are not current; the Action cards setting was not changed' }
    }
    const base = runner.config.actionCards.read()
    if (base.kind !== 'ready') {
      return { outcome: 'not-saved', reason: 'the Host Action cards setting is unavailable; nothing was changed' }
    }
    if (base.revision !== revision || !Object.is(base.generation, generation)) {
      return { outcome: 'not-saved', reason: 'the Host settings changed since this choice was read; refresh to review' }
    }
    let outcome: SectionMutationOutcome
    try {
      outcome = await runner.config.actionCards.setEnabled(value === 'On', revision, generation)
    } catch (error) {
      return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
    }
    if (outcome.kind === 'conflict') {
      return { outcome: 'not-saved', reason: `${outcome.reason}; refresh to review` }
    }
    if (outcome.kind === 'rejected') {
      return { outcome: 'not-saved', reason: outcome.reason }
    }
    if (outcome.kind === 'outcome-unconfirmed') {
      return { outcome: 'indeterminate', reason: outcome.reason }
    }
    const readback = runner.config.configReadiness() === 'ready'
      ? runner.config.actionCards.read()
      : undefined
    if (readback === undefined || readback.kind !== 'ready' || !Object.is(readback.generation, generation)) {
      return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
    }
    const expected = value === 'On'
    if (readback.effective.enabled !== expected) {
      return {
        outcome: 'unverified',
        reason: `The Host now reads ${readback.effective.enabled ? 'On' : 'Off'}; another writer may have changed it.`,
      }
    }
    return { outcome: 'verified', verifiedValue: value }
  }

  /** The official `agent-team.defaultEnabled` row in Agent. An absent
   * namespace hides the row; only a ready Host section is editable. */
  const agentTeamDefaultRowOf = (
    read: SectionRead<AgentTeamDefault>,
    readiness: 'ready' | 'stale' | 'unavailable',
  ): SettingsWorkspaceRow[] => {
    if (read.kind === 'unavailable') return []
    const ready = read.kind === 'ready'
    const editable = ready && readiness === 'ready'
    const value = ready ? (read.effective.defaultEnabled ? 'On' : 'Off') : 'Current unknown'
    return [{
      id: 'agent-team-default',
      category: 'agent',
      label: 'Default Team mode',
      summary: value,
      ...(ready ? { value } : {}),
      scope: 'DSH Host profile · agent-team',
      freshness: ready && readiness === 'ready' ? 'ready' : 'last-known',
      description: 'Enable Agent Team mode by default for newly created root Sessions. '
        + 'Existing and resumed Sessions keep their own mode. '
        + 'Changing Team mode in /model also updates this default.',
      edit: {
        field: 'agent-team-default',
        primary: 'persisted',
        retryOnlyWhenDefinite: true,
        ...(ready ? { revision: read.revision, generation: read.generation } : {}),
        options: editable
          ? [
              { value: 'On', label: 'On', available: true, current: read.effective.defaultEnabled },
              { value: 'Off', label: 'Off', available: true, current: !read.effective.defaultEnabled },
            ]
          : [],
        runtime: 'Applies to newly created root Sessions; existing and resumed Sessions are unchanged',
        persisted: ready
          ? `${read.effective.defaultEnabled ? 'On' : 'Off'} · ${read.overridden.defaultEnabled ? 'Differs from base' : 'Matches base'}`
          : 'Current unknown',
      },
    }]
  }

  /** The official auxiliary-model shared default row in Agent. An absent
   *  `auxiliary-model` namespace hides the row; the whole Detail tenant follows
   *  the same optional factory proof. */
  const auxiliaryModelsRowOf = (
    read: SectionRead<AuxiliaryDefaultPreference>,
    readiness: 'ready' | 'stale' | 'unavailable',
  ): SettingsWorkspaceRow[] => {
    if (read.kind === 'unavailable') return []
    const ready = read.kind === 'ready'
    const model = ready
      ? read.effective.model === 'automatic' ? 'Automatic' : `${read.effective.model.provider}/${read.effective.model.model}`
      : 'Current unknown'
    const summary = ready && read.effective.reasoningEffort !== undefined
      ? `${model} · ${read.effective.reasoningEffort}`
      : model
    return [{
      id: 'auxiliary-models',
      category: 'agent',
      label: 'Auxiliary models',
      summary,
      scope: 'DSH Host profile · auxiliary-model',
      freshness: ready && readiness === 'ready' ? 'ready' : ready ? 'last-known' : 'read-error',
      description: 'Configure the shared auxiliary model and the model each active auxiliary task uses. '
        + 'A model change clears that row\'s reasoning effort.',
      specialist: 'auxiliary-models',
    }]
  }

  /** Commit `agent-team.defaultEnabled` at the exact revision/generation and
   * verify a same-generation authoritative readback before reporting Saved. */
  const commitAgentTeamDefault = async (
    value: string,
    revision: number | undefined,
    generation: object | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const teamDefault = runner.config.teamDefault
    if (teamDefault === undefined) {
      return { outcome: 'not-saved', reason: 'the Host Default Team mode setting is unavailable; nothing was changed' }
    }
    if (value !== 'On' && value !== 'Off') {
      return { outcome: 'not-saved', reason: `"${value}" is not a Default Team mode candidate` }
    }
    if (revision === undefined || generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host setting exposed no revision this choice could be based on' }
    }
    if (runner.config.configReadiness() !== 'ready') {
      return { outcome: 'not-saved', reason: 'the Host settings are not current; the Default Team mode setting was not changed' }
    }
    const base = teamDefault.read()
    if (base.kind !== 'ready') {
      return { outcome: 'not-saved', reason: 'the Host Default Team mode setting is unavailable; nothing was changed' }
    }
    if (base.revision !== revision || !Object.is(base.generation, generation)) {
      return { outcome: 'not-saved', reason: 'the Host settings changed since this choice was read; refresh to review' }
    }
    let outcome: SectionMutationOutcome
    try {
      outcome = await teamDefault.setDefaultEnabled(value === 'On', revision, generation)
    } catch (error) {
      return { outcome: 'indeterminate', reason: safeErrorMessage(error) }
    }
    if (outcome.kind === 'conflict') {
      return { outcome: 'not-saved', reason: `${outcome.reason}; refresh to review` }
    }
    if (outcome.kind === 'rejected') {
      return { outcome: 'not-saved', reason: outcome.reason }
    }
    if (outcome.kind === 'outcome-unconfirmed') {
      return { outcome: 'indeterminate', reason: outcome.reason }
    }
    const readback = runner.config.configReadiness() === 'ready' ? teamDefault.read() : undefined
    if (readback === undefined || readback.kind !== 'ready' || !Object.is(readback.generation, generation)) {
      return { outcome: 'unverified', reason: 'Could not check the original Host after saving.' }
    }
    const expected = value === 'On'
    if (readback.effective.defaultEnabled !== expected) {
      return {
        outcome: 'unverified',
        reason: `The Host now reads ${readback.effective.defaultEnabled ? 'On' : 'Off'}; another writer may have changed it.`,
      }
    }
    return { outcome: 'verified', verifiedValue: value }
  }

  /** The TUI-settings-document writers. Deliberately NARROWER than
   *  {@link SettingsWorkspaceWritableField}: the Host visual-tools switch and
   *  the two runtime-only disclosure fields have no document field at all, so
   *  they can never reach a document writer. */
  type TuiSettingsField =
    | 'theme' | 'display-preset' | 'icon-style' | 'progress-updates' | 'response-style'
    | 'busy-enter' | 'git-attribution'
    | 'home-end-keys' | 'fullscreen' | 'wheel-scroll-lines'
    | 'notification-mode' | 'notification-method' | 'terminal-progress'
    | 'local-shell-sandbox'
    | 'footer-mode'
    | 'companion-open-mode' | 'companion-host' | 'companion-min-columns'
    | 'companion-split-percent' | 'companion-disabled-panels'

  /**
   * The STORED value of one document field, read exactly as the document holds
   * it, plus the comparison the authority's re-read must perform. An exhaustive
   * switch keeps every field mapped to its OWN document key: no binary
   * default can silently attribute a new field to another field's value.
   */
  const readDocumentField = (doc: TuiSettingsDoc, field: TuiSettingsField): string | undefined => {
    switch (field) {
      case 'theme': return normalizePersistedTheme(doc.theme)
      case 'display-preset': return doc.displayPreset
      case 'icon-style': return doc.iconStyle
      case 'progress-updates': return doc.progressUpdates
      case 'response-style': return doc.responseStyle
      case 'busy-enter': return doc.busyEnter
      case 'git-attribution': return doc.gitAttribution
      case 'home-end-keys': return doc.homeEndKeys
      case 'fullscreen': return doc.fullscreen
      case 'wheel-scroll-lines': return doc.wheelScrollLines
      case 'notification-mode': return doc.notificationMode
      case 'notification-method': return doc.notificationMethod
      case 'terminal-progress': return doc.terminalProgress
      case 'local-shell-sandbox': return doc.localShellSandbox
      case 'footer-mode': return doc.footer
      case 'companion-open-mode': return doc.companionOpenMode
      case 'companion-host': return doc.companionHost
      case 'companion-min-columns': return doc.companionMinColumns
      case 'companion-split-percent': return doc.companionSplitPercent
      case 'companion-disabled-panels': return doc.companionDisabledPanels ?? ''
      default: {
        // Exhaustiveness fence: a new TuiSettingsField must add its own
        // document mapping here instead of inheriting another field's value.
        const unreachable: never = field
        throw new Error(`unmapped TUI settings field ${String(unreachable)}`)
      }
    }
  }

  /** The persisted value of one writable field, or undefined when unreadable. */
  const persistedValueOf = (field: TuiSettingsField): string | undefined => {
    const settings = runner.tuiSettings
    if (settings === undefined) return undefined
    let doc: TuiSettingsDoc
    try {
      doc = settings.get()
    } catch {
      return undefined
    }
    return readDocumentField(doc, field)
  }

  /** The structured authoritative readback of ONE committed field. */
  type CommittedReadback =
    | { readonly kind: 'agrees' }
    | { readonly kind: 'differs'; readonly actual: string | undefined }
    | { readonly kind: 'unavailable'; readonly reason: string }

  /**
   * Phase 3B / B2-B (extended by C2-R1): the authoritative re-read of ONE
   * committed TUI-document field. `expected` is the value the authority must
   * return for the commit to count as verified; a non-`ready` backend, an
   * unreadable document or a different value is EXPLICIT (never silently
   * reported as saved). A theme value is compared after the canonical
   * normalization (a legacy `custom:X` document still means `file:X`); every
   * other field is compared against the RAW value its own document key holds.
   */
  const readCommittedField = (field: TuiSettingsField, expected: string): CommittedReadback => {
    const settings = runner.tuiSettings
    if (settings === undefined) {
      return { kind: 'unavailable', reason: 'no authoritative TUI settings document is readable' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { kind: 'unavailable', reason: `the configuration is ${readiness}; the persisted value could not be re-read` }
    }
    let doc: TuiSettingsDoc
    try {
      doc = settings.get()
    } catch (error) {
      return { kind: 'unavailable', reason: `the persisted value could not be re-read: ${safeErrorMessage(error)}` }
    }
    const actual = readDocumentField(doc, field)
    return actual === expected ? { kind: 'agrees' } : { kind: 'differs', actual }
  }

  const verifyCommittedField = (
    field: TuiSettingsField,
    expected: string,
  ): SettingsWorkspaceCommitOutcome => {
    const readback = readCommittedField(field, expected)
    if (readback.kind === 'agrees') return { outcome: 'verified' }
    if (readback.kind === 'unavailable') {
      // The write RETURNED SUCCESS and the authority cannot be re-read: accepted,
      // unverified (the plan's `Commit accepted · verification unavailable`).
      return { outcome: 'unverified', reason: readback.reason }
    }
    // The write returned success and the authority READABLY disagrees: state
    // that the current document value does not match without claiming the
    // accepted mutation was refused or rolling back Client-local apply-first.
    return {
      outcome: 'unverified',
      reason: `the write reported success, but the authoritative document currently reads ${readback.actual === undefined || readback.actual === '' ? 'no value' : readback.actual}`,
    }
  }

  /**
   * Classify a replace() rejection using causal write-path facts (P13):
   * - proven not-dispatched locally (`settings/write-not-dispatched`) or proven
   *   pre-mutation Host refusal (`settings/conflict`, Gateway pre-invocation
   *   codes) -> `not-saved`;
   * - any other dispatched failure -> `indeterminate` (Outcome unknown),
   *   regardless of whether a subsequent readback happens to match the base
   *   value (ABA concurrent writes can return the document to base after this
   *   request actually committed).
   */
  const classifyRejectedWrite = (
    field: TuiSettingsField,
    expected: string,
    error: unknown,
    prefix: string,
  ): SettingsWorkspaceCommitOutcome => {
    const failureReason = safeErrorMessage(error)
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
    if (
      code === SETTINGS_WRITE_NOT_DISPATCHED_CODE
      || code === 'settings/conflict'
      || (typeof code === 'string' && GATEWAY_PRE_INVOCATION_CODES.has(code))
    ) {
      return { outcome: 'not-saved', reason: `${prefix}${failureReason}` }
    }
    const readback = readCommittedField(field, expected)
    if (readback.kind === 'agrees') {
      return {
        outcome: 'indeterminate',
        reason: `${prefix}${failureReason}; the authority currently reads ${expected}, so this request's outcome cannot be confirmed`,
      }
    }
    if (readback.kind === 'differs') {
      return {
        outcome: 'indeterminate',
        reason: `${prefix}${failureReason}; the authority currently reads ${readback.actual === undefined || readback.actual === '' ? 'no value' : readback.actual}, so this request's outcome cannot be confirmed`,
      }
    }
    return { outcome: 'indeterminate', reason: `${prefix}${failureReason}; ${readback.reason}` }
  }

  /**
   * Phase 3B / B2-B (extended by C2-R1): commit ONE writable Settings-workspace
   * field. The runtime fact applies through its EXISTING owner first (the
   * established apply-first policy), then the persistence commits through the
   * SAME whole-document serialization + USER-custom-item preservation guard every
   * other settings writer uses, and finally the value is re-read from the
   * authority: only a completed write whose re-read agrees is `verified`.
   *
   * The dispatch is an EXHAUSTIVE switch over
   * {@link SettingsWorkspaceWritableField}: every field reaches its own writer
   * or the type system refuses the change. There is deliberately no runtime
   * default — a new field can never inherit another field's writer.
   *
   * The Display preset deliberately does NOT go through the runner's
   * `setDisplayPreset` (which would dispatch a SECOND detached best-effort
   * write): it applies the runtime fact through the same `TuiApp` DisplayState
   * owner the `/display`/`/focus` commands use and persists exactly once here.
   */
  const commitSettingsWorkspaceField = async (
    request: SettingsWorkspaceCommitRequest,
    approvalScope: import('../../app/session/scope.ts').LiveSessionScope | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const outcome = await ((): Promise<SettingsWorkspaceCommitOutcome> => {
      // C2-R6: a dynamic extension row has its OWN runtime authority (the
      // in-process extension settings registry) — never the TUI document, a
      // Host profile section or the shared document serialization queue. The
      // prefix check runs FIRST so the exhaustive static switch below stays a
      // closed literal union.
      if (request.field.startsWith('ext-setting:')) {
        // R8-E PR-4: the REGISTRATION MODE selects the writer. A persisted
        // record's only writer is the official Host per-package Config CAS;
        // the legacy runtime-only branch below is untouched.
        const id = request.field.slice('ext-setting:'.length)
        const record = runner.extensions?.settings.rows().find(candidate => candidate.id === id)
        if (record?.mode === 'persisted') return commitPersistedExtensionSetting(request, record)
        return commitExtensionSetting(request)
      }
      const field = request.field as Exclude<SettingsWorkspaceWritableField, `ext-setting:${string}`>
      switch (field) {
        case 'visual-tools': return commitVisualTools(request.value, request.revision, request.generation)
        case 'web-autostart': return commitWebAutostart(request.value, request.revision, request.generation)
        case 'session-log-upload': return commitSessionLogUpload(request.value, request.revision, request.generation)
        case 'action-cards': return commitActionCards(request.value, request.revision, request.generation)
        case 'agent-team-default': return commitAgentTeamDefault(request.value, request.revision, request.generation)
        case 'acp-autostart': return commitAcpAutostart(request.value, request.revision, request.generation)
        case 'display-preset': return commitDisplayPreset(request.value)
        case 'theme': return commitTheme(request.value)
        case 'icon-style': return commitIconStyle(request.value)
        case 'expand': return Promise.resolve(commitTranscriptDetail(request.value))
        case 'thinking': return Promise.resolve(commitThinkingDetail(request.value))
        case 'progress-updates': return commitProgressUpdates(request.value)
        case 'response-style': return commitResponseStyle(request.value)
        case 'busy-enter': return commitBusyEnter(request.value)
        case 'git-attribution': return commitGitAttribution(request.value)
        case 'home-end-keys': return commitHomeEndKeys(request.value)
        case 'fullscreen': return commitFullscreen(request.value)
        case 'wheel-scroll-lines': return commitWheelScrollLines(request.value)
        case 'notification-mode': return commitNotificationMode(request.value)
        case 'notification-method': return commitNotificationMethod(request.value)
        case 'terminal-progress': return commitTerminalProgress(request.value)
        case 'approval': return commitApproval(request.value, approvalScope)
        case 'default-permission': return commitDefaultPermission(request.value)
        case 'local-shell-sandbox': return commitLocalShellSandbox(request.value)
        case 'footer-mode': return commitFooterMode(request.value)
        default: {
          // Exhaustiveness fence: a new writable field must name its writer
          // here instead of falling into another field's branch.
          const unreachable: never = field
          throw new Error(`unmapped settings workspace field ${String(unreachable)}`)
        }
      }
    })()
    if (outcome.outcome !== 'verified') {
      // The write OWNER records the real failure/uncertainty: the workspace's
      // settlement is deliberately dropped once its screen lease is gone, and a
      // dispatched write must stay diagnosable either way (§3/§5.5 — never a
      // silently lost failure). The value is a theme/display name, a disclosure
      // level or a switch candidate, never a secret.
      runner.diag.warn('settings write', {
        field: request.field,
        value: request.value,
        outcome: outcome.outcome,
        ...outcome.reason === undefined ? {} : { reason: outcome.reason },
      })
    }
    return outcome
  }

  /**
   * C2-R6: commit ONE dynamic extension setting through the extension settings
   * registry. This writer is deliberately separate from every static one: it
   * never touches the TUI settings document, a Host profile section, the
   * document serialization queue or an optimistic UI value.
   *
   * The REGISTRATION identity is the fence. The request carries the immutable
   * token it was confirmed for, and the registry compares it BEFORE running the
   * plugin's callback, so a same-id HMR replacement can never receive an old
   * confirmation. The health REF is captured at invocation start from the same
   * preflighted record (`{slot:'setting', id, owner}`), so a rejection lands
   * only on the INVOKING owner and an unload/replacement is `gone` without any
   * health report. An accepted apply is re-read from the registry: only an
   * equal LIVE value is `Verified` — this is a runtime readback, never the TUI
   * document's persisted verification.
   */
  const commitExtensionSetting = async (
    request: SettingsWorkspaceCommitRequest,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const id = request.field.slice('ext-setting:'.length)
    const token = request.registrationToken
    if (token === undefined || !Number.isInteger(token)) {
      return { outcome: 'not-saved', reason: 'the extension setting registration identity is missing' }
    }
    const registry = runner.extensions?.settings
    if (registry === undefined) {
      return { outcome: 'not-saved', reason: 'the extension settings registry is not available' }
    }
    const record = registry.rows().find(candidate => candidate.id === id)
    if (record === undefined || record.registrationToken !== token) {
      return { outcome: 'not-saved', reason: 'The extension setting was unloaded or replaced' }
    }
    if (!record.values.includes(request.value)) {
      return { outcome: 'not-saved', reason: 'the requested value is not one of the extension setting\'s registered values' }
    }
    // The REF protocol: this apply speaks for the preflighted record's owner.
    // A replaced registration was already refused by the token check above, so
    // the ref can never name another owner's contribution.
    const healthRef = { slot: 'setting', id, owner: record.owner }
    const outcome = await registry.applyDetailed(id, request.value, token)
    if (outcome === 'rejected') {
      recordExtensionError?.(healthRef, new Error('setting rejected'))
      return { outcome: 'not-saved', reason: 'The extension rejected the change' }
    }
    if (outcome === 'stale') {
      // A newer apply superseded this one: the plugin never refused it, so no
      // health record, no revert and no failure notification may be minted.
      return { outcome: 'not-saved', reason: 'Superseded by a newer extension setting change' }
    }
    if (outcome === 'gone') {
      return { outcome: 'not-saved', reason: 'The extension setting was unloaded or replaced' }
    }
    // `accepted`: the LIVE registry is the authority. Re-read the SAME
    // registration; a different current value means a newer change won, which
    // this request cannot claim as verified.
    const applied = registry.rows().find(candidate => candidate.id === id && candidate.registrationToken === token)
    if (applied === undefined) {
      return { outcome: 'not-saved', reason: 'The extension setting was unloaded or replaced' }
    }
    if (applied.currentValue !== request.value) {
      return {
        outcome: 'indeterminate',
        reason: `the extension settings registry now reads ${applied.currentValue === '' ? 'an empty value' : applied.currentValue}`,
      }
    }
    clearExtensionError?.(healthRef)
    return { outcome: 'verified' }
  }

  /**
   * R8-E PR-4: commit ONE persisted extension setting through the official
   * Host per-package Config CAS. The admission is re-proven immediately before
   * dispatch (live registration token, exact owner->Loader entry->ACTIVE
   * package, Host revision/generation fence). A verified Host save then asks
   * the CURRENT Client's existing mount-owner reconcile for a precise Config
   * re-read; that Client apply step is independent — its failure never
   * downgrades the Host-verified save.
   */
  const commitPersistedExtensionSetting = async (
    request: SettingsWorkspaceCommitRequest,
    record: PersistedSettingRecord,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    const token = request.registrationToken
    if (token === undefined || !Number.isInteger(token) || record.registrationToken !== token) {
      return { outcome: 'not-saved', reason: 'The extension setting was unloaded or replaced' }
    }
    if (record.persisted === undefined) {
      return { outcome: 'not-saved', reason: 'not a persisted extension setting' }
    }
    if (request.revision === undefined || request.generation === undefined) {
      return { outcome: 'not-saved', reason: 'the Host Config fence is missing; refresh and review' }
    }
    const resolution = resolvePersistedSettingOwner(
      record,
      runner.extensions?.ownerEntryIds?.() ?? new Map(),
      runner.extensions?.clientObservations?.() ?? [],
    )
    if (resolution.kind === 'unavailable') {
      return { outcome: 'not-saved', reason: resolution.reason }
    }
    const outcome: PersistedSettingCommitOutcome = await commitPersistedSetting(
      record,
      {
        packageName: resolution.packageName,
        entryId: resolution.entryId,
        registrationToken: resolution.registrationToken,
      },
      request.value,
      runner.config.extensionConfigs,
      request.revision,
      request.generation,
    )
    if (outcome.outcome === 'verified') {
      try {
        runner.extensions?.refreshClientExtensions?.()
      } catch (error) {
        runner.diag.warn('persisted setting: Client apply refresh failed', {
          packageName: resolution.packageName,
          error: safeErrorMessage(error),
        })
      }
    }
    return outcome
  }

  /**
   * C2-R1: the runtime-only disclosure commits (`expand` / `thinking`). They
   * touch the SAME `TuiApp` state owners the Ctrl+O / Alt+T hotkeys use, read the
   * value back synchronously and never reach a settings document or a Host port:
   * there is no persisted field behind them, so no write may be claimed.
   */
  const commitTranscriptDetail = (value: string): SettingsWorkspaceCommitOutcome => {
    if (!isCandidateOf(value, DISCLOSURE_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a transcript detail candidate` }
    }
    app.setTranscriptDetailExpanded(value === 'expanded')
    return app.isTranscriptDetailExpanded() === (value === 'expanded')
      ? { outcome: 'verified' }
      : { outcome: 'not-saved', reason: 'the live TUI state did not adopt the requested value' }
  }

  const commitThinkingDetail = (value: string): SettingsWorkspaceCommitOutcome => {
    if (!isCandidateOf(value, DISCLOSURE_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a thinking detail candidate` }
    }
    app.setThinkingExpanded(value === 'expanded')
    return app.isThinkingExpanded() === (value === 'expanded')
      ? { outcome: 'verified' }
      : { outcome: 'not-saved', reason: 'the live TUI state did not adopt the requested value' }
  }

  /**
   * C2-R1: the apply-first + persisted writers. Each one, in this exact order:
   *  1. captures the document value this request starts from (reject
   *     attribution),
   *  2. applies the live owner SYNCHRONOUSLY (never rolled back on a failed
   *     persistence — the established product contract),
   *  3. states both halves when there is no document or a non-`ready` backend,
   *  4. otherwise serializes ONE whole-document mutation that re-reads the
   *     document INSIDE the queue and preserves every other field plus the
   *     USER-owned footer definitions,
   *  5. re-reads the committed field: only a readable, equal value is `Verified`.
   * The three fields differ ONLY in their live owner and their document key.
   */
  const commitIconStyle = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, ICON_STYLE_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not an icon style candidate` }
    }
    const settings = runner.tuiSettings
    const base = persistedValueOf('icon-style')
    // The live glyph vocabulary switches immediately: the transcript, tool and
    // disclosure glyphs must not wait for disk persistence.
    app.setIconStyle(value)
    if (settings === undefined) {
      return {
        outcome: 'not-saved',
        reason: 'the icon style is applied locally, but no authoritative TUI settings document is available to store it',
      }
    }
    return commitAppliedTuiField({
      settings,
      field: 'icon-style',
      value,
      base,
      document: doc => ({ ...doc, iconStyle: value }),
      localNoun: 'the icon style',
    })
  }

  const commitProgressUpdates = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, PROGRESS_UPDATES_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a progress updates candidate` }
    }
    return commitPersistedOnlyField({
      field: 'progress-updates',
      value,
      document: doc => ({ ...doc, progressUpdates: value }),
      localNoun: 'the progress updates cadence',
    })
  }

  const commitResponseStyle = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, RESPONSE_STYLE_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a response style candidate` }
    }
    return commitPersistedOnlyField({
      field: 'response-style',
      value,
      document: doc => ({ ...doc, responseStyle: value }),
      localNoun: 'the response style',
    })
  }

  /**
   * The shared persistence half of the apply-first fields: ONE serialized
   * whole-document mutation (whose queue re-reads the live document), the
   * existing refusal classification, then the authoritative re-read. A non-ready
   * backend is refused BEFORE the write, after the runtime already applied.
   */
  const commitAppliedTuiField = async (spec: {
    readonly settings: { get(): TuiSettingsDoc; replace(doc: TuiSettingsDoc): unknown }
    readonly field: TuiSettingsField
    readonly value: string
    readonly base: string | undefined
    readonly document: (doc: TuiSettingsDoc) => TuiSettingsDoc
    readonly localNoun: string
  }): Promise<SettingsWorkspaceCommitOutcome> => {
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return {
        outcome: 'not-saved',
        reason: `${spec.localNoun} is applied locally, but the configuration is ${readiness} so it could not be stored`,
      }
    }
    try {
      await serializeTuiSettingsMutation(spec.settings, async () => {
        // Re-read INSIDE the queue: a document written by a concurrent writer
        // while this request waited must not be overwritten wholesale.
        await spec.settings.replace(
          withUserFooterCustomItems(spec.document(spec.settings.get()), runner.config),
        )
      })
    } catch (error) {
      // Never a blanket `not-saved`: the Remote adapter can commit the write and
      // still fail its post-write describe, so the outcome is attributed from a
      // fresh authoritative read exactly like the theme/display writers.
      return classifyRejectedWrite(
        spec.field,
        spec.value,
        error,
        `${spec.localNoun} is applied locally, but storing it failed: `,
      )
    }
    return verifyCommittedField(spec.field, spec.value)
  }

  /**
   * C2-R2: the shared persistence half of the two PERSIST-FIRST fields
   * (`busy-enter`, `fullscreen`). The stored document IS the authority, so —
   * unlike the apply-first helper — nothing is applied before the write: the
   * readiness/readability gate refuses BEFORE any mutation, the ONE serialized
   * whole-document mutation carries the field, and only a completed write whose
   * fresh read agrees is `Verified`. Two callers (the busy-Enter input policy
   * and the lease-safe fullscreen preference) share this exact outcome
   * taxonomy instead of growing a second one.
   */
  const commitPersistedOnlyField = async (spec: {
    readonly field: TuiSettingsField
    readonly value: string
    readonly document: (doc: TuiSettingsDoc) => TuiSettingsDoc
    readonly localNoun: string
  }): Promise<SettingsWorkspaceCommitOutcome> => {
    const settings = runner.tuiSettings
    if (settings === undefined) {
      return { outcome: 'not-saved', reason: `no authoritative TUI settings document is available to store ${spec.localNoun}` }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; ${spec.localNoun} was not stored` }
    }
    try {
      readDocumentField(settings.get(), spec.field)
    } catch (error) {
      return {
        outcome: 'not-saved',
        reason: `${spec.localNoun} was not stored: the TUI settings document could not be read (${safeErrorMessage(error)})`,
      }
    }
    try {
      await serializeTuiSettingsMutation(settings, async () => {
        // Re-read INSIDE the queue: a document written by a concurrent writer
        // while this request waited must not be overwritten wholesale.
        await settings.replace(withUserFooterCustomItems(spec.document(settings.get()), runner.config))
      })
    } catch (error) {
      return classifyRejectedWrite(
        spec.field,
        spec.value,
        error,
        `storing ${spec.localNoun} failed: `,
      )
    }
    return verifyCommittedField(spec.field, spec.value)
  }

  const commitCompanionField = async (
    field: CompanionPaneField,
    value: string,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    switch (field) {
      case 'companion-open-mode':
        if (!isCandidateOf(value, COMPANION_OPEN_MODES)) {
          return { outcome: 'not-saved', reason: `"${value}" is not a companion open mode candidate` }
        }
        return commitPersistedOnlyField({
          field: 'companion-open-mode',
          value,
          document: doc => ({ ...doc, companionOpenMode: value }),
          localNoun: 'the companion open mode',
        })
      case 'companion-host':
        if (!isCandidateOf(value, COMPANION_HOST_SETTINGS)) {
          return { outcome: 'not-saved', reason: `"${value}" is not a companion pane host candidate` }
        }
        return commitPersistedOnlyField({
          field: 'companion-host',
          value,
          document: doc => ({ ...doc, companionHost: value }),
          localNoun: 'the companion pane host',
        })
      case 'companion-min-columns':
      case 'companion-split-percent': {
        const min = field === 'companion-min-columns' ? 80 : 25
        const max = field === 'companion-min-columns' ? 300 : 65
        const trimmed = value.trim()
        const number = Number(trimmed)
        if (!/^\d+$/u.test(trimmed) || !Number.isInteger(number) || number < min || number > max) {
          return { outcome: 'not-saved', reason: `"${value}" is outside the companion setting range (${min} to ${max})` }
        }
        const canonical = String(number)
        return commitPersistedOnlyField({
          field,
          value: canonical,
          document: doc => field === 'companion-min-columns'
            ? { ...doc, companionMinColumns: canonical }
            : { ...doc, companionSplitPercent: canonical },
          localNoun: field === 'companion-min-columns' ? 'the companion minimum columns' : 'the companion split width',
        })
      }
      case 'companion-disabled-panels': {
        let canonical: string
        try {
          canonical = serializeDisabledPanels(value.split(','))
        } catch (error) {
          return { outcome: 'not-saved', reason: safeErrorMessage(error) }
        }
        return commitPersistedOnlyField({
          field: 'companion-disabled-panels',
          value: canonical,
          document: doc => ({ ...doc, companionDisabledPanels: canonical }),
          localNoun: 'the companion panel overrides',
        })
      }
    }
  }

  /**
   * C2-R2: the six apply-first writers. Each one, in this exact order:
   *  1. strict candidate membership (a parser's default is normalization, never
   *     validation) and the base document value the request starts from,
   *  2. the ONE live owner applies SYNCHRONOUSLY (never rolled back later),
   *  3. the pending row's runtime fact is re-read through the app's own push,
   *  4. the shared persistence half writes ONE whole document and re-reads it.
   * They differ ONLY in their live owner and their document key.
   */
  const commitGitAttribution = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, GIT_ATTRIBUTION_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a Git attribution candidate` }
    }
    return commitPersistedOnlyField({
      field: 'git-attribution',
      value,
      document: doc => ({ ...doc, gitAttribution: value }),
      localNoun: 'the Git attribution guidance',
    })
  }

  const commitHomeEndKeys = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, HOME_END_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a Home/End keys candidate` }
    }
    const settings = runner.tuiSettings
    const base = persistedValueOf('home-end-keys')
    // The ONE keymap owner: the preset rewrites only the two viewport chords,
    // so every other binding survives.
    app.setHomeEndMode(value)
    app.refreshSettingsWorkspaceRuntimeFacts()
    if (settings === undefined) {
      return {
        outcome: 'not-saved',
        reason: 'the Home/End keys preset is applied locally, but no authoritative TUI settings document is available to store it',
      }
    }
    return commitAppliedTuiField({
      settings,
      field: 'home-end-keys',
      value,
      base,
      document: doc => ({ ...doc, homeEndKeys: value }),
      localNoun: 'the Home/End keys preset',
    })
  }

  const commitWheelScrollLines = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, WHEEL_SCROLL_LINE_VALUES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a mouse wheel lines candidate` }
    }
    const settings = runner.tuiSettings
    const base = persistedValueOf('wheel-scroll-lines')
    const lines = wheelScrollLinesOf(value)
    // NEXT-mount preference only: the mounted fullscreen viewport keeps its
    // constructor-time step (the fork exposes no setter), so nothing here may
    // claim the LIVE wheel already changed.
    app.setWheelScrollLines(lines)
    app.refreshSettingsWorkspaceRuntimeFacts()
    if (settings === undefined) {
      return {
        outcome: 'not-saved',
        reason: 'the mouse wheel step is set for the next fullscreen entry, but no authoritative TUI settings document is available to store it',
      }
    }
    return commitAppliedTuiField({
      settings,
      field: 'wheel-scroll-lines',
      value: String(lines),
      base,
      document: doc => ({ ...doc, wheelScrollLines: String(lines) }),
      localNoun: 'the mouse wheel step',
    })
  }

  const commitNotificationMode = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, NOTIFICATION_MODE_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a notification mode candidate` }
    }
    const settings = runner.tuiSettings
    const base = persistedValueOf('notification-mode')
    // The SAME completion controller: the next settle already uses the new
    // policy, and no second controller is created.
    runner.setNotificationMode(value)
    app.refreshSettingsWorkspaceRuntimeFacts()
    if (settings === undefined) {
      return {
        outcome: 'not-saved',
        reason: 'the notification policy is applied locally, but no authoritative TUI settings document is available to store it',
      }
    }
    return commitAppliedTuiField({
      settings,
      field: 'notification-mode',
      value,
      base,
      document: doc => ({ ...doc, notificationMode: value }),
      localNoun: 'the notification policy',
    })
  }

  const commitNotificationMethod = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, NOTIFICATION_METHOD_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a notification method candidate` }
    }
    const settings = runner.tuiSettings
    const base = persistedValueOf('notification-method')
    // Delivery axis of the SAME controller. It emits nothing by itself, so no
    // synthetic notification is ever sent to probe the result.
    runner.setNotificationMethod(value)
    app.refreshSettingsWorkspaceRuntimeFacts()
    if (settings === undefined) {
      return {
        outcome: 'not-saved',
        reason: 'the notification method is applied locally, but no authoritative TUI settings document is available to store it',
      }
    }
    return commitAppliedTuiField({
      settings,
      field: 'notification-method',
      value,
      base,
      document: doc => ({ ...doc, notificationMethod: value }),
      localNoun: 'the notification method',
    })
  }

  const commitTerminalProgress = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, TERMINAL_PROGRESS_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a terminal progress candidate` }
    }
    const settings = runner.tuiSettings
    const base = persistedValueOf('terminal-progress')
    // The ONE terminal status owner: the OSC 9;4 / OSC 7501 projection follows
    // immediately. The retired `on` value is read compatibility only and is
    // never a candidate this writer accepts.
    runner.setTerminalProgressMode(value)
    app.refreshSettingsWorkspaceRuntimeFacts()
    if (settings === undefined) {
      return {
        outcome: 'not-saved',
        reason: 'the terminal progress selection is applied locally, but no authoritative TUI settings document is available to store it',
      }
    }
    return commitAppliedTuiField({
      settings,
      field: 'terminal-progress',
      value,
      base,
      document: doc => ({ ...doc, terminalProgress: value }),
      localNoun: 'the terminal progress selection',
    })
  }

  /** C2-R2: PERSIST-FIRST busy Enter. The next busy Enter reads this document
   *  field through `SettingsRuntime.busyEnter()`; nothing about a running turn
   *  is rewritten and no local switch is created. */
  const commitBusyEnter = (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, BUSY_ENTER_CANDIDATES)) {
      return Promise.resolve({ outcome: 'not-saved', reason: `"${value}" is not a busy Enter candidate` })
    }
    return commitPersistedOnlyField({
      field: 'busy-enter',
      value,
      document: doc => ({ ...doc, busyEnter: value }),
      localNoun: 'the busy Enter policy',
    })
  }

  /** C2-R2: PERSIST-FIRST fullscreen. The write ONLY stores the preference: the
   *  physical switch is the workspace's post-close action (the lease owns the
   *  screen while this panel is open), so a confirmed value never swaps screens
   *  here and `Verified` only ever means the document was stored and re-read. */
  const commitFullscreen = (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, FULLSCREEN_CANDIDATES)) {
      return Promise.resolve({ outcome: 'not-saved', reason: `"${value}" is not a fullscreen candidate` })
    }
    return commitPersistedOnlyField({
      field: 'fullscreen',
      value,
      document: doc => ({ ...doc, fullscreen: value }),
      localNoun: 'the fullscreen preference',
    })
  }

  /**
   * C2-R3: PERSIST-FIRST user-shell sandbox policy. The stored document IS the
   * authority; `user-shell.ts` reads the SAME raw field through
   * `localShellSandboxPreferenceOf` at the next `!`/`!!`. Nothing about the Host
   * shell routing, the permission presets or the Host sandbox default is
   * touched here, and no local switch is introduced.
   */
  const commitLocalShellSandbox = (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, LOCAL_SHELL_SANDBOX_CANDIDATES)) {
      return Promise.resolve({ outcome: 'not-saved', reason: `"${value}" is not a user shell sandbox policy candidate` })
    }
    return commitPersistedOnlyField({
      field: 'local-shell-sandbox',
      value,
      document: doc => ({ ...doc, localShellSandbox: value }),
      localNoun: 'the user shell sandbox policy',
    })
  }

  /**
   * C2-R5: the ONE Footer-mode document transaction of the Settings workspace
   * Footer-mode row. It runs INSIDE
   * the shared TUI-settings FIFO, re-reads the whole document and the detached
   * USER custom-item layer at the commit point, and replaces exactly the three
   * footer fields it owns (`footer`, `footerFallbackMode`, and — for `custom` —
   * a valid `footerLayout`). A `command` mode or any unknown/trust field rides
   * through verbatim; an unreadable USER layer aborts the whole write instead
   * of overwriting future definitions with a merged projection.
   */
  const writeFooterModeDocument = async (
    value: (typeof FOOTER_MODE_CANDIDATES)[number],
    settings: { get(): TuiSettingsDoc; replace(doc: TuiSettingsDoc): unknown },
  ): Promise<{ readonly layout: unknown; readonly customItems: unknown }> => serializeTuiSettingsMutation(settings, async () => {
    const doc = settings.get()
    // Selecting custom with no (valid) layout initializes an editable copy of
    // the default layout.
    const layout = value === 'custom'
      ? !isFooterLayout(parseFooterLayout(doc.footerLayout))
        ? DEFAULT_FOOTER_LAYOUT
        : doc.footerLayout
      : doc.footerLayout
    const raw = runner.config.footerCustomItems.rawForPersistence()
    if (raw.kind === 'unavailable') {
      throw Object.assign(
        new Error('custom footer definitions unavailable; settings write aborted'),
        { code: SETTINGS_WRITE_NOT_DISPATCHED_CODE },
      )
    }
    await settings.replace({
      ...doc,
      footer: value,
      footerLayout: layout,
      footerFallbackMode: value,
      footerCustomItems: raw.value,
    })
    return { layout, customItems: raw.value }
  })

  /** The authoritative re-read of the ONE Footer-mode commit: the stored mode,
   *  its restart fallback and (for `custom`) the SAME valid layout must agree. */
  const verifyFooterMode = (value: string, expectedLayout: unknown): SettingsWorkspaceCommitOutcome => {
    const settings = runner.tuiSettings
    if (settings === undefined) {
      return { outcome: 'unverified', reason: 'the footer mode was stored, but no settings document is readable to verify it' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'unverified', reason: `the footer mode was stored, but the configuration is ${readiness} so it could not be verified` }
    }
    let doc: TuiSettingsDoc
    try {
      doc = settings.get()
    } catch (error) {
      return { outcome: 'unverified', reason: `the footer mode was stored, but the document could not be re-read: ${safeErrorMessage(error)}` }
    }
    const writtenLayout = parseFooterLayout(expectedLayout)
    const readLayout = parseFooterLayout(doc.footerLayout)
    // Identity, not merely validity: a concurrent writer replacing the layout
    // with another VALID one must not be reported as this commit's Verified.
    const layoutAgrees = value !== 'custom'
      || (isFooterLayout(writtenLayout) && isFooterLayout(readLayout)
        && JSON.stringify(readLayout) === JSON.stringify(writtenLayout))
    if (doc.footer === value && doc.footerFallbackMode === value && layoutAgrees) return { outcome: 'verified' }
    return {
      outcome: 'unverified',
      reason: `the write reported success, but the authoritative document reads footer ${doc.footer}, fallback ${doc.footerFallbackMode ?? 'not set'}`
        + (value === 'custom' && !layoutAgrees ? ', and the custom layout does not match' : ''),
    }
  }

  /** C2-R5: PERSIST-FIRST Footer mode. The document is the authority; the live
   *  footer is applied ONLY from a completed write, and only an agreeing fresh
   *  read is `Verified`. A non-ready/unreadable document refuses with zero
   *  writes and zero runtime change. */
  const commitFooterMode = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, FOOTER_MODE_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not a footer mode candidate` }
    }
    const settings = runner.tuiSettings
    if (settings === undefined) {
      return { outcome: 'not-saved', reason: 'no authoritative TUI settings document is available to store the footer mode' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; the footer mode was not stored` }
    }
    let base: string | undefined
    try {
      base = readDocumentField(settings.get(), 'footer-mode')
    } catch (error) {
      return {
        outcome: 'not-saved',
        reason: `the footer mode was not stored: the TUI settings document could not be read (${safeErrorMessage(error)})`,
      }
    }
    let next: { readonly layout: unknown; readonly customItems: unknown }
    try {
      next = await writeFooterModeDocument(value, settings)
    } catch (error) {
      return classifyRejectedWrite('footer-mode', value, error, 'storing the footer mode failed: ')
    }
    if (app.isDisposed()) {
      return { outcome: 'unverified', reason: 'the footer mode was stored, but the surface was disposed before it could be applied' }
    }
    runner.applyFooterSettings({ footer: value, footerLayout: next.layout, footerCustomItems: next.customItems })
    return verifyFooterMode(value, next.layout)
  }

  /**
   * C2-R3 + M6-1 F8: the EXACT session's independent approval policy. The
   * pinned scope is the whole target identity: a scope that is no longer
   * current is refused SYNCHRONOUSLY with no dispatch at all. The write is
   * the transport-neutral `SessionPolicyPort.setApproval` (ONE dispatch, no
   * retry); `Verified` requires a FRESH official readback of the effective
   * policy through the observation owner — an already-effective no-op write
   * still verifies (the official setter appends nothing when the effective
   * policy already matches, and that is not a failure).
   */
  const commitApproval = async (
    value: string,
    approvalScope: import('../../app/session/scope.ts').LiveSessionScope | undefined,
  ): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isCandidateOf(value, APPROVAL_CANDIDATES)) {
      return { outcome: 'not-saved', reason: `"${value}" is not an approval policy candidate` }
    }
    if (approvalScope === undefined || !runner.isSessionScopeCurrent(approvalScope)) {
      // The row itself is gone from the next snapshot (the captured owner is no
      // longer current), so the refusal must reach the user through the ONE
      // app notice — the ONE app-owned wording for a switched session.
      app.notify('the session changed — the approval policy was not applied', 'error')
      return {
        outcome: 'not-saved',
        reason: 'the session this workspace was opened on is no longer current — reopen Settings to change the approval policy of the new session',
      }
    }
    // The commit gate is the observation's CURRENT snapshot: its Approval
    // side must be a proven `ready` fact before a dispatch is admissible
    // (checking/failed/unavailable refuse with zero writes).
    const before = runner.policy.readSnapshot(approvalScope.sessionId)
    if (before.kind !== 'ready' || before.read.kind !== 'ready' || before.read.approval.state !== 'ready') {
      return { outcome: 'not-saved', reason: 'the current session approval policy has not been read from the Host yet — press r to refresh, then confirm' }
    }
    // ONE dispatch; the result axes (ownership × outcome) stay independent.
    // The dispatch generation is captured HERE so an `applied` ACK and its
    // fresh readback can only be verified against the SAME Host generation.
    const dispatchGeneration = runner.sessionPolicyGeneration?.()
    const sameGeneration = (): boolean => runner.sessionPolicyGeneration?.() === dispatchGeneration
    const result = await runner.setSessionApprovalPolicy(approvalScope, value)
    if (result.outcome === undefined) {
      // Nothing ran (the scope went stale before the dispatch).
      app.notify('the session changed — the approval policy was not applied', 'error')
      return {
        outcome: 'not-saved',
        reason: 'the session changed — the approval policy was not applied',
      }
    }
    if (result.outcome.kind === 'refused') {
      // The refusal carries the REAL pre-dispatch reason: an unprovable archive
      // is never displayed as a proven archive.
      if (result.outcome.reason === 'archived') {
        return { outcome: 'not-saved', reason: SESSION_ARCHIVED_NOTICE }
      }
      if (result.outcome.reason === 'archive-unknown') {
        return { outcome: 'not-saved', reason: SESSION_ARCHIVE_UNKNOWN_NOTICE }
      }
      return { outcome: 'not-saved', reason: `the Host refused the approval policy write (${result.outcome.reason})` }
    }
    if (result.outcome.kind === 'unconfirmed') {
      return {
        outcome: 'indeterminate',
        reason: `Outcome unconfirmed; refresh Session policy before retrying. (${result.outcome.reason})`,
      }
    }
    if (!sameGeneration()) {
      return {
        outcome: 'unverified',
        reason: 'the Connection changed before the session policy could be re-read — check the current Host policy',
      }
    }
    // `applied`: verify through a fresh authoritative readback of the SAME
    // exact session. Only an equal EFFECTIVE policy is Verified — an absent
    // override with an equal effective is the official no-op success. The
    // write's own durable event may legitimately supersede the first read
    // with a NEWER observation read; a second (read-only) attempt lets that
    // newer read land instead of reporting a superseded one as unverified.
    let readback = await runner.policy.refresh(approvalScope.sessionId)
    if (readback.kind !== 'ready' && sameGeneration()) {
      readback = await runner.policy.refresh(approvalScope.sessionId)
    }
    if (!sameGeneration()) {
      return {
        outcome: 'unverified',
        reason: 'the Connection changed during the policy readback — check the current Host policy',
      }
    }
    if (readback.kind === 'ready' && readback.read.kind === 'ready' && readback.read.approval.state === 'ready') {
      if (readback.read.approval.effective === value) {
        runner.refreshStatus()
        return { outcome: 'verified' }
      }
      // A DIFFERENT effective value is another writer's newer fact — the
      // outcome is indeterminate, never "this request failed".
      return {
        outcome: 'indeterminate',
        reason: `the session approval policy now reads ${readback.read.approval.effective} — another client changed it before this readback`,
      }
    }
    return {
      outcome: 'unverified',
      reason: 'the approval policy write was accepted, but the fresh policy read could not confirm it — refresh Session policy before retrying',
    }
  }

  /**
   * C2-R3: the Host permission DEFAULT for future sessions. The write is
   * HOST-PERSIST-FIRST: the value must still be a member of the CURRENT roster,
   * the official `permission.defaultPreset` mutation runs, and only a fresh
   * `defaultPreset()` that agrees is `Verified`. The running Session's preset,
   * sandbox and approval knobs are never touched.
   */
  const commitDefaultPermission = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    const permissions = runner.config.permissions
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; the permission default was not changed` }
    }
    const catalogFailure = permissions.catalogFailure?.()
    if (catalogFailure !== undefined) {
      return { outcome: 'not-saved', reason: `the permission preset catalog could not be read: ${catalogFailure}` }
    }
    const roster = permissions.presetNames()
    if (roster === undefined) {
      return { outcome: 'not-saved', reason: 'the permission preset catalog is unavailable' }
    }
    if (!roster.includes(value)) {
      return { outcome: 'not-saved', reason: `"${value}" is not an available permission preset` }
    }
    const base = permissions.defaultPreset()
    try {
      await permissions.setDefaultPreset(value)
    } catch (error) {
      // Never a blanket `not-saved`: the write may have committed and failed
      // only its read, so the outcome is attributed from a fresh read exactly
      // like the document writers.
      const readback = permissions.defaultPreset()
      if (readback === value) {
        return {
          outcome: 'indeterminate',
          reason: `the write failed (${safeErrorMessage(error)}), but the Host already reads ${value}: this request was either refused after that write or committed and not confirmed`,
        }
      }
      if (readback === base) {
        return { outcome: 'not-saved', reason: safeErrorMessage(error) }
      }
      return {
        outcome: 'indeterminate',
        reason: `${safeErrorMessage(error)}; the Host permission default no longer reads the value this request started from either, so its outcome cannot be attributed`,
      }
    }
    const readback = permissions.defaultPreset()
    if (readback === value) return { outcome: 'verified' }
    if (readback === undefined) {
      return { outcome: 'unverified', reason: 'the Host permission default could not be re-read' }
    }
    return {
      outcome: 'not-saved',
      reason: `the write reported success, but the Host permission default reads ${readback}`,
    }
  }

  const commitDisplayPreset = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    if (!isDisplayPreset(value) || !isDisplayPresetAvailable(value)) {
      return { outcome: 'not-saved', reason: `the display preset "${value}" is not available in this build` }
    }
    const settings = runner.tuiSettings
    // The value this request starts from: only an authority still carrying IT refutes
    // the write; a third value means someone else wrote in between.
    const base = persistedValueOf('display-preset')
    // Runtime apply through the ONE shared DisplayState owner. `unchanged` still
    // continues to persistence: the runtime being on the preset says nothing
    // about the stored preference.
    const applied = app.setDisplayPreset(value)
    if (applied.kind === 'unsupported') {
      return { outcome: 'not-saved', reason: `the display preset "${value}" is not available in this build` }
    }
    if (applied.kind === 'applied') {
      runner.refreshStatus()
      // M6 PR-C C3: this commit path applies through the app DIRECTLY (its own
      // persistence sequence below), bypassing the shared
      // `settings.setDisplayPreset` seam — notify the Split-Client presence
      // owner so the new view is re-projected to the Host.
      runner.onDisplayPresetMutated?.()
    }
    if (settings === undefined) {
      // The runtime fact really changed (Client-local); the persisted preference
      // has no authority to write to. Both halves are stated, neither is faked.
      return { outcome: 'not-saved', reason: 'the display preset is applied locally, but no TUI settings document is available to store it' }
    }
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the display preset is applied locally, but the configuration is ${readiness} so it could not be stored` }
    }
    try {
      await serializeTuiSettingsMutation(settings, async () => {
        await settings.replace(withUserFooterCustomItems({ ...settings.get(), displayPreset: value }, runner.config))
      })
    } catch (error) {
      return classifyRejectedWrite(
        'display-preset',
        value,
        error,
        'the display preset is applied locally, but storing it failed: ',
      )
    }
    return verifyCommittedField('display-preset', value)
  }

  const commitTheme = async (value: string): Promise<SettingsWorkspaceCommitOutcome> => {
    const settings = runner.tuiSettings
    // See commitDisplayPreset: the base value decides whether a rejection can be
    // attributed to THIS request.
    const base = persistedValueOf('theme')
    if (settings === undefined) {
      return { outcome: 'not-saved', reason: 'no authoritative TUI settings document is available in this deployment' }
    }
    // §9.1 pre-flight: a theme is a HOST-persisted preference — with a backend
    // that cannot vouch for its values neither the apply nor the write may be
    // presented as a real save.
    const readiness = runner.config.configReadiness()
    if (readiness !== 'ready') {
      return { outcome: 'not-saved', reason: `the configuration is ${readiness}; the theme was not changed` }
    }
    const builtin = value === 'auto' || value === 'dark' || value === 'light'
    // VALUE-addressed health tracking (the unified theme protocol).
    const themeRef = builtin ? undefined : captureExtensionHealthRef?.('theme', value)
    // The SYNCHRONOUS latest choice is recorded only by a choice that really took
    // effect at runtime, always BEFORE the first await: the terminal detection's
    // guard must observe this new intent even while the persistence of a previous
    // choice is still in flight (a late OSC answer may never colour over it), and
    // a FAILED candidate must never steal the intent of a still-pending `auto`
    // (a failed apply keeps the previous choice).
    if (value === 'auto') {
      // For `auto`, starting the detection IS the apply. Drop the plugin-theme
      // record FIRST: the unload fallback of a theme the user has left must never
      // force dark and stop the terminal tracking over the stored `auto`.
      app.noteThemeSelection(value)
      app.clearActivePluginTheme()
      app.trackTerminalTheme(true)
      detach('theme autodetect', () => app.autoDetectTheme())
    } else {
      try {
        if (value === 'dark' || value === 'light') {
          app.applyTheme(value, { value })
        } else {
          // The source identity is resolved AGAIN at commit time: a plugin that
          // unloaded (HMR) or a file that vanished between the choice and the
          // confirm is refused — never redirected to a same-named other source.
          const selection = resolveThemeSelection(value, runner.extensions?.themes)
          if (selection === undefined) {
            if (themeRef !== undefined) recordExtensionError?.(themeRef, new Error('theme not found'))
            return { outcome: 'not-saved', reason: `the theme source for ${value} is no longer available` }
          }
          // The palette install commits the deliberate selection (intent, Auto
          // invalidation, tracking and plugin record) before theme observers run.
          if (selection.kind === 'plugin') app.applyPluginPalette(selection.value, selection.palette, { value })
          else app.applyPalette(selection.palette, { value })
        }
        if (themeRef !== undefined) clearExtensionError?.(themeRef)
      } catch (error) {
        if (themeRef !== undefined) recordExtensionError?.(themeRef, error)
        return { outcome: 'not-saved', reason: `the palette could not be applied: ${safeErrorMessage(error)}` }
      }
    }
    try {
      await serializeTuiSettingsMutation(settings, async () => {
        await settings.replace(withUserFooterCustomItems({ ...settings.get(), theme: value }, runner.config))
      })
    } catch (error) {
      // The plan's failure wording is `Not saved · <the actual failure>`; a theme is a
      // Host-persisted preference with no separate local fact to name.
      return classifyRejectedWrite('theme', value, error, '')
    }
    return verifyCommittedField('theme', value)
  }

  /**
   * Phase 3B / B2-A: the read projection of the Settings workspace. Every call
   * re-reads the LIVE authorities — the ConfigPort readiness and TUI settings
   * document, the Host visual-tools section, the runtime display preset and the
   * Client presentation preference — and assembles the fixed rows; every
   * writable row additionally carries its candidate source and its
   * runtime/persisted facts. It captures NO
   * shadow store: a missing document is `unavailable` (never a persisted
   * default), a stale backend keeps the document as `last-known`, and a throwing
   * `get()` is the row's explicit `read-error`.
   */
  const readSettingsWorkspaceSnapshot = (
    approvalScope: import('../../app/session/scope.ts').LiveSessionScope | undefined,
  ): SettingsWorkspaceSnapshot => {
    const configReadiness = runner.config.configReadiness()
    // ONE synchronous registry read group per snapshot: the concrete live
    // registrations (each carries its immutable per-registration token) plus
    // the revision that describes the SAME directory. No plugin callback runs
    // between the two reads and no second registry/cache is created; the
    // conditional `Extensions` category and every dynamic row come from THIS
    // projection, so a registration between two reads can never produce a
    // category without the row that makes it reachable.
    const extensionSettings = runner.extensions?.settings
    const extensionRecords = extensionSettings?.rows() ?? []
    const extensionRevision = extensionSettings?.snapshot().revision ?? 0
    // R8-E PR-4: the CURRENT Client's ownership facts are read once per
    // snapshot from the same live registry/service the rows came from. The
    // persisted row projection never accepts an author-supplied package name.
    const extensionConfigs = runner.config.extensionConfigs
    const extensionOwnerEntryIds = runner.extensions?.ownerEntryIds?.() ?? new Map<string, string>()
    const extensionClientObservations = runner.extensions?.clientObservations?.() ?? []
    const persistedExtensionRowOf = (record: (typeof extensionRecords)[number]): SettingsWorkspaceRow => {
      const id = `ext-setting:${record.id}` as const
      const resolution = resolvePersistedSettingOwner(record, extensionOwnerEntryIds, extensionClientObservations)
      const read = resolution.kind === 'ready'
        ? readPersistedSetting(record, resolution.packageName, extensionConfigs)
        : undefined
      const ready = read?.mode === 'ready' ? read : undefined
      const reason = resolution.kind === 'unavailable'
        ? resolution.reason
        : read !== undefined && read.mode !== 'ready' ? read.reason : undefined
      const facts: string[] = ready !== undefined
        ? [
            `Host profile · effective: ${persistedValueText(ready.effective)}`,
            `Inherited: ${persistedValueText(ready.inherited)}`,
            `USER field: ${ready.userFieldPresent ? `set ${persistedValueText(ready.user)}` : 'not set'}`,
            `Differs from inherited: ${ready.overriddenDisplay}`,
            `Runtime in this Client: ${ready.runtimeValue}`,
          ]
        : [`Unavailable · ${reason ?? 'Host Config is not current; refresh before editing'}`]
      const choices = record.persisted?.choices ?? []
      const options: SettingsWorkspaceEditOption[] = ready === undefined ? [] : choices.map(choice => ({
        value: choice.id,
        label: choice.label ?? (choice.op === 'unset' ? 'Use inherited' : persistedValueText(choice.value)),
        available: true,
        current: choice.id === ready.candidateId,
      }))
      const freshness: SettingsWorkspaceFreshness = ready !== undefined
        ? 'ready'
        : read?.mode === 'stale' ? 'last-known' : read?.mode === 'unreadable' ? 'read-error' : 'unavailable'
      return {
        id,
        category: 'extensions',
        label: record.label,
        summary: ready !== undefined
          ? `Host profile · effective: ${persistedValueText(ready.effective)}`
          : `Unavailable · ${reason ?? 'Host Config is not current; refresh before editing'}`,
        scope: resolution.kind === 'ready'
          ? `DSH Host profile · package ${resolution.packageName}`
          : 'DSH Host profile · this Client cannot address the package',
        freshness,
        description: `Registered at runtime by ${record.owner} (id ${record.id}) with an author-declared persisted path /${(record.persisted?.path ?? []).join('/')}. `
          + 'The Host profile Config is the only persistence authority; the runtime value this Client reports is a separate fact. '
          + 'Saving writes one USER Config field; Reset sends the official unset so the inherited value applies.',
        extensionOwner: record.owner,
        extensionRegistrationToken: record.registrationToken,
        edit: {
          field: id,
          primary: 'persisted' as const,
          options,
          runtime: record.currentValue,
          persisted: facts[0] ?? '',
          persistedFacts: facts,
          ...ready === undefined ? {} : { revision: ready.revision, generation: ready.generation },
          retryable: false,
        },
      }
    }
    const settings = runner.tuiSettings
    let doc: TuiSettingsDoc | undefined
    let readIssue: string | undefined
    if (settings !== undefined) {
      try {
        doc = settings.get()
      } catch (error) {
        readIssue = safeErrorMessage(error)
      }
    }
    const configuredFreshness: SettingsWorkspaceFreshness = doc === undefined
      ? readIssue !== undefined ? 'read-error' : 'unavailable'
      : configReadiness === 'ready' ? 'ready' : 'last-known'
    const unavailableNote = 'Unavailable — no authoritative config document'
    const themeRaw = doc?.theme
    const iconRaw = doc?.iconStyle
    const progressRaw = doc?.progressUpdates
    const responseRaw = doc?.responseStyle
    const persistedTheme = doc === undefined ? undefined : normalizePersistedTheme(themeRaw)
    const runtimePreset = runner.displayPreset()
    const persistedPreset = doc?.displayPreset
    const thinking = app.isThinkingExpanded() ? 'expanded' : 'collapsed'
    // R1: the FIVE live runtime facts, read from the authority that really owns
    // each of them — never from the document. The icon palette is the running
    // surface's own state: an apply-first write leaves it live even when the
    // persistence was refused, so the stored `iconStyle` can legitimately be
    // older (or absent/garbage) and stays a SEPARATE Persisted fact. The startup
    // normalization (`iconStyleOf`) is what puts a legal value into the app.
    const runtimeIcon = app.currentIconStyle()
    const expand = app.isTranscriptDetailExpanded() ? 'expanded' : 'collapsed'
    const storedProgressUpdates = storedCandidateFactOf(doc?.progressUpdates, doc !== undefined, PROGRESS_UPDATES_CANDIDATES, 'unknown — document unavailable')
    const storedResponseStyle = storedCandidateFactOf(doc?.responseStyle, doc !== undefined, RESPONSE_STYLE_CANDIDATES, 'unknown — document unavailable')
    const storedGitAttribution = storedCandidateFactOf(doc?.gitAttribution, doc !== undefined, GIT_ATTRIBUTION_CANDIDATES, 'unknown — document unavailable')
    const hostPromptRuntimeNote = 'Host reads this preference on eligible prompt assembly'
    const runtimeHomeEnd = homeEndLiveModeOf()
    const runtimeNotificationMode = runner.currentNotificationMode()
    const runtimeNotificationMethod = runner.currentNotificationMethod()
    const runtimeTerminalProgress = app.currentTerminalProgressMode()
    // The wheel step is a NEXT-mount preference: the live fact must say so,
    // never imply the already-mounted viewport changed (plan §3.2).
    const runtimeWheel = `${app.currentWheelScrollLines()} (next fullscreen entry)`
    // The persist-first rows report the DOCUMENT as their primary fact, so the
    // stored raw value (never the consumer default) is what the Detail shows.
    const storedBusyEnter = storedCandidateFactOf(doc?.busyEnter, doc !== undefined, BUSY_ENTER_CANDIDATES, 'unknown — document unavailable')
    const storedFullscreen = storedCandidateFactOf(doc?.fullscreen, doc !== undefined, FULLSCREEN_CANDIDATES, 'unknown')
    const companionSummary = (() => {
      if (!companionPort.isAvailable()) return 'Unavailable'
      const settings = parseCompanionSettings(doc)
      if (settings.openMode === 'fullscreen') return 'Fullscreen'
      const panels = companionPort.catalog.list()
      const enabled = panels.filter(panel => isPanelSplitEnabled(settings, panel.panelId)).length
      const mode = settings.openMode === 'auto' ? 'Auto' : 'Split'
      const probe = companionPort.probeStatus()
      const host = probe.state === 'ready' && probe.hostId !== undefined
        ? probe.hostId
        : settings.host === 'auto' ? undefined : settings.host
      return host === undefined
        ? `${mode} · ${enabled}/${panels.length} panels`
        : `${mode} · ${enabled}/${panels.length} panels · ${host}`
    })()
    // C2-R5: the Footer mode is a PERSIST-FIRST TUI-document field. `command` is
    // a real USER opt-in whose live surface is the persisted fallback, so it is
    // displayed as `command (manual)` — never as an invalid value and never as a
    // confirmable candidate.
    const storedFooterMode = doc === undefined
      ? 'unknown — document unavailable'
      : doc.footer === undefined || doc.footer === ''
        ? 'not set'
        : doc.footer === 'command'
          ? 'command (manual)'
          : isCandidateOf(doc.footer, FOOTER_MODE_CANDIDATES)
            ? doc.footer
            : `invalid stored value: ${doc.footer}`
    const runtimeFooterMode = app.getFooterMode()
    const footerFallbackFact = doc?.footer === 'command'
      ? `command surface · fallback ${runtimeFooterMode}`
      : `Runtime: ${runtimeFooterMode}`
    const footerLayoutRows = app.getEffectiveFooterLayout().rows.length
    const footerSurfaceSummary = doc?.footer === 'command'
      ? `command → ${runtimeFooterMode} · ${footerLayoutRows} ${footerLayoutRows === 1 ? 'row' : 'rows'}`
      : `${runtimeFooterMode} · ${footerLayoutRows} ${footerLayoutRows === 1 ? 'row' : 'rows'}`
    // C2-R5: the Keyboard shortcuts row's summary comes from the SAME
    // controller the page mutates — read once for this snapshot, never a second
    // keymap store. A missing/unreadable settings document leaves the row
    // discoverable but unopenable.
    let keybindingModel: KeybindingEditorModel | undefined
    if (runner.tuiSettings !== undefined && doc !== undefined) {
      try {
        // The summary is derived from the ONE document read this snapshot
        // already made: no second guarded read per workspace open.
        const parsed = parseUserKeybindings(doc.keybindings)
        for (const message of parsed.diagnostics) runner.diag.debug('keybinding configuration', { message })
        keybindingModel = buildKeybindingEditorModel(app.keybindingsManager(), parsed)
      } catch (error) {
        runner.diag.warn('keybinding editor read', { error: safeErrorMessage(error) })
      }
    }
    // The consumer's NEXT busy Enter policy: the raw document read through the
    // SAME rule `resolveComposerDelivery` applies, with the default called out
    // as such instead of being presented as a saved value.
    const busyEnterRuntime = doc === undefined
      ? 'unknown — the next busy Enter policy cannot be read without the settings document'
      : doc.busyEnter === 'queue' || doc.busyEnter === 'steer'
        ? `Next busy Enter: ${doc.busyEnter}`
        : 'Next busy Enter: queue (default; no valid saved value)'
    // The persisted fact is only a fact once the document was actually READ:
    // an absent document or a throwing read is an UNKNOWN persistence state,
    // never "read and not configured".
    const persistedNote = doc !== undefined
      ? `Persisted preference: ${persistedPreset ?? 'not set'} (last read from the TUI settings document — not the current runtime value).`
      : readIssue !== undefined
        ? `Persisted preference unknown — the TUI settings document could not be read (${readIssue}).`
        : 'Persisted preference unknown — no authoritative TUI settings document is available.'
    // The profile-wide switch has its OWN authority (the Host Config section),
    // read on this same snapshot: an unavailable section is never presented as
    // the shipped default.
    const visualTools = runner.config.visualTools.read()
    const visualToolsFreshness = visualToolsFreshnessOf(visualTools, configReadiness)
    // FR5-B: the official Agent-loop, active-shell and session-log sections.
    // Each read reports its own unavailable/unreadable state; no schema default
    // is ever substituted for a failed read.
    const agentLoopSettings = runner.config.agentLoopSettings.read()
    const shellExecutionSettings = runner.config.shellExecutionSettings.read()
    const sessionLogUpload = runner.config.sessionLogUpload.read()
    const actionCards = runner.config.actionCards.read()
    const agentTeamDefault = runner.config.teamDefault?.read() ?? { kind: 'unavailable' as const, reason: 'not mounted' }
    const auxiliaryDefault = runner.config.auxiliaryModels?.readDefault() ?? { kind: 'unavailable' as const, reason: 'not mounted' }
    // ── C2-R3 + M6-1 F8: the five Agent rows' read facts ────────────────────
    // PERMISSIONS. The approval row exists for a LIVE, still-current captured
    // scope; the row's VALUE comes from the ONE session-policy observation
    // (checking/ready/unavailable/failed). A non-ready observation keeps the
    // row visible with its truthful state — never an `ask` the authority did
    // not state, and never a hidden gap the user cannot refresh.
    const approvalLive = approvalScope !== undefined && runner.isSessionScopeCurrent(approvalScope)
    const approvalObservation = approvalLive && approvalScope !== undefined
      ? runner.policy.readSnapshot(approvalScope.sessionId)
      : undefined
    const approvalReadReady = approvalObservation?.kind === 'ready' && approvalObservation.read.kind === 'ready'
      ? approvalObservation.read
      : undefined
    // The narrowed ready approval side (the ternary chain cannot narrow a
    // discriminated union member, so the fact is extracted once here).
    let approvalSide: { readonly state: 'ready'; readonly effective: 'ask' | 'never'; readonly override?: 'ask' | 'never' } | undefined
    if (approvalReadReady !== undefined && approvalReadReady.approval.state === 'ready') {
      approvalSide = approvalReadReady.approval
    }
    const approvalSideUnavailable = approvalReadReady !== undefined && approvalReadReady.approval.state === 'unavailable'
    // M6-1 F8: the SAME observation read also proves the independent SANDBOX
    // fact; it is displayed as its own labeled fact beside the approval one
    // (an effective sandbox mode is a policy fact, never an enforcement claim).
    const sandboxSide = approvalReadReady?.sandbox
    const sandboxFact = sandboxSide?.state === 'ready'
      ? `Sandbox: ${sandboxSide.effective} (override: ${sandboxSide.override ?? 'none'})`
      : 'Sandbox: unavailable on this Host'
    const approvalSummary = approvalSide === undefined
      ? approvalObservation === undefined || approvalObservation.kind === 'checking'
        ? 'Checking…'
        : approvalSideUnavailable
          ? 'unavailable on this Host'
          : approvalObservation.kind === 'failed'
            ? 'read failed — press r to refresh'
            : 'unavailable — press r to refresh'
      : approvalSide.effective
    const approvalOverrideLabel = approvalSide?.override === undefined ? 'none' : approvalSide.override
    const approvalRow: SettingsWorkspaceRow[] = !approvalLive ? [] : [{
      id: 'approval',
      category: 'agent',
      label: 'Approval policy (this session)',
      summary: approvalSummary,
      ...approvalSide !== undefined ? { value: approvalSide.effective } : {},
      scope: 'Current session · durable session policy event',
      freshness: approvalSide !== undefined ? 'runtime' : 'unavailable',
      description: 'How tool approvals are handled in the session this workspace was opened on. '
        + 'This is the official per-session approval policy: a durable session policy event the Host replays, applied at the next approval the session needs. '
        + 'It is not a permission preset, not the Host profile default, and it never changes the default for new sessions. '
        + 'Source: Host session policy. It is not written to the TUI Settings document; the Host Session log persists it.',
      edit: {
        field: 'approval',
        primary: 'runtime',
        // Only a proven ready Approval fact offers confirmable candidates; a
        // checking/unavailable/failed row keeps its facts without a write.
        options: approvalSide === undefined ? [] : APPROVAL_CANDIDATES.map(value => ({
          value,
          label: value,
          available: true,
          current: approvalSide.effective === value,
        })),
        runtime: approvalSide === undefined ? approvalSummary : `Effective: ${approvalSide.effective}`,
        runtimeEffect: approvalSide === undefined
          ? approvalSummary
          : `Effective: ${approvalSide.effective} · Session override: ${approvalOverrideLabel} · ${sandboxFact}`,
        persisted: 'Source: Host session policy · not written to the TUI Settings document — persisted by the Host Session log',
      },
    }]
    // The preset roster and the effective Host default are read ONCE for this
    // snapshot: the row's candidates are the raw ids in Host order, and
    // `[current]` follows the Host's EFFECTIVE default (this port exposes no
    // separate raw USER override, and none is claimed).
    const permissionNamesRaw = runner.config.permissions.presetNames()
    const permissionNames = permissionNamesRaw === undefined ? [] : [...permissionNamesRaw]
    const permissionCatalogFailure = runner.config.permissions.catalogFailure?.()
    const permissionCatalogFailed = permissionCatalogFailure !== undefined
    const permissionRowVisible = permissionCatalogFailed || (permissionNamesRaw !== undefined && permissionNames.length > 0)
    const permissionFreshness: SettingsWorkspaceFreshness = permissionCatalogFailed
      ? (permissionNames.length > 0 ? 'last-known' : 'unavailable')
      : configReadiness === 'ready' ? 'ready' : configReadiness === 'stale' ? 'last-known' : 'unavailable'
    const defaultPermission = runner.config.permissions.defaultPreset()
    const defaultPermissionRow: SettingsWorkspaceRow[] = !permissionRowVisible ? [] : [{
      id: 'default-permission',
      category: 'agent',
      label: 'Default permission',
      summary: defaultPermission ?? 'unknown',
      ...defaultPermission === undefined ? {} : { value: defaultPermission },
      scope: 'DSH Host profile · permission default for new sessions',
      freshness: permissionFreshness,
      description: 'The permission preset a NEWLY created Session starts with. '
        + 'It applies to new sessions only: the running session keeps its current preset, sandbox and approval knobs. '
        + 'Persisted: Host permission default; the raw USER override is not independently exposed by this port.',
      edit: {
        field: 'default-permission',
        primary: 'persisted',
        // A non-ready backend cannot confirm a permission default write (the
        // writer refuses before dispatch), so it offers NO confirmable
        // candidate while keeping the row and its truthful facts.
        options: configReadiness === 'ready' && !permissionCatalogFailed ? permissionNames.map(value => ({
          value,
          label: value,
          available: true,
          current: defaultPermission === value,
        })) : [],
        runtime: 'applies to new sessions, not this session',
        persisted: defaultPermission ?? 'unknown',
      },
    }]
    // Both official sections remain independently readable inside one page.
    // A missing catalog or one unavailable namespace never hides the other.
    const subagentLimits = runner.config.subagentLimits.read()
    const subagentSelection = runner.config.subagentModelSelection.read()
    const limitsSummary = subagentLimits.kind === 'ready'
      ? `Depth ${subagentLimits.effective.maxDepth} · Active ${subagentLimits.effective.maxActiveSubagents}`
      : `Limits: ${subagentLimits.kind === 'unavailable' ? 'Unavailable' : 'Unreadable'}`
    const selectionSummary = subagentSelection.kind === 'ready'
      ? `Selection ${subagentSelection.effective.enabled ? 'on' : 'off'}`
      : `Model selection: ${subagentSelection.kind === 'unavailable' ? 'Unavailable' : 'Unreadable'}`
    const subagentRows: SettingsWorkspaceRow[] = [{
      id: 'subagent-settings', category: 'agent', label: 'Subagent settings',
      summary: `${limitsSummary} · ${selectionSummary}`,
      scope: 'Host profile · official settings',
      freshness: configReadiness === 'ready' ? 'ready' : configReadiness === 'stale' ? 'last-known' : 'unavailable',
      description: 'Edit subagent limits and model selection in this Detail pane, then Save. '
        + 'Limits and model selection apply to later delegations in all Sessions. '
        + 'The two official sections save independently.',
      specialist: 'subagent-settings',
    }]
    // EXECUTION POLICY. The RAW document value is the primary fact; the
    // consumer's bypass fallback is stated separately so a missing/invalid raw
    // value is never presented as an explicitly saved `bypass`.
    const storedShellSandbox = storedCandidateFactOf(doc?.localShellSandbox, doc !== undefined, LOCAL_SHELL_SANDBOX_CANDIDATES, 'unknown')
    const shellSandboxRuntime = doc === undefined
      ? 'unknown — the next ! / !! policy cannot be read without the settings document'
      : localShellSandboxPreferenceOf(doc) === 'sandbox'
        ? 'Next ! / !! uses sandbox'
        : doc.localShellSandbox === 'bypass'
          ? 'Next ! / !! uses bypass'
          : 'Next ! / !! uses bypass (default; no valid saved value)'
    // C2-R5/C2-R6/C2-R7: Footer layout, Keyboard shortcuts and the Extensions
    // rows are same-lease pages and rows of THIS workspace; no row hands the
    // user off to a second settings editor.
    // PR-5/MAC-09 v2: the ONE Tools navigation row into the Computer Use
    // specialist. It carries NO `edit`: the page writes only through the
    // official CUA access port, and the row is omitted when that port is not
    // part of this composition (never painted as an inert control).
    const computerUseRow: SettingsWorkspaceRow | undefined = runner.cuaAccess === undefined || runner.pluginManager === undefined
      ? undefined
      : {
        id: 'computer-use',
        category: 'tools',
        label: COMPUTER_USE_PAGE_TITLE,
        summary: COMPUTER_USE_ROW_SUMMARY,
        scope: 'DSH Host · official Computer Use provider',
        freshness: 'runtime',
        description: 'Manage the official Computer Use provider: the bundle selection, the two independent macOS privileges (Accessibility and Screen Recording), the official helper identity, the PTC default/execution facts and the persisted application decisions. '
          + 'Request/Open only ask the Host provider to show its guidance; only a fresh Host observation paints Allowed. Revoke removes one persisted application decision; disabling the bundle is managed in Plugins.',
        specialist: 'computer-use',
      }
    const mcpServersRow: SettingsWorkspaceRow | undefined = runner.mcpServers === undefined ? undefined : {
      // FR3: the ONE read-only/Probe/Restart MCP management row. It carries NO
      // `edit`: this page writes no configuration (server CRUD is a later
      // milestone), and its Enter/Manage opens the embedded page in THIS lease.
      id: 'mcp-servers',
      category: 'tools',
      label: MCP_SERVERS_ROW_LABEL,
      summary: MCP_SERVERS_ROW_SUMMARY,
      scope: 'DSH Host MCP manager · running instance',
      freshness: 'runtime',
      description: 'Inspect the ONE Host MCP manager fleet, including plugin-registered servers and retained cleanup records. '
        + 'Probe connects to one server and lists its tools without touching the live instance; Restart rebuilds one server from its current configuration. '
        + 'Add, Edit, Enable/Disable, Delete and Reset-to-inherited write the official mcp-manager profile configuration through the Host settings compare-and-swap; '
        + 'a saved configuration is not a connected server — the manager reconciles it afterwards. '
        + 'Both act on the running Host only: this page shows no secret. Configuration source is shown as Unknown when the Host settings read is not current.',
      specialist: 'mcp-servers',
    }
    return {
      configReadiness,
      capturedAt: Date.now(),
      ...(readIssue === undefined ? {} : { readIssue }),
      extensionRevision,
      extensionCount: extensionRecords.length,
      rows: [
        {
          id: 'theme',
          category: 'appearance',
          label: 'Configured theme',
          summary: doc === undefined ? unavailableNote : themeDisplayNameOf(themeRaw, runner.extensions?.themes),
          ...(doc === undefined ? {} : { value: persistedTheme }),
          scope: 'TUI settings document',
          freshness: configuredFreshness,
          description: doc === undefined
            ? 'The palette family of the configured TUI settings document. This preview only reads the configured value.'
            : 'The palette family used by the transcript, editor and panels. The value is the source-qualified configured identity; the summary is its display name.',
          edit: themeEditOf(persistedTheme, doc !== undefined),
        },
        {
          // R1: the row is EDITABLE. Its primary fact is the live runtime style
          // (what the surface paints with right now); the persisted document
          // value stays a separate, explicitly named fact and is never replaced
          // by the normalizer's fallback.
          id: 'icon-style',
          category: 'appearance',
          label: 'Icon style',
          summary: runtimeIcon,
          value: runtimeIcon,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: 'The glyph vocabulary for structural icons — emoji, compact symbols, or minimal structural markers (tools, subagents, disclosures). '
            + 'The live style applies immediately; the persisted preference may still differ until a write is verified.',
          edit: persistedPreferenceEditOf(
            'icon-style',
            runtimeIcon,
            ICON_STYLE_CANDIDATES,
            iconRaw,
            doc !== undefined,
          ),
        },
        {
          // C2-R5: PERSIST-FIRST. The document's raw `footer` is the authority;
          // `command` is a USER opt-in whose live surface is the persisted
          // fallback, so it is reported as `command (manual)` and is never a
          // confirmable candidate. A non-current/unreadable document offers NO
          // candidate at all.
          id: 'footer-mode',
          category: 'appearance',
          label: 'Status line mode',
          summary: storedFooterMode,
          ...doc === undefined || doc.footer === undefined ? {} : { value: doc.footer },
          scope: 'TUI settings document · Footer runtime',
          freshness: configuredFreshness,
          description: 'Which footer THIS Client paints: Default (two rows), Compact (one row), or Custom (the saved layout). '
            + 'A stored command-mode footer is reported as command (manual) and is never offered as a candidate here. '
            + 'Confirm stores the mode and its restart fallback first, then applies it to the live footer.',
          edit: {
            ...persistedOnlyEditOf(
              'footer-mode',
              FOOTER_MODE_CANDIDATES,
              doc?.footer,
              doc !== undefined,
              footerFallbackFact,
              storedFooterMode,
            ),
            ...configuredFreshness === 'ready' ? {} : { options: [] },
          },
        },
        {
          // C2-R5: the ONE full-screen Footer layout editor. It is a same-lease
          // specialist page (never a second overlay); the row carries no `edit`
          // because the page owns its own model, draft and explicit Save.
          id: 'footer-configurator',
          category: 'appearance',
          label: 'Configure footer layout…',
          summary: footerSurfaceSummary,
          scope: 'Footer runtime · TUI settings document',
          freshness: 'runtime',
          description: 'Open the full-screen footer layout editor: row selector, item/zone/style editors, custom text/command '
            + 'definitions and a live draft preview. Save writes the SAME TUI settings document first and then applies the '
            + 'layout to the running footer; a failed save keeps the draft and changes nothing. The preview never executes a draft command.',
          specialist: 'footer-configurator',
          // The runtime-only path (no settings service) is still a real editor:
          // it states `Not persisted (session only)` instead of pretending to save.
          specialistAvailable: doc !== undefined || runner.tuiSettings === undefined,
        },
        {
          id: 'display-preset',
          category: 'conversation',
          label: 'Transcript display',
          summary: runtimePreset,
          value: runtimePreset,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: `The Client's live transcript display preset. ${persistedNote}`,
          edit: displayEditOf(persistedPreset, doc !== undefined),
        },
        {
          // R1: runtime-only disclosure — the Ctrl+O master switch. There is no
          // settings-document field behind it (it only changes the TUI runtime),
          // so the Detail says so instead of implying a save.
          id: 'expand',
          category: 'conversation',
          label: 'Transcript detail',
          summary: expand,
          value: expand,
          scope: 'Current TUI display state',
          freshness: 'runtime',
          description: 'Bulk expansion for recent collapsible transcript content. '
            + `A Client-local display state shared with ${keyHint('app.transcript.toggleExpand')} — `
            + 'it is not persisted to the TUI settings document.',
          edit: disclosureEditOf('expand', expand),
        },
        {
          id: 'thinking',
          category: 'conversation',
          label: 'Thinking detail',
          summary: thinking,
          value: thinking,
          scope: 'Current TUI display state',
          freshness: 'runtime',
          description: 'Whether reasoning blocks render expanded or collapsed. '
            + `A Client runtime presentation preference shared with ${keyHint('app.transcript.toggleThinking')}; `
            + 'not a persisted Host value.',
          edit: disclosureEditOf('thinking', thinking),
        },
        {
          id: 'progress-updates',
          category: 'conversation',
          label: 'Progress updates',
          summary: storedProgressUpdates,
          ...doc === undefined || doc.progressUpdates === undefined ? {} : { value: doc.progressUpdates },
          scope: 'Host profile preference · read on eligible prompt assembly',
          freshness: configuredFreshness,
          description: 'How often the agent narrates its work: Off (no progress narration), Milestones (one update per completed phase), '
            + 'or Frequent (updates as meaningful findings settle). Stored in the canonical Host preferences; Focus suppresses the effective narration without changing the selected cadence.',
          edit: {
            ...persistedOnlyEditOf(
              'progress-updates',
              configuredFreshness === 'ready' ? PROGRESS_UPDATES_CANDIDATES : [],
              doc?.progressUpdates,
              doc !== undefined,
              hostPromptRuntimeNote,
              storedProgressUpdates,
            ),
            retryable: false,
          },
        },
        {
          id: 'response-style',
          category: 'conversation',
          label: 'Response style',
          summary: storedResponseStyle,
          ...doc === undefined || doc.responseStyle === undefined ? {} : { value: doc.responseStyle },
          scope: 'Host profile preference · read on eligible prompt assembly',
          freshness: configuredFreshness,
          description: 'The density and explanation depth of visible answers: Default, Concise (result-first, no filler), '
            + 'or Explanatory (rationale, constraints and tradeoffs). Stored in the canonical Host preferences; independent of Progress updates.',
          edit: {
            ...persistedOnlyEditOf(
              'response-style',
              configuredFreshness === 'ready' ? RESPONSE_STYLE_CANDIDATES : [],
              doc?.responseStyle,
              doc !== undefined,
              hostPromptRuntimeNote,
              storedResponseStyle,
            ),
            retryable: false,
          },
        },
        {
          // C2-R2: PERSIST-FIRST. The document is the authority; the consumer
          // (`SettingsRuntime.busyEnter()`) reads the SAME field at the next
          // busy Enter, so `Value` reports the stored fact and `Runtime` states
          // the policy that next read will produce.
          id: 'busy-enter',
          category: 'conversation',
          label: 'Submit while busy',
          summary: storedBusyEnter,
          ...doc === undefined || doc.busyEnter === undefined ? {} : { value: doc.busyEnter },
          scope: 'TUI settings document · input preference',
          freshness: configuredFreshness,
          description: 'What a plain Enter does while the agent is running: Queue adds the draft to the turn queue, '
            + 'Steer injects it into the running turn. The choice is stored in the TUI settings document and is used by the NEXT busy Enter; '
            + 'it never rewrites a turn that is already running.',
          edit: persistedOnlyEditOf(
            'busy-enter',
            BUSY_ENTER_CANDIDATES,
            doc?.busyEnter,
            doc !== undefined,
            busyEnterRuntime,
            storedBusyEnter,
          ),
        },
        {
          id: 'git-attribution',
          category: 'conversation',
          label: 'Git attribution',
          summary: storedGitAttribution,
          ...doc === undefined || doc.gitAttribution === undefined ? {} : { value: doc.gitAttribution },
          scope: 'Host profile preference · read on eligible prompt assembly',
          freshness: configuredFreshness,
          description: 'Prompt guidance for Git commits the Agent creates: Off, Product (the official Co-Authored-By trailer), '
            + 'or Product + model (also Assisted-By provider/model). Stored in the canonical Host preferences; guidance only — no Git hooks and no automatic commit edits; '
            + 'presets with a complete persona (minimal) receive no TUI prompt guidance.',
          edit: {
            ...persistedOnlyEditOf(
              'git-attribution',
              configuredFreshness === 'ready' ? GIT_ATTRIBUTION_CANDIDATES : [],
              doc?.gitAttribution,
              doc !== undefined,
              hostPromptRuntimeNote,
              storedGitAttribution,
            ),
            retryable: false,
          },
        },
        ...actionCardsRowOf(actionCards, configReadiness),
        {
          // C2-R2: APPLY-FIRST. The live fact is the chord the keymap really
          // resolves (`applyHomeEndKeyMode` is the ONE writer).
          id: 'home-end-keys',
          category: 'input-terminal',
          label: 'Home/End keys',
          summary: runtimeHomeEnd,
          value: runtimeHomeEnd,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: 'Input: Home/End move within the input; Ctrl+Home/End scroll the conversation. '
            + 'Viewport: Home/End scroll the conversation; Ctrl+Home/End move within the input.',
          edit: persistedPreferenceEditOf(
            'home-end-keys',
            runtimeHomeEnd,
            HOME_END_CANDIDATES,
            doc?.homeEndKeys,
            doc !== undefined,
          ),
        },
        {
          // C2-R2: PERSIST-FIRST. The stored preference is the authority; the
          // physical switch happens only after this workspace closes normally
          // (`Runtime` names the paused transcript mode it will leave from).
          id: 'fullscreen',
          category: 'input-terminal',
          label: 'Fullscreen',
          summary: storedFullscreen,
          ...doc === undefined || doc.fullscreen === undefined ? {} : { value: doc.fullscreen },
          scope: 'TUI settings document · Client screen mode',
          freshness: configuredFreshness,
          description: 'Save preference, then leave Settings normally to switch the transcript screen. '
            + 'The Settings workspace itself stays mounted until you leave.',
          edit: persistedOnlyEditOf(
            'fullscreen',
            FULLSCREEN_CANDIDATES,
            doc?.fullscreen,
            doc !== undefined,
            `Current transcript mode: ${app.isFullscreen() ? 'on' : 'off'} (Settings lease is separate); applied after normal Settings close`,
            storedFullscreen,
          ),
        },
        {
          // C2-R2: APPLY-FIRST to the NEXT alt-screen mount only. The mounted
          // fullscreen viewport keeps its constructor-time step.
          id: 'wheel-scroll-lines',
          category: 'input-terminal',
          label: 'Mouse wheel lines',
          summary: runtimeWheel,
          value: runtimeWheel,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: 'Number of transcript lines moved per mouse-wheel event in fullscreen. '
            + 'Applies on the next fullscreen entry; the existing fullscreen viewport keeps its constructor-time step.',
          edit: persistedPreferenceEditOf(
            'wheel-scroll-lines',
            String(app.currentWheelScrollLines()),
            WHEEL_SCROLL_LINE_VALUES,
            doc?.wheelScrollLines,
            doc !== undefined,
          ),
        },
        {
          // C2-R2: APPLY-FIRST. The ONE completion controller's own mode.
          id: 'notification-mode',
          category: 'input-terminal',
          label: 'Notifications',
          summary: runtimeNotificationMode,
          value: runtimeNotificationMode,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: 'When to notify that the main agent finished: Unfocused — only while the terminal is not focused; '
            + 'Always — whenever the main agent settles; Off — disable completion notifications.',
          edit: persistedPreferenceEditOf(
            'notification-mode',
            runtimeNotificationMode,
            NOTIFICATION_MODE_CANDIDATES,
            doc?.notificationMode,
            doc !== undefined,
          ),
        },
        {
          // C2-R2: APPLY-FIRST. Same controller, delivery axis only.
          id: 'notification-method',
          category: 'input-terminal',
          label: 'Notification method',
          summary: runtimeNotificationMethod,
          value: runtimeNotificationMethod,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: 'How the completion notification is delivered: Auto — OSC 9 / OSC 777 / bell by terminal; '
            + 'OSC 9; OSC 777; Bell. Changing the method never emits a notification by itself.',
          edit: persistedPreferenceEditOf(
            'notification-method',
            runtimeNotificationMethod,
            NOTIFICATION_METHOD_CANDIDATES,
            doc?.notificationMethod,
            doc !== undefined,
          ),
        },
        {
          // C2-R2: APPLY-FIRST. The terminal-native projection only; the Agent
          // narration cadence (Progress updates) is a separate field.
          id: 'terminal-progress',
          category: 'input-terminal',
          label: 'Terminal progress',
          summary: runtimeTerminalProgress,
          value: runtimeTerminalProgress,
          scope: 'Client runtime · optional TUI preference persistence',
          freshness: 'runtime',
          description: 'Native terminal status: 9;4+7501 reports both the OSC 9;4 progress bar and the OSC 7501 semantic state; '
            + '9;4 reports only the progress bar; 7501 reports only the semantic state; Off clears and suppresses both.',
          edit: persistedPreferenceEditOf(
            'terminal-progress',
            runtimeTerminalProgress,
            TERMINAL_PROGRESS_CANDIDATES,
            doc?.terminalProgress,
            doc !== undefined,
          ),
        },
        {
          // C2-R5: the ONE full-screen Keyboard shortcuts page. Its summary is
          // the SAME controller's own projection; the page is a same-lease
          // specialist, never the old 88-column overlay and never a second
          // keymap store.
          id: 'keyboard-shortcuts',
          category: 'input-terminal',
          label: 'Keyboard shortcuts…',
          summary: keybindingModel?.summary ?? 'Unavailable',
          scope: 'Client keymap · TUI settings document',
          freshness: configuredFreshness,
          description: 'Open the full-screen keyboard shortcuts editor: search every action by name, description or key, '
            + 'open an action detail, record a direct or leader-completion binding, reset one action or the leader key, '
            + 'and see conflicts or safe mode. Changes write the TUI settings document and apply to the running keymap. '
            + 'Read-only when the settings document cannot be read; writes are refused while the configuration is not current.',
          specialist: 'keybindings',
          specialistAvailable: keybindingModel !== undefined,
        },
        {
          id: 'companion-pane',
          category: 'input-terminal',
          label: 'Companion pane…',
          summary: companionSummary,
          scope: 'Client companion pane · TUI settings document',
          freshness: configuredFreshness,
          description: 'Configure global companion pane open mode, host adapter, minimum column threshold, '
            + 'split width percentage, and per-panel right-split toggles. Values are stored in the TUI settings '
            + 'document; writes are refused while configuration is not current.',
          specialist: 'companion-pane',
          specialistAvailable: true,
        },
        // ── C2-R3: the Agent category's five real rows, in their FROZEN order
        //    (the detail descriptions keep the Permissions / Delegation /
        //    Execution policy grouping without adding focusable section rows).
        //    Each row reaches EXACTLY its own authority: a session-scoped
        //    official approval override, the Host permission default, the ONE
        //    official subagent model-selection section (twice) and the raw TUI
        //    settings document field.
        ...approvalRow,
        ...defaultPermissionRow,
        ...subagentRows,
        ...agentTeamDefaultRowOf(agentTeamDefault, configReadiness),
        ...auxiliaryModelsRowOf(auxiliaryDefault, configReadiness),
        {
          // The TUI-document field is the authority; the consumer
          // (`user-shell.ts` → `localShellSandboxPreferenceOf`) reads the SAME
          // raw value at the next `!`/`!!`. The consumer's bypass fallback is
          // stated as the runtime effect, never as a stored value.
          id: 'local-shell-sandbox',
          category: 'agent',
          label: 'User shell sandbox policy',
          summary: storedShellSandbox,
          ...doc === undefined || doc.localShellSandbox === undefined ? {} : { value: doc.localShellSandbox },
          scope: 'TUI settings document · Host user-shell execution policy',
          freshness: configuredFreshness,
          description: 'How Host-side user-shell execution runs your own ! / !! commands: '
            + 'Bypass runs them outside the dsh sandbox (the default when nothing is stored), Sandbox runs them '
            + 'under the DSH shell policy the Host really provides. This is the Host execution policy of the user '
            + 'shell, not the model\'s tool sandbox policy and not a permission preset. The next ! / !! uses it. '
            + 'Windows uses DSH\'s ACL sandbox with partial enforcement; Linux/macOS user-shell sandbox requires full enforcement.',
          // The persist-first writer refuses on a non-ready backend or an
          // unreadable document, so the row offers NO confirmable candidate in
          // those states while still reporting the raw stored fact.
          edit: {
            ...persistedOnlyEditOf(
              'local-shell-sandbox',
              LOCAL_SHELL_SANDBOX_CANDIDATES,
              doc?.localShellSandbox,
              doc !== undefined,
              shellSandboxRuntime,
              storedShellSandbox,
            ),
            ...configuredFreshness === 'ready' ? {} : { options: [] },
          },
        },
        {
          // SUX-01: the ONE Agent-loop single-value setting. It is edited INSIDE
          // the real Detail pane (its `id`/category/order/specialist tag stay the
          // documented internal identity); this row itself never writes anything.
          id: 'agent-loop',
          category: 'agent',
          label: 'Parallel tool calls',
          summary: agentLoopSettings.kind === 'ready'
            ? String(agentLoopSettings.effective.maxParallelToolCalls)
            : agentLoopSettings.kind === 'unavailable' ? 'Unavailable' : 'Unreadable',
          scope: 'Host profile · effective official settings',
          freshness: agentLoopSettings.kind === 'ready'
            ? configReadiness === 'ready' ? 'ready' : 'last-known'
            : agentLoopSettings.kind === 'unavailable' ? 'unavailable' : 'read-error',
          description: 'Maximum concurrent tool calls per Agent step. '
            + 'The next Agent step uses this value; already dispatched calls are unchanged.',
          specialist: 'agent-loop-settings',
        },
        {
          // The ONE built-in Visual tools switch: a Host-profile setting, not a
          // TUI preference. The row stays visible when the authority is
          // unavailable (the category exists), but `edit.options` is empty in
          // that case, so no Confirm can be painted or dispatched.
          id: 'visual-tools',
          category: 'tools',
          label: 'Visual tools',
          summary: visualToolsSummaryOf(visualTools),
          scope: 'DSH Host profile · every agent on this Host',
          freshness: visualToolsFreshness,
          description: 'Enable the built-in Chart and SVG tools for this DSH profile. '
            + 'Affects every agent using this Host profile, not just the TUI.',
          edit: visualToolsEditOf(visualTools, configReadiness),
        },
        {
          // FR5-B: the ONE Shell-execution numeric specialist entry. It edits
          // the Host-served model-tool executor row (POSIX Bash or Windows
          // PowerShell) — never the `!`/`!!` user-shell policy.
          id: 'shell-execution',
          category: 'tools',
          label: 'Shell execution',
          summary: shellExecutionSettings.kind === 'ready'
            ? `${formatShellSettingValue(shellExecutionSettings.effective.timeoutMs, 'ms')} · ${formatShellSettingValue(shellExecutionSettings.effective.maxOutputBytes, 'bytes')}`
            : `Active executor: ${shellExecutionSettings.kind === 'unavailable' ? 'Unavailable' : 'Unreadable'}`,
          scope: 'DSH Host profile · Host-served model-tool shell executor',
          freshness: shellExecutionSettings.kind === 'ready'
            ? configReadiness === 'ready' ? 'ready' : 'last-known'
            : shellExecutionSettings.kind === 'unavailable' ? 'unavailable' : 'read-error',
          description: 'Open the Shell execution group and stage the command timeout and per-stream output cap of the Host-served model-tool shell executor, then Save. '
            + 'Both fields are one revision-checked Host mutation; nothing is written before Save. New shell executions use them; a running subprocess keeps its current timeout. '
            + 'The executor row is chosen by the Host, not this client. This is not the ! / !! user-shell sandbox policy.',
          specialist: 'shell-execution-settings',
        },
        {
          id: 'startup-backend',
          category: 'general',
          label: 'Daemon setup',
          summary: 'reason' in daemonSetup ? 'Unavailable' : 'Manage OS service',
          scope: 'Local OS service · optional login startup',
          freshness: 'runtime',
          description: 'Read the current OS service status and manage optional installation, login autostart or removal where supported for this Profile. '
            + 'Running the daemon TUI does not require an OS service; setup never starts, stops or restarts the current Host.',
        },
        {
          // PR-A: the ONE Web UI row. It is a NAVIGATION row whose page owns
          // BOTH Web authorities: the CURRENT Host listener (runtime controls)
          // and the persisted next-Split-Host-start preference. The summary is a
          // fixed statement of that shape, not a Host read: the workspace
          // snapshot starts no RPC, and the page reads the Host on its first
          // really-painted frame.
          id: 'web-ui',
          category: 'general',
          label: 'Web UI',
          summary: 'Live control · next Host start',
          scope: 'DSH Host · running Split Host Web frontend; profile preference for the next start',
          freshness: 'runtime',
          description: 'Enable, disable, open or copy the link of the official Web frontend of the running Split Host, '
            + 'and set whether a new Split Host starts it automatically. The two facts have separate authorities: '
            + 'the runtime controls change only the current Host, and the preference changes only the next start.',
          specialist: 'web-ui',
        },
        {
          // PR-B: the ONE ACP access row. It is a NAVIGATION row whose page
          // owns BOTH ACP authorities: the CURRENT Host listener (runtime
          // controls) and the persisted next-Split-Host-start preference. The
          // summary is a fixed statement of that shape, not a Host read: the
          // workspace snapshot starts no RPC, and the page reads the Host on
          // its first really-painted frame.
          id: 'acp-access',
          category: 'general',
          label: 'ACP access',
          summary: 'Live listener · next Host start · client setup',
          scope: 'local Split Host ACP listener · next-start Profile preference',
          freshness: 'runtime',
          description: 'Control the local ACP v1 listener of the running Split Host, copy the ACP stdio '
            + 'client command, and set whether a new Split Host starts the listener automatically. The runtime controls '
            + 'change only the current Host; the preference changes only the next start.',
          specialist: 'acp-access',
        },
        {
          // PR-3A: the ONE Remote access row. It is a NAVIGATION row whose
          // page owns the CURRENT Host network/reachability state (through
          // the semantic RemoteAccessPort) and the persisted next-Host-start
          // network preference. The summary is a fixed statement of that
          // shape, not a Host read: the workspace snapshot starts no RPC, and
          // the page reads the Host on its first really-painted frame.
          id: 'remote-access',
          category: 'general',
          label: 'Remote access',
          summary: 'Live network status · next Host start',
          scope: 'DSH Host · running network/reachability state; profile preference for the next start',
          freshness: 'runtime',
          description: 'Inspect the running Split Host network and reachability state, copy a remote TUI login link, '
            + 'and edit the network preference for the next Host start: bind host, port, public URL and trusted hosts. '
            + 'Copy login link does not require the Web UI to be enabled.',
          specialist: 'remote-access',
        },
        ...sessionLogUploadRowOf(sessionLogUpload, configReadiness),
        {
          // C2-R4: the ONE discoverable entry to the Web provider settings
          // page. It opens the embedded `WebSettingsPage` in THIS workspace's
          // lease/body (the same specialist mechanism the Agent allowlist row
          // uses) — never a second overlay. The row
          // deliberately carries NO `edit`: its six fields are written by the
          // page's own explicit confirms, not by a scalar workspace candidate.
          id: WEB_LAUNCHER_ROW_ID,
          category: 'tools',
          label: WEB_SETTINGS_PAGE_TITLE,
          ...webWorkspaceRowFacts(),
          scope: 'Host Web provider settings',
          specialist: 'web-settings',
        },
        ...(mcpServersRow === undefined ? [] : [mcpServersRow]),
        ...(computerUseRow === undefined ? [] : [computerUseRow]),
        // C2-R6: the registry's live directory IS the row list. Every record is
        // projected in the Registry's own global order (order ASC, id ASC); the
        // command layer never groups or re-sorts, because the plugin GROUPS are
        // a display projection the workspace derives from `extensionOwner`.
        // Without a live row there is no Extensions category at all (the panel
        // derives it from `extensionCount`), so no empty page can be painted.
        ...extensionRecords.map(record => {
          // R8-E PR-4: mode decides the writer, never a row-id prefix or a
          // user-supplied string. A persisted record reuses the exact same
          // `ext-setting:<id>` row identity and the existing Choice/Confirm.
          if (record.mode === 'persisted') return persistedExtensionRowOf(record)
          const id = `ext-setting:${record.id}` as const
          const choices = record.values
          return {
            id,
            category: 'extensions' as const,
            label: record.label,
            summary: record.currentValue,
            value: record.currentValue,
            scope: `Extension runtime · ${record.owner}`,
            // Read from this process's registry, so it never inherits the TUI
            // document's readiness: the registration is either live or absent.
            freshness: 'runtime' as const,
            description: `Registered at runtime by ${record.owner} (id ${record.id}). `
              + (choices.length === 0
                ? 'This setting registered no selectable values, so Settings shows it read-only. '
                : 'Choosing a value applies it to the running extension. ')
              + 'The value is read live from the in-process extension settings registry; it is not stored in the TUI settings document.',
            extensionOwner: record.owner,
            extensionRegistrationToken: record.registrationToken,
            // A registration with NO selectable values is READ-ONLY: the Stable
            // contribution has no freeform text field, and `onChange` existing
            // never authorizes inventing one. The token above rides the ROW only
            // (never the edit), so there is ONE registration snapshot field.
            ...choices.length === 0 ? {} : {
              edit: {
                field: id,
                primary: 'runtime' as const,
                options: choices.map(choice => ({
                  value: choice,
                  label: choice,
                  available: true,
                  current: choice === record.currentValue,
                })),
                runtime: record.currentValue,
                persisted: 'Not applicable · extension runtime',
              },
            },
          }
        }),
      ],
    }
  }

  /**
   * `/settings` — enter the readonly fullscreen Settings workspace. It is the
   * ONE settings surface: every migrated row, the Web page, the Extensions rows
   * and the specialist pages are edited in this same lease, and no retired
   * complete editor is reachable from it. `/status` is its real alias.
   */
  const registerSettings = (): void => {
    // C5: `/status` is a REAL alias of `/settings` — the same handler, same
    // workspace, same initial About focus. It is not a second command: the
    // alias registers through the shared `registerTuiCommand` seam, so the
    // Host compatibility mirror, completion catalog and busy gate all see
    // both names while this registrar remains the ONLY registration site.
    registerTuiCommand({
      name: 'settings',
      description: 'Open the TUI settings workspace',
      aliases: ['status'],
      aliasDescriptions: {
        status: 'Show the Settings About and Session status (alias of /settings)',
      },
      handler: () => {
        // The workspace paints immediately (its Web row starts at `Loading…`);
        // the Host Web read then refreshes THAT panel generation (§B3.4).
        openSettingsWorkspaceAt()
        return { kind: 'success' }
      },
    })
  }

    // `/footer` — the interactive footer configurator (plan M3): LOCAL +
    // SESSIONLESS (usable before any session exists — the preview shows
    // placeholders/unavailable items and the config stays editable). The
    // panel is a hierarchical editor; the save paths (S, the "Save changes"
    // row, "Save & Exit") validate + persist + apply through ONE awaited
    // onSave — the overlay closes only on success (PR E). Enter is a
    // navigation key, and Esc walks back page by page: a clean selector
    // closes without touching the active layout, a dirty one asks first.
    //
    // `/statusline` is a deliberate alias (approved): other agents (and
    // users coming from tools that name this surface "statusline") reach
    // the SAME configurator through it. The name is a PREFIX-neighbor of
    // `/status` — the AGENTS near-synonym rule usually forbids that, and it
    // stays forbidden for NEW independent commands — but all three are
    // EXPLICIT aliases: `/status` is the `/settings` alias (About/Session
    // status) and `/statusline` is the `/footer` alias, so the pairing is
    // unambiguous. The completion catalog marks both aliases. The alias
    // rides the same LOCAL/SESSIONLESS ownership sets, so it never steers
    // while busy.
  /**
   * C2-R5: build the ONE same-lease Footer layout page. The model/catalog/
   * composer composition is the command-owned one the old `/footer` handler
   * used; the app supplies only its live preview dependencies and mounts the
   * panel inside the already-leased Settings body. The save chain is the SAME
   * persist-first transaction: validate the draft, re-read the USER raw layer at
   * the queue head, replace the document, apply the runtime ONLY from the
   * completed write, then close through `done`.
   */
  function createFooterWorkspacePage(
    done: () => void,
    _onAuthoritativeChange: () => void,
  ): import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined {
    const settings = runner.tuiSettings
    let doc: TuiSettingsDoc | undefined
    if (settings !== undefined) {
      try {
        doc = settings.get()
      } catch (error) {
        runner.diag.warn('footer configurator read', { error: safeErrorMessage(error) })
        return undefined
      }
    }
    const sessionOnly = settings === undefined
    // The page starts from the CURRENT EFFECTIVE layout: the persisted custom
    // layout when active, else whatever the composer renders right now —
    // getEffectiveFooterLayout() maps the active MODE (default/compact/custom).
    // Keeping the compact mode here is what stops an unchanged save from
    // silently becoming the full two-row default.
    const persisted = doc !== undefined && doc.footer === 'custom' ? parseFooterLayout(doc.footerLayout) : undefined
    const initial = persisted !== undefined && isFooterLayout(persisted)
      ? persisted
      : app.getEffectiveFooterLayout()
    // Layer the draft catalog over the live app registry. Unsaved create / edit /
    // rename / delete operations stay inside this catalog, so Esc cannot mutate
    // the active footer or its persisted definitions.
    const registry = new FooterItemRegistry(app.getFooterItemRegistry())
    const customItems = new FooterCustomItemCatalog(app.getFooterCustomItems())
    // PR D preview contract: the preview NEVER executes a command. A draft
    // command item shows the committed cache ONLY while its definition is
    // unchanged, and the dim `[command]` placeholder otherwise.
    customItems.setCommandValueSource({
      value: (id) => {
        const draft = customItems.get(id)
        if (draft === undefined || draft.kind !== 'command') return undefined
        const committed = app.getFooterCustomItems().find(item => item.id === id)
        if (committed === undefined || !sameFooterCustomItem(draft, committed)) return { kind: 'placeholder' }
        const text = app.getFooterCommandItemValue(id)
        return text === undefined ? { kind: 'placeholder' } : { kind: 'value', text }
      },
    })
    registry.setCustomSource(customItems)
    const composer = new FooterComposer(registry)
    const model = new FooterConfiguratorModel(initial, registry, customItems)
    let page: ReturnType<TuiApp['createFooterConfiguratorPanel']> | undefined
    page = app.createFooterConfiguratorPanel({
      model,
      registry,
      composer,
      sessionOnly,
      onSave: async (layout, draftCustomItems) => {
        // RESOLVE = persisted/ session-applied AND the runtime applied (the page
        // then closes); THROW = failed — the page stays open with the draft intact,
        // and THIS layer owns the user-facing notify.
        const parsed = parseFooterLayout(layout)
        if (!isFooterLayout(parsed)) {
          app.notify(`footer layout invalid: ${parsed.message}`, 'error')
          throw new Error(`footer layout invalid: ${parsed.message}`)
        }
        const customResult = parseFooterCustomItems(draftCustomItems ?? [])
        if (customResult.invalidCount > 0 || customResult.items.length !== (draftCustomItems ?? []).length) {
          app.notify('custom footer items invalid', 'error')
          throw new Error('custom footer items invalid')
        }
        const savedCustomItems = customResult.items.map(item => ({ ...item }))
        if (sessionOnly) {
          // No settings backend: the memory commit IS the save (PR E §9.3), and
          // the page states `Not persisted (session only)` rather than claiming a
          // document write.
          if (app.isDisposed()) return
          app.setFooterCustomItems(savedCustomItems)
          runner.applyFooterSettings({ footer: 'custom', footerLayout: parsed, footerCustomItems: savedCustomItems }, savedCustomItems)
          if (page === undefined || page.isDisposed()) return
          app.notify('footer layout saved for this session only', 'info')
          done()
          return
        }
        const currentSettings = runner.tuiSettings
        if (currentSettings === undefined) throw new Error('settings service unavailable')
        try {
          await serializeTuiSettingsMutation(currentSettings, async () => {
            if (app.isDisposed()) return
            // `/footer` intentionally edits the custom-definition collection,
            // but it only owns the v1 text entries this client understands.
            // Re-read the detached USER value at the commit point so queued saves
            // do not erase intervening future data.
            const raw = runner.config.footerCustomItems.rawForPersistence()
            if (raw.kind === 'unavailable') {
      throw Object.assign(
        new Error('custom footer definitions unavailable; settings write aborted'),
        { code: SETTINGS_WRITE_NOT_DISPATCHED_CODE },
      )
    }
            const persistedCustomItems = mergeFooterCustomItemsForSave(raw.value, savedCustomItems)
            await currentSettings.replace({
              ...currentSettings.get(),
              footer: 'custom',
              footerFallbackMode: 'custom',
              footerLayout: parsed,
              footerCustomItems: persistedCustomItems,
            })
          })
        } catch (error) {
          // A failed write changed nothing: the notice states the failure to
          // the still-running app even when the page that started it is gone.
          if (!app.isDisposed()) {
            app.notify(`footer layout save failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
          }
          throw error
        }
        if (app.isDisposed()) return
        // The DOCUMENT write succeeded, so the runtime must follow the authority
        // even when the page that started the save was torn down meanwhile
        // (forced workspace close, a question/approval takeover). The page
        // lifetime fences the page's OWN UI (notify + return), never the
        // business transaction this command owns.
        app.setFooterCustomItems(savedCustomItems)
        runner.applyFooterSettings({ footer: 'custom', footerLayout: parsed, footerCustomItems: savedCustomItems }, savedCustomItems)
        if (page === undefined || page.isDisposed()) return
        app.notify('footer layout saved', 'info')
        done()
      },
      onCancel: () => {
        // Clean Save / Discard & Exit / Esc: close WITHOUT writing. The live
        // preview never touched the active layout.
        done()
      },
    })
    return page
  }

  /** C2-R5: build the ONE same-lease Keyboard shortcuts page over the EXISTING
   *  `createKeybindingEditorPanel` (the same controller/projector/recorder). A
   *  successful mutation refreshes the row summary from the controller's own
   *  read; `done` returns to the Input & Terminal row. */
  function createKeybindingsWorkspacePage(
    done: () => void,
    onAuthoritativeChange: () => void,
    initialFilter: KeybindingEditorFilter = 'all',
    notifyOnFailure = true,
    onFailure?: (error: unknown) => void,
  ): import('../panels/settings-workspace-panel.ts').EmbeddedSpecialistPage | undefined {
    return createKeybindingEditorPanel(done, () => { onAuthoritativeChange() }, initialFilter, notifyOnFailure, onFailure)
  }

  const registerFooter = (): void => {
    registerTuiCommand({
      name: 'footer',
      description: 'Configure the footer layout interactively',
      aliases: ['statusline'],
      handler: async () => {
        // C2-R5: `/footer` (and its `/statusline` alias) is a TYPED DEEPLINK into
        // the ONE fullscreen Settings workspace — never a second overlay. A
        // present-but-unreadable document is a real command error, not a fake page.
        const settings = runner.tuiSettings
        if (settings !== undefined) {
          try {
            settings.get()
          } catch (error) {
            return { kind: 'error', text: `could not open the footer layout editor: ${safeErrorMessage(error)}` } as CommandResult
          }
        }
        let handle: import('../../tui-app.ts').SettingsWorkspaceHandle
        try {
          handle = openSettingsWorkspaceWith({
            initialRowId: 'footer-configurator',
            initialSpecialist: 'footer-configurator',
          })
        } catch (error) {
          return { kind: 'error', text: `could not open the settings workspace: ${safeErrorMessage(error)}` } as CommandResult
        }
        const settlement = await handle.whenInitialSpecialistSettled()
        if (!settlement.ok) {
          handle.close()
          return { kind: 'error', text: `could not open the footer layout editor: ${settlement.reason}` } as CommandResult
        }
        return { kind: 'success' }
      },
    })

    // `/display` is the canonical LOCAL + SESSIONLESS display control. It is
    // usable before the first session and every mutation goes through the
    // runner's canonical setter.
  }
  const registerDisplay = (): void => {
    registerOne({
      name: 'display',
      description: 'Set the transcript display preset',
      input: { hint: '[full|focus|compact|status]' },
      handler: (invocation) => {
        const verb = invocation.rawInput.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        const report = (text: string): { kind: 'success'; text: string } => {
          app.notify(text, 'info')
          return { kind: 'success', text }
        }
        if (verb === '' || verb === 'status') return report(`Display: ${runner.displayPreset()}.`)
        if (verb === 'full' || verb === 'focus' || verb === 'compact') {
          const result = applyDisplayPreset(runner, verb)
          if (result.kind === 'unsupported') return { kind: 'error', text: `Display preset "${verb}" is not available in this build.` }
          return report(`Display: ${verb}.`)
        }
        return { kind: 'error', text: `unknown /display verb "${verb}" (full|focus|compact|status)` }
      },
    })

    // `/focus` is the compatibility adapter over the canonical display state.
  }
  const registerFocus = (): void => {
    registerOne({
      name: 'focus',
      description: 'Toggle Focus display (intermediate activity folds into a live Thought block)',
      input: { hint: '[on|off|toggle|status]' },
      handler: (invocation) => {
        const verb = invocation.rawInput.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        const enabled = runner.displayPreset() === 'focus'
        // The command feedback is a transient notify (the same pattern as
        // /reload): a sessionless local command writes no command/done card,
        // so the success text must be surfaced HERE or the toggle would be
        // silent.
        const report = (text: string): { kind: 'success'; text: string } => {
          app.notify(text, 'info')
          return { kind: 'success', text }
        }
        if (verb === '' || verb === 'toggle') {
          applyDisplayPreset(runner, enabled ? 'full' : 'focus')
          return report(`Focus mode ${enabled ? 'off' : 'on'}.`)
        }
        if (verb === 'on') {
          if (enabled) return report('Focus mode is on.')
          applyDisplayPreset(runner, 'focus')
          return report('Focus mode on.')
        }
        if (verb === 'off') {
          if (runner.displayPreset() === 'full') return report('Focus mode is off.')
          applyDisplayPreset(runner, 'full')
          return report('Focus mode off.')
        }
        if (verb === 'status') {
          return report(`Focus mode is ${enabled ? 'on' : 'off'}.`)
        }
        return { kind: 'error', text: `unknown /focus verb "${verb}" (on|off|toggle|status)` }
      },
    })
  }
  /** The conflicts-only degraded receipt: the typed Settings page could not be
   *  opened, so the message names the real cause AND the CURRENT runtime
   *  conflict records (read fresh from the Manager — never the count cached
   *  before the open attempt). It returns an error result even when the
   *  runtime keymap is conflict-free: the editor really did not open. */
  const reportConflictDegraded = (reason: string): CommandResult => {
    const conflicts = app.keybindingsManager().snapshot().conflicts
    const lines = [`Could not open Keyboard shortcuts: ${reason}. Runtime keybinding conflict records: ${conflicts.length}.`]
    if (conflicts.length === 0) {
      lines.push('No conflicts in the current runtime keymap; the Settings editor is unavailable.')
    } else {
      for (const conflict of conflicts) {
        lines.push(`- ${formatKeyId(conflict.key)}: ${conflict.actions
          .map(action => `${action.action} (${action.scope}, ${action.source})`)
          .join(' vs ')}`)
      }
    }
    const message = lines.join('\n')
    // The visible owner is the submission route itself: the sessionless local
    // route publishes returned errors once, and the card-less Remote branch
    // recognises this exact receipt prefix under its captured-scope fence.
    // Notifying from the handler would bypass that currentness and duplicate
    // the sessionless notice.
    return { kind: 'error', text: message }
  }

  /** The ONE typed Keyboard shortcuts entry. Both the ordinary page and the
   *  conflicts view take the SAME Settings lease and mount the SAME editor;
   *  only the initial transient filter differs. The ordinary path keeps its
   *  exact pre-PR2 failure texts. */
  const openKeyboardShortcuts = async (initialFilter: KeybindingEditorFilter): Promise<CommandResult> => {
    const settings = runner.tuiSettings
    if (settings === undefined) {
      return initialFilter === 'conflicts'
        ? reportConflictDegraded('the settings service is unavailable')
        : { kind: 'error', text: 'settings service unavailable' }
    }
    try {
      settings.get()
    } catch (error) {
      return initialFilter === 'conflicts'
        ? reportConflictDegraded(`the settings document could not be read: ${safeErrorMessage(error)}`)
        : { kind: 'error', text: `could not open keyboard shortcuts: ${safeErrorMessage(error)}` }
    }
    let handle: import('../../tui-app.ts').SettingsWorkspaceHandle
    let pageFailure: unknown
    try {
      handle = openSettingsWorkspaceWith({
        initialRowId: 'keyboard-shortcuts',
        initialSpecialist: 'keybindings',
        ...(initialFilter === 'conflicts'
          ? {
            initialKeybindingsFilter: 'conflicts' as const,
            onKeybindingsPageFailure: (error: unknown) => { pageFailure = error },
          }
          : {}),
      })
    } catch (error) {
      return initialFilter === 'conflicts'
        ? reportConflictDegraded(`the Settings workspace could not be opened: ${safeErrorMessage(error)}`)
        : { kind: 'error', text: `could not open the settings workspace: ${safeErrorMessage(error)}` }
    }
    const settlement = await handle.whenInitialSpecialistSettled()
    if (!settlement.ok) {
      handle.close()
      const reason = pageFailure === undefined ? settlement.reason : safeErrorMessage(pageFailure)
      return initialFilter === 'conflicts'
        ? reportConflictDegraded(`the Keyboard shortcuts page could not be created: ${reason}`)
        : { kind: 'error', text: `could not open keyboard shortcuts: ${reason}` }
    }
    return { kind: 'success' }
  }

  const registerKeybindings = (): void => {
    registerOne({
      name: 'keybindings',
      description: 'Edit keyboard shortcuts (conflicts / reload / reset)',
      input: { hint: '[conflicts|reload|reset]' },
      handler: async (invocation) => {
        const verb = invocation.rawInput.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        const keybindings = app.keybindingsManager()
        if (verb === 'conflicts') {
          // A typed same-lease deeplink into the EXISTING Keyboard shortcuts
          // page, initially in its Conflicts view. Zero runtime conflict
          // records still open the page (it may show an empty state); only a
          // real failure to open the SAME page takes the degraded receipt.
          return openKeyboardShortcuts('conflicts')
        }
        if (verb === 'reload') {
          const settings = runner.tuiSettings
          // The reload seam needs a settings document (review round 35:
          // without the backend, "reading the defaults" would be a lie —
          // mirror /keybindings reset's explicit refusal so a degraded /
          // Remote backend cannot misrepresent an absent settings service
          // as a successful defaults read).
          if (settings === undefined) return { kind: 'error', text: 'settings service unavailable' }
          // Re-validate the settings document and rebuild the keymap
          // (fail-soft: bad entries are diagnostics, never a crash). Failures
          // are two distinct classes: a READ/PARSE failure (settings.get() or
          // parseUserKeybindings) leaves the previous keymap intact — the
          // last-known-good configuration stays active — whereas a throw
          // AFTER the rebuild (the post-rebuild UI invalidation — the
          // rebuild is keymap-first, invalidate-last) leaves the NEW keymap
          // active, so the diagnostic must not claim a rollback either.
          // Neither class may throw out of the handler
          // (review round 28: reload is now the ONLY reload seam, so its
          // fail-soft contract must match the startup application).
          return serializeTuiSettingsMutation(settings, (): CommandResult => {
            try {
              const parsed = parseUserKeybindings(settings.get().keybindings)
              for (const message of parsed.diagnostics) runner.diag.warn('keybindings', { message })
              keybindings.setUserConfiguration(parsed)
            } catch (error: unknown) {
              const message = safeErrorMessage(error)
              runner.diag.warn('keybindings', { error: message, message: 'keybindings reload failed — the error may come from the post-rebuild UI invalidation, so the keymap may already be rebuilt' })
              app.notify(`keybindings reload failed: ${message}`, 'error')
              return { kind: 'error', text: `keybindings reload failed: ${message}` }
            }
            app.notify('Keybindings reloaded.', 'info')
            return { kind: 'success', text: 'Keybindings reloaded.' }
          })
        }
        if (verb === 'reset') {
          const settings = runner.tuiSettings
          if (settings === undefined) return { kind: 'error', text: 'settings service unavailable' }
          // The whole reset is guarded — INCLUDING the initial read (review
          // round 30): a throwing first `get()` must not escape the handler;
          // it reports an error and the running keymap stays untouched.
          return serializeTuiSettingsMutation(settings, async (): Promise<CommandResult> => {
            try {
              // The outer serializeTuiSettingsMutation call owns the whole
              // transaction. Read and build the reset document only after all
              // earlier footer/focus/fullscreen writes have settled, then
              // persist it as the single next whole-document commit point.
              const doc = { ...withUserFooterCustomItems(settings.get(), runner.config) } as Record<string, unknown>
              delete doc.keybindings
              // Await the persistence write: the command result reflects the
              // ACTUAL outcome (a failed write must not report success — review
              // finding). The handler may return a Promise<CommandResult>.
              // NOTE (review round 35): after a successful write there is
              // deliberately NO second `settings.get()`. The reset doc is
              // already the canonical projection (the `keybindings` field was
              // deleted above), so the runtime is rebuilt from THAT local
              // state — `parseUserKeybindings(doc.keybindings)` — never from
              // a second Host read. A post-write read could fail (leaving the
              // disk reset but the runtime claiming "reset failed"), and a
              // Remote adapter must not be a GET → PUT → GET round trip:
              // reset is write + local projection.
              await settings.replace(doc as unknown as import('../../runtime/config-port.ts').TuiSettingsDoc)
              // Apply the cleared configuration NOW: with the automatic
              // settings watch removed (review round 28 — the reload seam is
              // explicit), a reset that only persisted would leave the
              // RUNNING keymap with the old overrides until a manual
              // /keybindings reload. The reset is a full reset: persist AND
              // rebuild from the cleared document.
              const parsed = parseUserKeybindings(doc.keybindings)
              for (const message of parsed.diagnostics) runner.diag.warn('keybindings', { message })
              keybindings.setUserConfiguration(parsed)
              app.notify('Keybindings reset to defaults.', 'info')
              return { kind: 'success', text: 'Keybindings reset to defaults.' }
            } catch (error: unknown) {
              const message = safeErrorMessage(error)
              runner.diag.warn('keybindings', { error: message })
              app.notify(`keybindings reset failed: ${message}`, 'error')
              return { kind: 'error', text: `keybindings reset failed: ${message}` }
            }
          })
        }
        // C2-R5: bare /keybindings is a TYPED DEEPLINK into the SAME full-screen
        // Settings keyboard shortcuts page. A missing/unreadable settings document
        // is a real command error — no fake page and no legacy overlay.
        return openKeyboardShortcuts('all')
      },
    })
  }
  /** The ONE `/login` / `/logout` navigation entry. It maps the shared
   *  semantic destination onto the Settings workspace; no credential write is
   *  performed here. */
  /**
   * `/plugins` deep link: the ONE Settings lease, `Plugins` selected and the
   * keyboard on the Plugin List. No About read is started here (the panel's
   * About entry hook owns the real entry when the user browses About later) and
   * no separate Plugin screen is ever leased.
   */
  const openPluginsWorkspace = (): CommandResult => {
    if ((app as unknown as import('../../tui-app.ts').TuiApp | undefined) === undefined) {
      return {
        kind: 'error',
        text: 'the Settings Plugins workspace is not available in this renderer',
      }
    }
    try {
      openSettingsWorkspaceWith({ initialCategory: 'plugins' })
    } catch (error) {
      return {
        kind: 'error',
        text: `could not open the settings workspace: ${safeErrorMessage(error)}`,
      }
    }
    return { kind: 'success' }
  }

  /**
   * PR-A `/web`: the ONE typed deep link into `Settings · Host · Web UI`. The
   * SAME Settings lease is taken (no overlay, no second screen); the command
   * awaits the page's first really-painted mount and reports the real failure
   * instead of falling back to the Rows level. Direct and Remote both reach the
   * page: on Direct the page states the real `Unavailable · Split Host only`
   * capability and offers no runtime action.
   */
  const openWebUiWorkspace = async (): Promise<CommandResult> => {
    let handle: import('../../tui-app.ts').SettingsWorkspaceHandle
    try {
      handle = openSettingsWorkspaceWith({ initialRowId: 'web-ui', initialSpecialist: 'web-ui' })
    } catch (error) {
      return { kind: 'error', text: `could not open the settings workspace: ${safeErrorMessage(error)}` }
    }
    const settlement = await handle.whenInitialSpecialistSettled()
    if (!settlement.ok) {
      handle.close()
      return { kind: 'error', text: `could not open Web UI: ${settlement.reason}` }
    }
    return { kind: 'success' }
  }

  /**
   * PR-B `/acp`: the ONE typed deep link into `Settings · Host · ACP access`.
   * The SAME Settings lease is taken (no overlay, no second screen); the
   * command awaits the page's first really-painted mount and reports the real
   * failure instead of falling back to the Rows level. Direct and Remote both
   * reach the page: on Direct the page states the real
   * `Unavailable · Split Host only` capability and offers no runtime action.
   */
  const openAcpAccessWorkspace = async (): Promise<CommandResult> => {
    let handle: import('../../tui-app.ts').SettingsWorkspaceHandle
    try {
      handle = openSettingsWorkspaceWith({ initialRowId: 'acp-access', initialSpecialist: 'acp-access' })
    } catch (error) {
      return { kind: 'error', text: `could not open the settings workspace: ${safeErrorMessage(error)}` }
    }
    const settlement = await handle.whenInitialSpecialistSettled()
    if (!settlement.ok) {
      handle.close()
      return { kind: 'error', text: `could not open ACP access: ${settlement.reason}` }
    }
    return { kind: 'success' }
  }

  const openAuthWorkspace = (destination: AuthDestination): CommandResult => {    if (destination.kind === 'error') return { kind: 'error', text: destination.message }
    if ((app as unknown as import('../../tui-app.ts').TuiApp | undefined) === undefined) {
      return {
        kind: 'error',
        text: 'the Settings Models/Account workspace is not available in this renderer',
      }
    }
    try {
      if (destination.kind === 'account') {
        openSettingsWorkspaceWith({
          initialCategory: 'account',
          initialAccountView: { view: destination.view },
        })
      } else {
        openSettingsWorkspaceWith({
          initialCategory: 'models',
          initialModelsView: modelsInitialOf(destination),
        })
      }
    } catch (error) {
      return {
        kind: 'error',
        text: `could not open the settings workspace: ${safeErrorMessage(error)}`,
      }
    }
    return { kind: 'success' }
  }

  return {
    registerSettings,
    registerFooter,
    registerDisplay,
    registerFocus,
    registerKeybindings,
    openAuthWorkspace,
    openPluginsWorkspace,
    openWebUiWorkspace,
    openAcpAccessWorkspace,
  }
}

/** Map one resolved Models destination onto the page's initial view. */
function modelsInitialOf(destination: Exclude<AuthDestination, { kind: 'account' } | { kind: 'error' }>): ModelsInitialView {
  switch (destination.view) {
    case 'list': return { view: 'list' }
    case 'provider': return { view: 'provider', route: destination.route }
    case 'reference': return {
      view: 'reference',
      ref: destination.ref,
      ...(destination.label === undefined ? {} : { label: destination.label }),
    }
    case 'add-provider': return {
      view: 'add-provider',
      ...(destination.route === undefined ? {} : { route: destination.route }),
    }
    case 'logout-list': return { view: 'logout-list' }
    case 'logout': return { view: 'logout', target: destination.target }
  }
}
