/**
 * Host-only readiness audit for the M4-B1 process entry.
 *
 * The entry boots the ordinary DSH profile through the real launcher
 * (`@deepseek-ai/dsh/profile-boot`). This module runs after that boot and owns
 * only the Host verdict: the shared Remote Host prerequisite set must be live,
 * the B1-only Connection/API-remotes rows must be the sole active owners, the
 * base Gateway must be active exactly once, the ONE official Workspace registry
 * and Workspace Controller rows must be the sole owners of their packages (the
 * controller with a real `workspace` Typert binding), the loopback webserver
 * must be bound, and the TUI/Client-UI rows the Host-only overlay disables must
 * not be active. The built-in Host Runtime owns and verifies the private Typert
 * bindings before publishing its readiness marker; this audit requires that
 * marker and the live required services without repeating the private binding
 * roster. It never composes a second Host graph.
 *
 * @module app/remote-process/host-bootstrap
 */

import { symbols, type Context } from '@deepseek-ai/cordis'
import {
  assertRemoteHostPrerequisites,
  REMOTE_HOST_PREREQUISITE_SERVICES,
} from '../remote/host-prerequisites.ts'
import { PI_TUI_HOST_READY_SERVICE } from '../host/host-runtime-ready.ts'
import { PI_TUI_FILE_REFERENCES_NAMESPACE } from '../../runtime/remote/pi-tui-file-reference-contract.ts'
import { PI_TUI_TERMINAL_PROGRESS_NAMESPACE } from '../../runtime/remote/pi-tui-terminal-progress-contract.ts'
import { PI_TUI_WEB_ACCESS_NAMESPACE } from '../../runtime/remote/pi-tui-web-access-contract.ts'
import { PI_TUI_REMOTE_ACCESS_NAMESPACE } from '../../runtime/remote/pi-tui-remote-access-contract.ts'
import { PI_TUI_REMOTE_CLIENT_NAMESPACE } from '../../runtime/remote/pi-tui-remote-client-contract.ts'
import { isConcreteBindHost, parseLocalBindOrigin } from '../../runtime/remote/network-policy.ts'
import { PI_TUI_ACP_ACCESS_NAMESPACE } from '../../runtime/remote/pi-tui-acp-access-contract.ts'
import { PI_TUI_SKILLS_NAMESPACE } from '../../runtime/remote/pi-tui-skills-contract.ts'
import { PI_TUI_AUTHORIZATION_NAMESPACE } from '../../runtime/remote/pi-tui-authorization-contract.ts'
import { PI_TUI_CREDENTIAL_RECORDS_NAMESPACE } from '../../runtime/remote/pi-tui-credential-records-contract.ts'
import { PI_TUI_SESSION_POLICY_NAMESPACE } from '../../runtime/remote/pi-tui-session-policy-contract.ts'
import { PI_TUI_DEFAULT_MODEL_NAMESPACE } from '../../runtime/remote/pi-tui-default-model-contract.ts'
import { PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE } from '../../runtime/remote/pi-tui-native-contributions-contract.ts'
import { PI_TUI_SCOPED_CONTRIBUTIONS_OWNER } from './local-scoped-contributions.ts'

/** Cordis `FiberState.ACTIVE` (the enum is a const enum with no runtime value). */
const FIBER_ACTIVE = 2

/** Loader rows that must never be active in the Host-only process. */
const FORBIDDEN_HOST_ENTRY_IDS = ['tui-app', 'pi-tui-extension-host', 'pi-tui-builtins'] as const

/** Minimal structural view of one Loader entry. */
interface LoaderEntryLike {
  readonly options: { readonly id: string; readonly name: string; readonly disabled?: boolean }
  readonly fiber?: { readonly state: number; readonly uid?: number }
}

/** Minimal structural view of the running Loader service. */
interface LoaderLike {
  entries(): Iterable<LoaderEntryLike>
  await(): Promise<unknown>
}

function loaderOf(context: Context): LoaderLike {
  const loader = (context as unknown as { readonly loader?: LoaderLike }).loader
  if (loader === undefined) throw new Error('local host entry: the booted profile has no Loader service')
  return loader
}

/** Structural view of the mounted root-owned Host Runtime fiber. */
export interface RootRuntimeOwnerFiberLike {
  readonly state: number
  readonly uid: number | null
  readonly parent?: { readonly fiber?: unknown }
}

/** Mounted root-owned Host Runtime identity passed from the Host entry. */
export interface RootRuntimeOwnerFacts {
  readonly fiber: RootRuntimeOwnerFiberLike
  readonly plugin: unknown
}

/** Verified qualification projection of the root-owned Host Runtime. */
export interface RootRuntimeOwnerStatus {
  readonly fiberUid: number
  readonly parentFiberUid: number
  readonly state: 'active'
}

/** The Host-only readiness facts reported to the qualification launcher. */
export interface HostEntryStatus {
  readonly processRole: 'host'
  readonly pid: number
  readonly processStartIdentity?: string
  readonly phase: 'ready'
  readonly fiberOwner: 'dsh-profile-root'
  readonly rootFiberUid?: number
  readonly rootRuntimeOwner: RootRuntimeOwnerStatus
  readonly transport: 'listening'
  readonly sessionOpen: false
  readonly profile: string
  readonly services: Record<string, boolean>
  readonly terminalProgressWatches: number
  /** Live private Skills invalidation subscriptions on THIS Host. */
  readonly skillInvalidationWatches: number
  /** Live private provider-authorization attempts on THIS Host. */
  readonly authorizationAttempts: number
  readonly ownerEntries: Record<string, readonly string[]>
  /**
   * Per-row Loader facts. `fiberUid` is the CURRENT Loader fiber identity of
   * that row, read straight from the live `loader.entries()` object; it is a
   * qualification diagnosis only (never an authentication, compatibility or
   * admission input) and lets a Client-only surface revision prove that the
   * Host rows were not re-mounted.
   */
  readonly entries: ReadonlyArray<{ id: string; name: string; state: string; fiberUid?: number }>
  readonly forbiddenActive: readonly string[]
  readonly webServer?: { host: string; port: number }
}

/** A stable label for one fiber state, or `absent` for a disabled/never-started row. */
function fiberStateLabel(entry: LoaderEntryLike): string {
  const state = entry.fiber?.state
  if (state === undefined) return 'absent'
  if (state === FIBER_ACTIVE) return 'active'
  return `state-${String(state)}`
}

/** Minimal structural view of one Typert Gateway binding. */
interface TypertBindingLike {
  readonly serviceKey?: unknown
  readonly namespace?: unknown
}

/** Minimal structural view of the private terminal-progress watch registry. */
interface TerminalProgressRecordLike {
  readonly subscribers?: ReadonlySet<unknown>
}

interface TerminalProgressServiceLike {
  readonly records?: ReadonlyMap<string, TerminalProgressRecordLike>
}

/**
 * Count the Host-side terminal-progress subscribers that are still live. This
 * is qualification evidence only: a Client-local iterator ending does not
 * prove the Host watch was cancelled, so the split-process smoke reads this
 * count from the Host status after the probe.
 */
function skillInvalidationWatchCount(context: Context): number {
  const service = context.reflect.get('piTuiSkills') as
    (SkillsServiceLike & { readonly [symbols.original]?: SkillsServiceLike }) | undefined
  if (service === undefined) {
    throw new Error('local host entry: the private Skills service is not readable')
  }
  const raw = service[symbols.original] ?? service
  if (typeof raw.activeSubscriptions !== 'number') {
    throw new Error('local host entry: the private Skills service has no subscription count')
  }
  return raw.activeSubscriptions
}

interface SkillsServiceLike {
  readonly activeSubscriptions?: number
}

function authorizationAttemptCount(context: Context): number {
  const service = context.reflect.get('piTuiAuthorization') as
    { readonly [symbols.original]?: { readonly activeAttempts?: unknown } } | undefined
  if (service === undefined) {
    throw new Error('local host entry: the private authorization service is not readable')
  }
  const raw = service[symbols.original] ?? service
  const attempts = (raw as { readonly activeAttempts?: unknown }).activeAttempts
  if (typeof attempts !== 'number') {
    throw new Error('local host entry: the private authorization service has no attempt count')
  }
  return attempts
}

function terminalProgressWatchCount(context: Context): number {
  const service = context.reflect.get('piTuiTerminalProgress') as
    (TerminalProgressServiceLike & { readonly [symbols.original]?: TerminalProgressServiceLike }) | undefined
  if (service === undefined) {
    throw new Error('local host entry: the private terminal-progress service is not readable')
  }
  const raw = service[symbols.original] ?? service
  const records = raw.records
  if (!(records instanceof Map)) {
    throw new Error('local host entry: the private terminal-progress service has no watch registry')
  }
  let watches = 0
  for (const record of records.values()) watches += record.subscribers?.size ?? 0
  return watches
}

/** One Host Cordis inspect provider directory row (the read-only official view). */
interface CordisInspectProviderLike {
  readonly platform: 'host' | 'client'
  readonly id: string
}

interface CordisInspectRegistryLike {
  list(): readonly CordisInspectProviderLike[]
}

/** The five first-party Host inspect providers the Split Host registers once. */
const REQUIRED_HOST_INSPECT_PROVIDERS = ['Service', 'Event', 'Config', 'Runtime', 'Tool'] as const

/**
 * Prove the process-global Cordis inspect registry holds the five Host
 * providers exactly once. The Loader row being ACTIVE alone is not proof: the
 * official plugin registers inside its Fiber, so an absent or duplicate
 * provider must fail Host Ready before publication.
 */
function assertHostInspectProviders(context: Context): void {
  const registry = context.reflect.get('cordisInspect') as CordisInspectRegistryLike | undefined
  if (registry === undefined) {
    throw new Error('local host entry: the official cordisInspect registry is not live')
  }
  const hostProviders = registry.list().filter(provider => provider.platform === 'host')
  for (const id of REQUIRED_HOST_INSPECT_PROVIDERS) {
    const matches = hostProviders.filter(provider => provider.id === id)
    if (matches.length !== 1) {
      throw new Error(
        `local host entry: expected exactly one "${id}" Host Cordis inspect provider, found ${String(matches.length)}`,
      )
    }
  }
}

/** The official Session-serving services whose Typert namespace must be real. */
const OFFICIAL_TYPERT_BINDINGS = [
  { serviceKey: 'sessionController', namespace: 'session' },
  { serviceKey: 'fileUploads', namespace: 'fileUploads' },
  { serviceKey: 'settingsController', namespace: 'settings' },
  { serviceKey: 'modelController', namespace: 'models' },
  { serviceKey: 'deepseekAccount', namespace: 'account' },
  // The Host Workspace Remote owner the bundle mounts: `workspace/create` and
  // `follow` reach the registry only through this binding, so a readable
  // service object without it is not a working Workspace API.
  { serviceKey: 'workspaceController', namespace: 'workspace' },
  // The Workspace Controller's own child owner of the `directoryPicker`
  // namespace: the directory LIST verb reaches the official browse backend
  // only through this binding, so the controller row alone is not a working
  // directory read API.
  { serviceKey: 'directoryPickerController', namespace: 'directoryPicker' },
] as const

/** The official Loader owners whose package identity must be unique. */
const OFFICIAL_LOADER_OWNER_PACKAGES = [
  { owner: 'authenticationToken', id: 'authentication-token', name: '@deepseek-ai/dsh-host-authentication-token' },
  { owner: 'workspaceRegistry', id: 'workspace', name: '@deepseek-ai/dsh-workspace' },
  { owner: 'workspaceController', id: 'workspace-controller', name: '@deepseek-ai/dsh-api-workspace-controller' },
  // The ONE official Host directory-browse backend the Workspace Controller's
  // child controller drives: a second instance would register
  // `ctx.directoryPicker` twice, and a missing one leaves every list verb
  // refusing.
  { owner: 'directoryPicker', id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
  // The rc.2 base bundle's concrete `deepseekAccount` owner is the ONE official
  // account Typert owner: the Host-only overlay must not mount a second
  // controller row.
  { owner: 'deepseekAccount', id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account' },
  { owner: 'cordisHostRunner', id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' },
  // The legacy Split Host config compatibility carrier: cold-start admission
  // requires this exact Loader row to be active before the root-owned business
  // runtime mounts.
  { owner: 'piTuiHostRuntimeConfig', id: 'split-host-pi-tui-runtime', name: '@xmoon76/dsh-pi-tui/host-runtime' },
] as const

/**
 * Assert one Host service is readable AND carries the expected Typert binding.
 * A truthy service alone is not proof: the Gateway dispatches on the binding.
 */
function assertTypertBinding(context: Context, serviceKey: string, namespace: string): void {
  const service = context.reflect.get(serviceKey) as { readonly typertRemote?: TypertBindingLike } | undefined
  if (service === undefined) {
    throw new Error(`local host entry: the Host did not publish the "${serviceKey}" service`)
  }
  const binding = service.typertRemote
  if (binding === undefined || binding.serviceKey !== serviceKey || binding.namespace !== namespace) {
    throw new Error(
      `local host entry: the "${serviceKey}" Typert binding is not ${serviceKey}/${namespace}`,
    )
  }
}

/**
 * Assert the disabled TUI rows stayed disabled AND did not activate despite the
 * profile patch. The declaration check is what makes an overlay mutation
 * (`disabled: false`) a deterministic Host startup failure even when the
 * re-enabled TUI plugin fails to mount without a terminal.
 */
export function assertHostOnlyComposition(context: Context): void {
  const entries = [...loaderOf(context).entries()]
  const forbidden = entries.filter(entry =>
    FORBIDDEN_HOST_ENTRY_IDS.includes(entry.options.id as (typeof FORBIDDEN_HOST_ENTRY_IDS)[number]))
  const activeForbidden = forbidden
    .filter(entry => entry.fiber?.state === FIBER_ACTIVE)
    .map(entry => entry.options.id)
  if (activeForbidden.length > 0) {
    throw new Error(`local host entry: forbidden TUI/Client-UI rows are active: ${activeForbidden.join(', ')}`)
  }
  const enabledForbidden = forbidden
    .filter(entry => entry.options.disabled !== true)
    .map(entry => entry.options.id)
  if (enabledForbidden.length > 0) {
    throw new Error(`local host entry: forbidden TUI/Client-UI rows are not disabled: ${enabledForbidden.join(', ')}`)
  }
}

/** Wait for every Loader entry to settle after the profile boot returned. */
export async function settleHostEntries(context: Context): Promise<void> {
  await loaderOf(context).await()
}

/**
 * Cold-start admission before mounting the root-owned Host Runtime: the legacy
 * config carrier row (`split-host-pi-tui-runtime` ->
 * `@xmoon76/dsh-pi-tui/host-runtime`) must be ACTIVE exactly once and the
 * canonical `piTuiPreferences` provider must be initially live.
 */
export function assertHostRuntimeColdAdmission(context: Context): void {
  const entries = [...loaderOf(context).entries()]
  const active = entries.filter(
    entry => entry.options.id === 'split-host-pi-tui-runtime' && entry.fiber?.state === FIBER_ACTIVE,
  )
  if (active.length !== 1) {
    const visible = entries.map(entry => `${entry.options.id}:${fiberStateLabel(entry)}`)
    throw new Error(
      `local host entry: expected exactly one active piTuiHostRuntimeConfig owner row, found ${String(active.length)}; entries=${visible.join(',')}`,
    )
  }
  if (active[0].options.name !== '@xmoon76/dsh-pi-tui/host-runtime') {
    throw new Error(
      `local host entry: expected exactly one active piTuiHostRuntimeConfig row for "@xmoon76/dsh-pi-tui/host-runtime" named "split-host-pi-tui-runtime", found ${JSON.stringify(active[0].options.name)}`,
    )
  }
  if (context.reflect.get('piTuiPreferences') === undefined) {
    throw new Error('local host entry: the canonical "pi-tui-preferences" provider is not live')
  }
}

/**
 * Verify that the root-owned PiTui Host Runtime is ACTIVE as a direct child of
 * the official Host root fiber and is the exact singleton fiber registered for
 * its actual plugin callback.
 */
export function verifyRootRuntimeOwner(
  context: Context,
  owner: RootRuntimeOwnerFacts,
): RootRuntimeOwnerStatus {
  if (owner === undefined || owner === null || owner.fiber === undefined || owner.fiber === null) {
    throw new Error('local host entry: the root-owned pi-tui-host-runtime-owner fiber is missing')
  }
  const root = (context as unknown as {
    readonly [symbols.root]?: {
      readonly fiber?: { readonly uid?: number | null }
      readonly registry?: {
        get(plugin: unknown): { readonly fibers?: Iterable<unknown>; readonly callback?: unknown } | undefined
      }
    }
  })[symbols.root]
  const rootFiber = root?.fiber
  if (rootFiber === undefined || typeof rootFiber.uid !== 'number') {
    throw new Error('local host entry: the official Host root fiber is unavailable')
  }
  if (owner.fiber.state !== FIBER_ACTIVE) {
    throw new Error(`local host entry: root-owned pi-tui-host-runtime-owner fiber is not active (state=${String(owner.fiber.state)})`)
  }
  if (typeof owner.fiber.uid !== 'number') {
    throw new Error('local host entry: root-owned pi-tui-host-runtime-owner fiber has no numeric uid')
  }
  if (owner.fiber === rootFiber) {
    throw new Error('local host entry: root-owned pi-tui-host-runtime-owner fiber cannot be the root fiber itself')
  }
  if (owner.fiber.parent?.fiber !== rootFiber) {
    throw new Error('local host entry: root-owned pi-tui-host-runtime-owner fiber must be a direct child of the official Host root fiber')
  }
  const runtime = root?.registry?.get(owner.plugin)
  if (runtime === undefined) {
    throw new Error('local host entry: root-owned pi-tui-host-runtime-owner plugin is not registered on the official Host root')
  }
  const expectedCallback = typeof owner.plugin === 'function'
    ? owner.plugin
    : (typeof owner.plugin === 'object' && owner.plugin !== null && 'apply' in owner.plugin
      ? (owner.plugin as { readonly apply?: unknown }).apply
      : undefined)
  if (typeof expectedCallback !== 'function' || runtime.callback !== expectedCallback) {
    throw new Error('local host entry: root-owned pi-tui-host-runtime-owner registry callback mismatch')
  }
  const fibers = runtime.fibers === undefined ? [] : [...runtime.fibers]
  if (fibers.length !== 1 || fibers[0] !== owner.fiber) {
    throw new Error(
      `local host entry: expected exactly one live root-owned pi-tui-host-runtime-owner fiber in registry, found ${String(fibers.length)}`,
    )
  }
  return {
    fiberUid: owner.fiber.uid,
    parentFiberUid: rootFiber.uid,
    state: 'active',
  }
}

/**
 * Prove the production Host prerequisite set is live and collect the readiness
 * facts. Must run after {@link settleHostEntries} and root runtime mount; a
 * missing prerequisite or invalid root runtime owner is a hard failure, never
 * a degraded ready.
 */
export function collectHostEntryStatus(
  context: Context,
  identity: { readonly profile: string; readonly processStartIdentity?: string },
  rootOwner: RootRuntimeOwnerFacts,
): HostEntryStatus {
  assertRemoteHostPrerequisites(context)
  assertHostOnlyComposition(context)
  const rootRuntimeOwner = verifyRootRuntimeOwner(context, rootOwner)
  const entries = [...loaderOf(context).entries()]
  /** Only ACTIVE rows own a service; a disabled/absent row proves nothing. */
  const activeIds = (id: string): readonly string[] => entries
    .filter(entry => entry.options.id === id && entry.fiber?.state === FIBER_ACTIVE)
    .map(entry => entry.options.id)
  const ownerEntries: Record<string, readonly string[]> = {
    agents: activeIds('agent'),
    sessions: activeIds('session'),
    jobController: activeIds('job-controller'),
    // B1 mounts exactly one official Connection owner and one API-remotes
    // event source on the Host-only overlay; the base Gateway is reused, not
    // remounted.
    connection: activeIds('split-host-connection'),
    authenticationToken: activeIds('authentication-token'),
    apiRemotes: activeIds('split-host-api-remotes'),
    typertGateway: activeIds('typert-gateway'),
    // The six official Session-serving rows and the ONE built-in PiTui Host
    // Runtime row the Host-only overlay adds.
    fileUpload: activeIds('split-host-file-upload'),
    sessionStats: activeIds('split-host-session-stats'),
    turnOutline: activeIds('split-host-turn-outline'),
    sessionController: activeIds('split-host-session-controller'),
    settingsController: activeIds('split-host-settings-controller'),
    deepseekAccount: activeIds('deepseek-account'),
    sessionLogExport: activeIds('split-host-session-log-download'),
    piTuiHostRuntimeConfig: activeIds('split-host-pi-tui-runtime'),
    cordisHostRunner: activeIds('cordis-host-runner'),
    // The pre-existing bundle rows must remain the sole owners: Performance
    // publishes `piTuiPerformanceReady`, Visual Tools stays an independent row.
    performance: activeIds('pi-tui-performance-host'),
    visualTools: activeIds('pi-tui-visual-tools'),
    // The ONE official Workspace registry and the ONE official Workspace
    // Controller this overlay reuses/retunes in place. A duplicate registry or a
    // `split-host-workspace-controller`-style second owner is a Host startup
    // failure, never a degraded ready.
    workspaceRegistry: activeIds('workspace'),
    workspaceController: activeIds('workspace-controller'),
    // The ONE official browse backend row the Workspace Controller's child
    // reads through. Readiness requires it ACTIVE exactly once, under its own
    // official package, alongside the controller binding above.
    directoryPicker: activeIds('directory-picker'),
  }
  for (const [owner, ids] of Object.entries(ownerEntries)) {
    if (ids.length !== 1) {
      const visible = entries.map(entry => `${entry.options.id}:${fiberStateLabel(entry)}`)
      throw new Error(
        `local host entry: expected exactly one active ${owner} owner row, found ${String(ids.length)}; entries=${visible.join(',')}`,
      )
    }
  }
  for (const { owner, id, name } of OFFICIAL_LOADER_OWNER_PACKAGES) {
    const active = entries.filter(entry => entry.fiber?.state === FIBER_ACTIVE && entry.options.name === name)
    if (active.length !== 1 || active[0].options.id !== id) {
      const visible = active.length === 0
        ? 'none'
        : active.map(entry => entry.options.id).join(',')
      throw new Error(
        `local host entry: expected exactly one active ${owner} row for "${name}" named "${id}", found ${visible}`,
      )
    }
  }
  // The node-level Loader row is only a carrier: the real registration lives in
  // the official registry. Prove the five Host providers exist exactly once.
  assertHostInspectProviders(context)
  const services: Record<string, boolean> = {}
  for (const service of REMOTE_HOST_PREREQUISITE_SERVICES) {
    services[service] = context.reflect.get(service) !== undefined
  }
  // The official Gateway dispatch bindings are checked here and their verified
  // service keys form the readiness projection without a second key roster.
  for (const { serviceKey, namespace } of OFFICIAL_TYPERT_BINDINGS) {
    assertTypertBinding(context, serviceKey, namespace)
    services[serviceKey] = true
  }
  // The built-in runtime verifies its private bindings before publishing its
  // marker. The entry still requires every private service and both readiness
  // markers to be live at this observation, without repeating binding shapes.
  for (const service of [
    PI_TUI_FILE_REFERENCES_NAMESPACE,
    PI_TUI_TERMINAL_PROGRESS_NAMESPACE,
    // The Web frontend toggle is a Host-ready service even though the Web
    // frontend itself stays OFF by default: the Host must be Ready with Web
    // disabled, and the toggle must never be a Web-composition prerequisite.
    PI_TUI_WEB_ACCESS_NAMESPACE,
    PI_TUI_REMOTE_ACCESS_NAMESPACE,
    PI_TUI_REMOTE_CLIENT_NAMESPACE,
    // The ACP listener control facade is a Host-ready service even though the
    // listener itself stays OFF by default: Ready must not depend on the socket
    // being enabled, only on the control service being reachable.
    PI_TUI_ACP_ACCESS_NAMESPACE,
    PI_TUI_SKILLS_NAMESPACE,
    PI_TUI_AUTHORIZATION_NAMESPACE,
    PI_TUI_CREDENTIAL_RECORDS_NAMESPACE,
    PI_TUI_SESSION_POLICY_NAMESPACE,
    PI_TUI_DEFAULT_MODEL_NAMESPACE,
    // The Host-entry-owned shared scoped-contribution owner and the private
    // Native facade that forwards to it. Ready must prove the actual binding,
    // not merely that the root-runtime feature fiber mounted.
    PI_TUI_SCOPED_CONTRIBUTIONS_OWNER,
    PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE,
    PI_TUI_HOST_READY_SERVICE,
    'piTuiPerformanceReady',
  ]) {
    if (context.reflect.get(service) === undefined) {
      throw new Error(`local host entry: the Host did not publish the "${service}" service`)
    }
    services[service] = true
  }
  // Web-only Host providers the Browser roster owns. They are absent while Web
  // is off and must not become a Host-ready prerequisite; record them only when
  // the enabled Web composition publishes them.
  for (const service of ['messageFeedback', 'pluginInventory', 'sessionReferenceResolver']) {
    if (context.reflect.get(service) !== undefined) services[service] = true
  }
  if (context.reflect.get('connection') === undefined) {
    throw new Error('local host entry: the Host did not publish the official Connection service')
  }
  const webServer = context.reflect.get('webServer') as {
    readonly host?: string
    readonly port?: number
    readonly protocol?: string
    getOrigin(): string
  } | undefined
  if (webServer === undefined || typeof webServer.getOrigin !== 'function') {
    throw new Error('local host entry: the Host has no official webserver service')
  }
  if (typeof webServer.host !== 'string' || !isConcreteBindHost(webServer.host)) {
    throw new Error('local host entry: the Host webserver must bind a concrete non-wildcard IPv4/IPv6 address')
  }
  if (webServer.port === undefined || webServer.port < 1) {
    throw new Error('local host entry: the Host webserver must bind a concrete HTTP port')
  }
  if (webServer.protocol === 'https:') {
    throw new Error('local host entry: the Host webserver must stay plaintext HTTP (TLS terminates at a proxy)')
  }
  const origin = webServer.getOrigin()
  if (parseLocalBindOrigin(origin) === undefined) {
    throw new Error(`local host entry: the Host webserver origin is not a canonical concrete HTTP origin (${origin})`)
  }
  const rootFiber = (context as unknown as { readonly fiber?: { readonly uid?: number } }).fiber
  return {
    processRole: 'host',
    pid: process.pid,
    ...(identity.processStartIdentity === undefined ? {} : { processStartIdentity: identity.processStartIdentity }),
    phase: 'ready',
    fiberOwner: 'dsh-profile-root',
    ...(rootFiber?.uid == null ? {} : { rootFiberUid: rootFiber.uid }),
    rootRuntimeOwner,
    transport: 'listening',
    sessionOpen: false,
    profile: identity.profile,
    services,
    terminalProgressWatches: terminalProgressWatchCount(context),
    skillInvalidationWatches: skillInvalidationWatchCount(context),
    authorizationAttempts: authorizationAttemptCount(context),
    ownerEntries,
    entries: entries.map(entry => ({
      id: entry.options.id,
      name: entry.options.name,
      state: fiberStateLabel(entry),
      // The live fiber identity of THIS row, or nothing. A row whose fiber never
      // started has no UID and must not be given a fabricated one.
      ...(typeof entry.fiber?.uid === 'number' ? { fiberUid: entry.fiber.uid } : {}),
    })),
    forbiddenActive: [],
    webServer: { host: webServer.host, port: webServer.port },
  }
}
