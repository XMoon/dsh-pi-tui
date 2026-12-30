import type {} from '@deepseek-ai/dsh-api-workspace-files'
/**
 * The root-owned PiTui Host Runtime:
 * `src/app/host/pi-tui-host-runtime-owner.ts` (`dist/host-runtime-owner.mjs`).
 *
 * Mounted once directly on the official Host root Context after `runProfile()`
 * settles and canonical preference migration completes, so normal active
 * Profile package reconciliation does not tear down the private Host business
 * lifetime. Explicit Host restart adopts a new installed Host build.
 *
 * This module owns the package's ONE private Typert contribution, its private
 * business services, the Host Agent prompt owner, and the `piTuiHostReady`
 * readiness gate. Canonical preferences (`piTuiPreferences`) are verified
 * initially and then read live per call via `ctx.reflect.get` rather than hard
 * injected, so canonical Settings updates and provider replacement stay live
 * without remounting this root-owned runtime.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/pi-tui-host-runtime-owner
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import { CANONICAL_TUI_SETTINGS_NS } from '../../runtime/config-port.ts'
import type { HostUserShellPolicy } from '../../runtime/host-user-shell-port.ts'
import { PI_TUI_HOST_CONTRIBUTION } from '../../runtime/remote/pi-tui-remote-contribution.ts'
import { PI_TUI_FILE_REFERENCES_NAMESPACE } from '../../runtime/remote/pi-tui-file-reference-contract.ts'
import { PI_TUI_TERMINAL_PROGRESS_NAMESPACE } from '../../runtime/remote/pi-tui-terminal-progress-contract.ts'
import { PI_TUI_WEB_ACCESS_NAMESPACE } from '../../runtime/remote/pi-tui-web-access-contract.ts'
import { PI_TUI_REMOTE_ACCESS_NAMESPACE } from '../../runtime/remote/pi-tui-remote-access-contract.ts'
import { PI_TUI_ACP_ACCESS_NAMESPACE } from '../../runtime/remote/pi-tui-acp-access-contract.ts'
import { PI_TUI_HOST_USER_SHELL_NAMESPACE } from '../../runtime/remote/pi-tui-host-user-shell-contract.ts'
import { PI_TUI_SKILLS_NAMESPACE } from '../../runtime/remote/pi-tui-skills-contract.ts'
import { PI_TUI_AUTHORIZATION_NAMESPACE } from '../../runtime/remote/pi-tui-authorization-contract.ts'
import { PI_TUI_CREDENTIAL_RECORDS_NAMESPACE } from '../../runtime/remote/pi-tui-credential-records-contract.ts'
import { createHostShellPathCompletionBridge } from '../../runtime/remote/pi-tui-host-user-shell-host-bridge.ts'
import { mergeCause } from '../remote/dispose-cause.ts'
import { PI_TUI_HOST_READY_SERVICE } from './host-runtime-ready.ts'
import {
  PiTuiFileReferenceHostService,
  type FileReferencesServiceLike,
  type LiveAgentLike,
} from './features/file-reference.ts'
import {
  PiTuiTerminalProgressHostService,
  type LiveAgentLike as TerminalProgressLiveAgentLike,
} from './features/terminal-progress.ts'
import { PiTuiWebAccessHostService } from './features/web-access.ts'
import { PiTuiRemoteAccessHostService } from './features/remote-access.ts'
import { PiTuiAcpAccessHostService } from './features/acp-access.ts'
import { PiTuiHostUserShellService } from './features/host-user-shell.ts'
import type { HostShellServiceLike } from '../../runtime/host-shell-capability.ts'
import {
  PiTuiSkillsHostService,
} from './features/skills.ts'
import {
  PiTuiAuthorizationHostService,
  type PiTuiAuthorizationHostDeps,
} from './features/authorization.ts'
import {
  PiTuiCredentialRecordsHostService,
  type CredentialRecordsStoreLike,
} from './features/credential-records.ts'
import {
  PiTuiSessionPolicyHostService,
  type ApprovalServiceLike,
  type SandboxPolicyServiceLike,
  type SessionLike,
} from './features/session-policy.ts'
import { PiTuiDefaultModelHostService } from './features/default-model.ts'
import { NativeContributionsHostService } from './features/native-contributions.ts'
import { PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE } from '../../runtime/remote/pi-tui-native-contributions-contract.ts'
import {
  PiTuiPromptPresenceHostService,
  type PromptPresenceAgentLike,
  type PromptPresenceAgentResolutionLike,
  type PromptPresenceSessionHeaderLike,
  type PromptPresenceSessionLike,
  type WatcherTargetKey,
} from './features/prompt-presence.ts'
import { PiTuiCompanionDraftHostService } from './features/companion-draft.ts'
import {
  PiTuiRemoteClientHostService,
  type PiTuiRemoteLeaseAuthority,
} from './features/remote-client.ts'
import { PiTuiCompanionPanelHostService } from './features/companion-panel.ts'
import {
  PiTuiSessionAllocationHostService,
  type SessionAllocationControllerLike,
} from './features/session-allocation.ts'
import { readKernelProcess } from '../../runtime/native-process/identity.ts'
import { HostAgentPromptOwner } from './features/agent-prompt.ts'
import {
  parseGitAttributionMode,
} from '../../domain/communication/git-attribution.ts'
import {
  parseProgressUpdates,
  parseResponseStyle,
} from '../../domain/communication/policy.ts'
import { PI_TUI_SESSION_POLICY_NAMESPACE } from '../../runtime/remote/pi-tui-session-policy-contract.ts'
import { PI_TUI_DEFAULT_MODEL_NAMESPACE } from '../../runtime/remote/pi-tui-default-model-contract.ts'
import { PI_TUI_PROMPT_PRESENCE_NAMESPACE } from '../../runtime/remote/pi-tui-prompt-presence-contract.ts'
import { PI_TUI_COMPANION_DRAFT_NAMESPACE } from '../../runtime/remote/pi-tui-companion-draft-contract.ts'
import { PI_TUI_COMPANION_PANEL_NAMESPACE } from '../../runtime/remote/pi-tui-companion-panel-contract.ts'
import { PI_TUI_SESSION_ALLOCATION_NAMESPACE } from '../../runtime/remote/pi-tui-session-allocation-contract.ts'
import { PI_TUI_REMOTE_CLIENT_NAMESPACE } from '../../runtime/remote/pi-tui-remote-client-contract.ts'
import { PI_TUI_HISTORY_SEARCH_NAMESPACE } from '../../runtime/remote/pi-tui-history-search-contract.ts'
import {
  PiTuiHistorySearchHostService,
  type HistorySearchPersistenceLike,
  type HistorySearchLiveSessionLike,
  type HistorySearchProfileContextLike,
  type HistorySearchQueryLike,
  type HistorySearchSessionsLike,
  type HistorySearchWorkspaceRegistryLike,
  type HistoryTurnBoundaryLike,
} from './features/history-search.ts'
import { captureHistoryRevisionAuthority } from './features/history-search-revision-authority.ts'

/** Stable Cordis plugin name for the root-owned Host Runtime. */
export const name = 'pi-tui-host-runtime-owner'

/**
 * Explicit Host business dependencies. `piTuiPreferences` is deliberately NOT a
 * hard inject: it is verified at startup and read live per call via
 * `ctx.reflect.get` so canonical preferences replacement does not tear down the
 * root-owned runtime. Optional services (`sandboxPolicy`, `sandbox`,
 * `authorization`, `credentials`, `approval`, `shell`, etc.) remain late-bound.
 */
export const inject = [
  'typert', 'agents', 'fileReferences', 'workingDirectory', 'sessions',
  'subprocess', 'workspaceRegistry', 'skills', 'agentPresets',
]

/** The narrow structural view of the authoritative Host Agent registry. */
interface AgentRegistryLike {
  get(sessionId: string): unknown
  turnBoundaryOf?(session: unknown): HistoryTurnBoundaryLike | undefined
}

/** The canonical live preference references read per call. Every field is a
 * LIVE `.volatile()` reference so Client settings writes and canonical provider
 * replacement reach subsequent assemblies and shell checks immediately. */
interface CanonicalPreferenceRefs {
  readonly progressUpdates: { get(): string }
  readonly responseStyle: { get(): string }
  readonly gitAttribution: { get(): string }
  readonly localShellSandbox: { get(): string }
}

/** Read the canonical preference references PER CALL (never a snapshot). */
function preferencesRefs(ctx: Context): CanonicalPreferenceRefs | undefined {
  return ctx.reflect.get('piTuiPreferences') as CanonicalPreferenceRefs | undefined
}

/** Read the live canonical Host shell policy, or undefined when unavailable/invalid. */
function currentShellPolicy(ctx: Context): HostUserShellPolicy | undefined {
  const value = preferencesRefs(ctx)?.localShellSandbox?.get()
  if (value === 'sandbox' || value === 'bypass') return value
  return undefined
}

/**
 * Read the LIVE Agent of one Session through the authoritative Host registry
 * PER CALL: a replaced registry or Agent must be observed, never a
 * composition-time snapshot.
 */
function agentFor(ctx: Context, sessionId: string): unknown {
  const agents = ctx.reflect.get('agents') as AgentRegistryLike | undefined
  return agents?.get(sessionId)
}

/**
 * Assert one private Typert service is readable through its exact Cordis
 * service key and carries the expected wire namespace. A truthy service alone
 * is not proof: the Gateway dispatches on the binding, not the service object.
 */
function assertPrivateBinding(ctx: Context, serviceKey: string, namespace: string): void {
  const service = ctx.reflect.get(serviceKey) as
    { readonly typertRemote?: { readonly serviceKey?: unknown; readonly namespace?: unknown } } | undefined
  if (service === undefined) {
    throw new Error(`pi-tui-host-runtime-owner: the "${serviceKey}" service is not readable`)
  }
  const binding = service.typertRemote
  if (binding === undefined) {
    throw new Error(`pi-tui-host-runtime-owner: the "${serviceKey}" service has no Typert binding`)
  }
  if (binding.serviceKey !== serviceKey) {
    throw new Error(
      `pi-tui-host-runtime-owner: the "${serviceKey}" Typert service key is ${JSON.stringify(binding.serviceKey)}`,
    )
  }
  if (binding.namespace !== namespace) {
    throw new Error(
      `pi-tui-host-runtime-owner: the "${serviceKey}" Typert namespace is ${JSON.stringify(binding.namespace)}`,
    )
  }
}

/**
 * Mount the root-owned PiTui Host Runtime on the official Host root Context.
 *
 * Startup order is fixed: verify canonical preferences are initially available,
 * register the package's ONE contribution, mount every private business service
 * in order, verify ALL live bindings, install the Host Agent prompt owner, then
 * publish the readiness gate.
 * Every child fiber is recorded BEFORE it is awaited; a partial rejection
 * disposes the recorded children in reverse order (contribution last) while
 * keeping the original error primary and attaching cleanup failures to its
 * cause chain.
 */
export async function apply(ctx: Context): Promise<void> {
  if (preferencesRefs(ctx) === undefined) {
    throw new Error(`pi-tui-host-runtime-owner: the canonical "${CANONICAL_TUI_SETTINGS_NS}" preferences are missing`)
  }
  const fibers: Fiber[] = []
  let disposeContribution: (() => Promise<void>) | undefined
  try {
    disposeContribution = ctx.effect(
      () => ctx.typert.register(PI_TUI_HOST_CONTRIBUTION),
      'pi-tui-private-remote-host',
    )
    const fileReferenceFiber = ctx.inject(PiTuiFileReferenceHostService.inject, pluginCtx => {
      new PiTuiFileReferenceHostService(pluginCtx, {
        agentFor: sessionId => agentFor(ctx, sessionId) as LiveAgentLike | undefined,
        official: () => ctx.reflect.get('fileReferences') as FileReferencesServiceLike | undefined,
      })
    })
    fibers.push(fileReferenceFiber)
    await fileReferenceFiber
    const terminalProgressFiber = ctx.inject(PiTuiTerminalProgressHostService.inject, pluginCtx => {
      new PiTuiTerminalProgressHostService(pluginCtx, {
        agentFor: sessionId => agentFor(ctx, sessionId) as TerminalProgressLiveAgentLike | undefined,
        onUnknownReason: kind => {
          ctx.logger('pi-tui-host-runtime-owner').warn('terminal progress: unknown turn/end reason', { kind })
        },
      })
    })
    fibers.push(terminalProgressFiber)
    await terminalProgressFiber
    const webAccessFiber = ctx.inject(PiTuiWebAccessHostService.inject, pluginCtx => {
      new PiTuiWebAccessHostService(pluginCtx)
    })
    fibers.push(webAccessFiber)
    await webAccessFiber
    const remoteAccessFiber = ctx.inject(PiTuiRemoteAccessHostService.inject, pluginCtx => {
      new PiTuiRemoteAccessHostService(pluginCtx)
    })
    fibers.push(remoteAccessFiber)
    await remoteAccessFiber
    // The local ACP listener control facade: a stateless forwarder to the
    // Host-entry-owned runtime controller (`piTuiAcpOwner`). The listener itself
    // is owned by the entry, NOT by this business fiber, so a profile
    // recomposition cannot dispose a live socket. On a Host whose entry has not
    // (yet) provided the owner, the two methods answer a truthful `unavailable`.
    const acpAccessFiber = ctx.inject(PiTuiAcpAccessHostService.inject, pluginCtx => {
      new PiTuiAcpAccessHostService(pluginCtx)
    })
    fibers.push(acpAccessFiber)
    await acpAccessFiber
    const hostUserShellFiber = ctx.inject(PiTuiHostUserShellService.inject, pluginCtx => {
      new PiTuiHostUserShellService(pluginCtx, {
        agentFor: sessionId => agentFor(ctx, sessionId) as import('./features/host-user-shell.ts').HostAgentLike | undefined,
        sessionFor: sessionId => (ctx.reflect.get('sessions') as AgentRegistryLike | undefined)?.get(sessionId) as import('./features/host-user-shell.ts').HostSessionLike | undefined,
        workingDirectory: () => ctx.reflect.get('workingDirectory') as import('./features/host-user-shell.ts').WorkingDirectoryLike | undefined,
        sandboxPolicy: () => ctx.reflect.get('sandboxPolicy') as import('./features/host-user-shell.ts').SandboxPolicyServiceLike | undefined,
        sandbox: () => ctx.reflect.get('sandbox') as import('./features/host-user-shell.ts').SandboxServiceLike | undefined,
        subprocess: () => ctx.reflect.get('subprocess') as import('./features/host-user-shell.ts').SubprocessServiceLike | undefined,
        pathCompletion: createHostShellPathCompletionBridge(),
        shellPolicy: () => currentShellPolicy(ctx),
        // The live official local shell capability and the official profile
        // install anchor are resolved lazily per attempt; a Host without them
        // still starts and answers a truthful unavailable.
        shell: () => ctx.reflect.get('shell') as HostShellServiceLike | undefined,
        installAnchor: () => {
          const profileContext = ctx.reflect.get('profileContext') as { readonly installAnchor?: unknown } | undefined
          return typeof profileContext?.installAnchor === 'string' ? profileContext.installAnchor : undefined
        },
      })
    })
    fibers.push(hostUserShellFiber)
    await hostUserShellFiber
    const skillsFiber = ctx.inject(PiTuiSkillsHostService.inject, pluginCtx => {
      new PiTuiSkillsHostService(pluginCtx)
    })
    fibers.push(skillsFiber)
    await skillsFiber
    // The provider-native sign-in bridge resolves the OFFICIAL authorization
    // service per call: a Host without that plugin is a truthful `unavailable`,
    // never a hard inject that would keep the whole Split Host from starting.
    const authorizationFiber = ctx.inject(PiTuiAuthorizationHostService.inject, pluginCtx => {
      new PiTuiAuthorizationHostService(pluginCtx, {
        authorization: () => ctx.reflect.get('authorization') as ReturnType<PiTuiAuthorizationHostDeps['authorization']>,
      })
    })
    fibers.push(authorizationFiber)
    await authorizationFiber
    // The stored-credential-record bridge reads the OFFICIAL credentials store
    // per call: a Host without that plugin stays Ready and the two methods are
    // a definite service-unavailable failure, never an empty record list.
    const credentialRecordsFiber = ctx.inject(PiTuiCredentialRecordsHostService.inject, pluginCtx => {
      new PiTuiCredentialRecordsHostService(pluginCtx, {
        credentials: () => ctx.reflect.get('credentials') as CredentialRecordsStoreLike | undefined,
      })
    })
    fibers.push(credentialRecordsFiber)
    await credentialRecordsFiber
    // The exact-Session policy bridge resolves the OFFICIAL approval and
    // sandbox-policy services per call: a Host without either plugin stays
    // Ready and that side is a definite unavailable fact, never a hard inject
    // that would keep the whole Split Host from starting.
    const sessionPolicyFiber = ctx.inject(PiTuiSessionPolicyHostService.inject, pluginCtx => {
      new PiTuiSessionPolicyHostService(pluginCtx, {
        sessions: () => ctx.reflect.get('sessions') as { get(sessionId: string): SessionLike | undefined } | undefined,
        agents: () => ctx.reflect.get('agents') as { get(sessionId: string): unknown } | undefined,
        approval: () => ctx.reflect.get('approval') as ApprovalServiceLike | undefined,
        sandboxPolicy: () => ctx.reflect.get('sandboxPolicy') as SandboxPolicyServiceLike | undefined,
      })
    })
    fibers.push(sessionPolicyFiber)
    await sessionPolicyFiber
    // The sessionless default-model bridge delegates to the OFFICIAL
    // `agentDefaultModel.saveSelection`; the service resolves the official
    // service faces per call, so this Host stays Ready even without them and a
    // write is a truthful refusal instead of a hard startup dependency.
    const defaultModelFiber = ctx.inject(PiTuiDefaultModelHostService.inject, pluginCtx => {
      new PiTuiDefaultModelHostService(pluginCtx)
    })
    fibers.push(defaultModelFiber)
    await defaultModelFiber
    // The remote Client lease authority: mounted BEFORE the lease-aware
    // Allocation, Presence and Draft consumers. Each consumer verifies the
    // exact invocation peer + currently active lease against this one service
    // and subscribes to its exact-lease invalidation.
    let remoteLeases: PiTuiRemoteLeaseAuthority | undefined
    const remoteClientFiber = ctx.inject(PiTuiRemoteClientHostService.inject, pluginCtx => {
      remoteLeases = new PiTuiRemoteClientHostService(pluginCtx)
    })
    fibers.push(remoteClientFiber)
    await remoteClientFiber
    if (remoteLeases === undefined) {
      throw new Error('pi-tui-host-runtime-owner: the remote Client lease authority is not readable')
    }
    const leaseAuthority: PiTuiRemoteLeaseAuthority = remoteLeases
    // M6 PR-C C3: the authenticated per-Peer prompt presence projection. The
    // Host keys every record by the EXACT `invocation.peer.id`, so a Client can
    // only speak for itself; the display preset stays Client-local. The
    // Session/Agent identity validation reads the authoritative registries
    // PER CALL (a same-id replacement must invalidate the voter).
    const promptPresenceFiber = ctx.inject(PiTuiPromptPresenceHostService.inject, pluginCtx => {
      new PiTuiPromptPresenceHostService(pluginCtx, {
        sessions: () => ctx.reflect.get('sessions') as
          | { get(sessionId: string): PromptPresenceSessionLike | undefined }
          | undefined,
        agents: () => ctx.reflect.get('agents') as
          | { get(sessionId: string): PromptPresenceAgentLike | undefined }
          | undefined,
        observeSessionHeader: async (sessionId, signal) => {
          const query = ctx.reflect.get('sessionQuery') as
            | {
                observeSession(
                  sessionId: never,
                  options?: { readonly signal?: AbortSignal; readonly projectionMode?: 'all' | 'none' },
                ): Promise<{
                  readonly header: PromptPresenceSessionHeaderLike
                  [Symbol.dispose](): void
                }>
              }
            | undefined
          if (query === undefined) {
            throw new Error('pi-tui-prompt-presence: the official Host Session query is not available')
          }
          const observation = await query.observeSession(sessionId as never, {
            projectionMode: 'none',
            signal,
          })
          try {
            return observation.header
          } finally {
            observation[Symbol.dispose]()
          }
        },
        resolveAgent: async sessionId => {
          const controller = ctx.reflect.get('sessionController') as
            | { resolveAgent(sessionId: never): Promise<PromptPresenceAgentResolutionLike> }
            | undefined
          if (controller === undefined) {
            throw new Error('pi-tui-prompt-presence: the official Host Session controller is not available')
          }
          return await controller.resolveAgent(sessionId as never)
        },
        leases: leaseAuthority,
      })
    })
    fibers.push(promptPresenceFiber)
    await promptPresenceFiber
    // The Owner-only, non-persistent companion draft relay: it fans a Side
    // quote to one live main Client and waits for that Client's explicit
    // response, using live presence only as a routing hint.
    const companionDraftFiber = ctx.inject(PiTuiCompanionDraftHostService.inject, pluginCtx => {
      new PiTuiCompanionDraftHostService(pluginCtx, {
        promptPresence: () => ctx.reflect.get(PI_TUI_PROMPT_PRESENCE_NAMESPACE) as
          | { watcherTargetsViewingSession(sessionId: string): readonly WatcherTargetKey[] }
          | undefined,
        leases: leaseAuthority,
      })
    })
    fibers.push(companionDraftFiber)
    await companionDraftFiber
    // The Owner-only, non-persistent companion panel relay: in-memory
    // channels and bounded frame/input buffers between the main Client and a
    // companion panel renderer process.
    const companionPanelFiber = ctx.inject(PiTuiCompanionPanelHostService.inject, pluginCtx => {
      new PiTuiCompanionPanelHostService(pluginCtx)
    })
    fibers.push(companionPanelFiber)
    await companionPanelFiber
    // RBS daemon blank allocation: the ONE Host-owned atomic allocation
    // service. It delegates the official `SessionController.create` unchanged
    // and stores only per-process claim facts; the official controller is
    // resolved per call so a Host that mounts it later (the test-only
    // in-process carrier) still reaches the real business authority.
    const sessionAllocationFiber = ctx.inject(PiTuiSessionAllocationHostService.inject, pluginCtx => {
      new PiTuiSessionAllocationHostService(pluginCtx, {
        sessionController: () => ctx.reflect.get('sessionController') as SessionAllocationControllerLike | undefined,
        readProcess: readKernelProcess,
        leases: leaseAuthority,
      })
    })
    fibers.push(sessionAllocationFiber)
    await sessionAllocationFiber
    // The Host accepted-input history search: ONE private child fiber inside
    // the built-in runtime. Its index bootstrap is owned by the service and
    // never blocks Host readiness; the exact binding is still asserted before
    // piTuiHostReady is published. The official persistence/query/profile
    // services are resolved PER CALL, so a Host without them still becomes
    // Ready and reports the history index as a definite `unavailable`.
    const historySearchFiber = ctx.inject(PiTuiHistorySearchHostService.inject, pluginCtx => {
      new PiTuiHistorySearchHostService(pluginCtx, {
        profileContext: () => ctx.reflect.get('profileContext') as HistorySearchProfileContextLike | undefined,
        sessionPersistence: () => ctx.reflect.get('sessionPersistence') as HistorySearchPersistenceLike | undefined,
        sessionQuery: () => ctx.reflect.get('sessionQuery') as HistorySearchQueryLike | undefined,
        sessions: () => ctx.reflect.get('sessions') as HistorySearchSessionsLike | undefined,
        workspaceRegistry: () => ctx.reflect.get('workspaceRegistry') as HistorySearchWorkspaceRegistryLike | undefined,
        turnBoundaryOf: (session: HistorySearchLiveSessionLike) => {
          const agents = ctx.reflect.get('agents') as AgentRegistryLike | undefined
          const agent = agents?.get(String(session.id)) as { readonly session?: unknown } | undefined
          if (agent?.session !== session) return undefined
          return agents?.turnBoundaryOf?.(session)
        },
        // The SAME consumer Context resolves the official persistence service
        // these closures read; the authority capture proves that exact runtime
        // binding and package identity before any durable proof is reused.
        revisionAuthority: (persistence, signal) => captureHistoryRevisionAuthority(ctx, persistence, signal),
      })
    })
    fibers.push(historySearchFiber)
    await historySearchFiber
    // The Native scoped-contribution facade forwards to the Host-entry-owned
    // shared owner (`piTuiScopedContributionsOwner`). It is a stateless facade:
    // a Host without that root service (an older/test composition) still mounts
    // and answers a truthful `NATIVE_CONTRIBUTION_UNAVAILABLE` refusal.
    // The named plugin is the exact test-only facade-identity fact the Split
    // qualification uses to dispose THIS child without touching the root owner.
    const nativeContributionsPlugin = {
      name: 'pi-tui-native-contributions',
      inject: NativeContributionsHostService.inject,
      apply: (pluginCtx: Context) => {
        new NativeContributionsHostService(pluginCtx, {
          agents: () => ctx.reflect.get('agents') as { get(sessionId: string): unknown } | undefined,
          sessions: () => ctx.reflect.get('sessions') as { get(sessionId: string): unknown } | undefined,
        })
      },
    }
    const nativeContributionsFiber = ctx.plugin(nativeContributionsPlugin)
    fibers.push(nativeContributionsFiber)
    await nativeContributionsFiber
    assertPrivateBinding(ctx, 'piTuiFileReferences', PI_TUI_FILE_REFERENCES_NAMESPACE)
    assertPrivateBinding(ctx, 'piTuiTerminalProgress', PI_TUI_TERMINAL_PROGRESS_NAMESPACE)
    assertPrivateBinding(ctx, 'piTuiWebAccess', PI_TUI_WEB_ACCESS_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_REMOTE_ACCESS_NAMESPACE, PI_TUI_REMOTE_ACCESS_NAMESPACE)
    assertPrivateBinding(ctx, 'piTuiAcpAccess', PI_TUI_ACP_ACCESS_NAMESPACE)
    assertPrivateBinding(ctx, 'piTuiHostUserShell', PI_TUI_HOST_USER_SHELL_NAMESPACE)
    assertPrivateBinding(ctx, 'piTuiSkills', PI_TUI_SKILLS_NAMESPACE)
    assertPrivateBinding(ctx, 'piTuiAuthorization', PI_TUI_AUTHORIZATION_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_CREDENTIAL_RECORDS_NAMESPACE, PI_TUI_CREDENTIAL_RECORDS_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_SESSION_POLICY_NAMESPACE, PI_TUI_SESSION_POLICY_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_DEFAULT_MODEL_NAMESPACE, PI_TUI_DEFAULT_MODEL_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_REMOTE_CLIENT_NAMESPACE, PI_TUI_REMOTE_CLIENT_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_PROMPT_PRESENCE_NAMESPACE, PI_TUI_PROMPT_PRESENCE_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_COMPANION_DRAFT_NAMESPACE, PI_TUI_COMPANION_DRAFT_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_SESSION_ALLOCATION_NAMESPACE, PI_TUI_SESSION_ALLOCATION_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_HISTORY_SEARCH_NAMESPACE, PI_TUI_HISTORY_SEARCH_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE, PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE)
    assertPrivateBinding(ctx, PI_TUI_COMPANION_PANEL_NAMESPACE, PI_TUI_COMPANION_PANEL_NAMESPACE)
    // M6 PR-C C3: install the SAME per-Agent TUI prompt policy the Direct
    // branch installs, on every Host Agent (and every later one). The sampler
    // reads the presence service's current fold through the SAME canonical
    // preference axes; the latch samples it ONCE per Turn.
    const presenceService = ctx.reflect.get(PI_TUI_PROMPT_PRESENCE_NAMESPACE) as
      | PiTuiPromptPresenceHostService
      | undefined
    if (presenceService === undefined) {
      throw new Error('pi-tui-host-runtime-owner: the prompt presence service is not readable')
    }
    const promptOwner = new HostAgentPromptOwner(ctx, {
      ctx,
      voters: { snapshotVoters: session => presenceService.snapshotVoters(session) },
      preferences: {
        // The canonical live preference references: the SAME authority the
        // Client settings wire writes, read on every assembly.
        progressUpdates: () => ({ mode: parseProgressUpdates(preferencesRefs(ctx)?.progressUpdates.get()) }),
        responseStyle: () => ({ style: parseResponseStyle(preferencesRefs(ctx)?.responseStyle.get()) }),
        gitAttribution: () => ({ mode: parseGitAttributionMode(preferencesRefs(ctx)?.gitAttribution.get()) }),
      },
    })
    promptOwner.installLiveAgents()
    ctx.effect(() => () => promptOwner.dispose(), 'pi-tui-host-agent-prompt-owner')
    ctx.provide(PI_TUI_HOST_READY_SERVICE, {})
  } catch (error) {
    const cleanupErrors: unknown[] = []
    for (let index = fibers.length - 1; index >= 0; index -= 1) {
      try {
        await fibers[index].dispose()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    if (disposeContribution !== undefined) {
      try {
        await disposeContribution()
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    const primary = error instanceof Error ? error : new Error(String(error))
    if (cleanupErrors.length === 0) throw primary
    const secondary = cleanupErrors.length === 1
      ? cleanupErrors[0]
      : new AggregateError(cleanupErrors, 'pi-tui-host-runtime-owner: child disposal failures')
    throw mergeCause(primary, secondary)
  }
}
