/**
 * Test-only adapter that projects a stub runner's live session state onto the
 * A3-0/A3-2 `TuiCommandRunner` SCOPE + FACADE members. It wires the REAL
 * production authorities (`createSessionSubjectAuthority` +
 * `createSessionScopeAuthority`) over the same mutable stub state, so a capture
 * is invalidated by an Agent swap and by a generation bump exactly like
 * production — never by a hand-rolled test approximation.
 *
 * The generic facade implementations are derived from `currentAgent` and the
 * REAL scope authority (so a stale scope throws `SupersededReadError`, exactly
 * like the production providers). A specific suite overrides the members whose
 * behavior it asserts by declaring them AFTER the spread.
 *
 * `currentSessionId` is deliberately NOT supplied: spreading this helper would
 * evaluate such a getter ONCE and freeze it to the stub-construction value. A
 * stub must expose `currentSessionId` from its OWN live state instead. The
 * facade members are FUNCTIONS, so spreading them can never freeze live state.
 *
 * This module is intentionally NOT `*.test.ts`: `pnpm test:product` globs
 * `test/*.test.ts` and must not execute it as a suite.
 * @module @xmoon76/dsh-pi-tui/session-scope-facts
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  createSessionScopeAuthority,
  type LiveSessionScope,
  type SessionScope,
  type SessionScopeAuthority,
} from '../../src/app/session/scope.ts'
import {
  createSessionSubjectAuthority,
  type SessionOwnerRef,
} from '../../src/app/session/subject.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import type { SkillDefinitionResult } from '../../src/runtime/catalog-port.ts'
import type { PermissionPresetOutcome, PermissionPresetResult } from '../../src/commands.ts'
import type { HumanSkillCatalog } from '../../src/domain/catalog/skill.ts'
import type { CatalogRefreshOutcome, CatalogRefreshSource } from '../../src/app/command/catalog-refresh.ts'
import { computeStats, type SessionStats } from '../../src/domain/status/stats.ts'
import type { SurfaceCommandSummary } from '../../src/domain/catalog/surface.ts'
import type { SessionWorkspaceFactsPort } from '../../src/runtime/session-workspace-facts-port.ts'
import type { HostDirectoryBrowsePort } from '../../src/runtime/host-directory-browse-port.ts'
import type { SessionPolicySetOutcome } from '../../src/runtime/session-policy-port.ts'
import type { SessionPolicyObservation } from '../../src/app/command/session-policy-observation.ts'
import { unconfiguredPolicyObservation } from './session-policy-fake.ts'
import { unconfiguredSessionWorkspaceFacts } from './session-workspace-facts-fake.ts'

/** The subset of `TuiCommandRunner` the scope helper supplies: the CAPTURE
 * members plus the A3-2 scope-bound facades, and the required M5-U-C
 * Workspace facts seam (an unused suite fails fast through the shared
 * unconfigured fake). A stub must also expose `currentSessionId` from its OWN
 * live state (a live getter, or `undefined` for a sessionless stub). */
export interface SessionScopeFacts {
  captureSessionScope(): SessionScope
  captureLiveSessionScope(): LiveSessionScope | undefined
  isSessionScopeCurrent(scope: SessionScope): boolean
  requireLiveSessionScope(): Promise<LiveSessionScope>
  listScopedCommands(): readonly SurfaceCommandSummary[]
  resolveScopedSkill(scope: LiveSessionScope, name: string): Promise<SkillDefinitionResult>
  hostLoadsSkillBody(scope: LiveSessionScope): boolean
  listScopedSkills(scope: LiveSessionScope, signal?: AbortSignal): Promise<HumanSkillCatalog | undefined>
  currentSessionActivity(scope: LiveSessionScope): { readonly running: boolean }
  currentSessionRouting(scope: LiveSessionScope): {
    readonly provider: string | undefined
    readonly model: string | undefined
    readonly cwd: string
  }
  /** M6-1 F8: the ONE session-policy observation owner (the retired
   *  synchronous `currentApprovalOverride` read moved there). */
  readonly policy: SessionPolicyObservation
  currentSessionStats(scope: LiveSessionScope, signal?: AbortSignal): Promise<SessionStats | undefined>
  lastAssistantText(scope: LiveSessionScope, signal?: AbortSignal): Promise<string | undefined>
  refreshSessionCatalog(scope: SessionScope, source: CatalogRefreshSource): Promise<CatalogRefreshOutcome>
  /** C3 About seams (generic stub defaults; a suite overrides after the spread). */
  forceContextMeasurementResult(): { readonly value: number | undefined; readonly observation: 'fresh' | 'last-known' | 'unavailable' }
  backendKind: 'direct' | 'remote'
  subscribeSessionScopeInvalidation(listener: () => void): () => void
  refreshStandingCatalog(presetId: string | undefined, source: CatalogRefreshSource): Promise<CatalogRefreshOutcome>
  applyPermissionPreset(
    scope: LiveSessionScope,
    presetId: string,
    signal?: AbortSignal,
  ): Promise<PermissionPresetResult>
  setSessionApprovalPolicy(
    scope: LiveSessionScope,
    value: 'ask' | 'never',
    signal?: AbortSignal,
  ): Promise<{ ownership: 'current' | 'superseded'; outcome: SessionPolicySetOutcome | undefined }>
  sessionWorkspaceFacts: SessionWorkspaceFactsPort
  /** The generic fail-closed Host directory browse stub: a suite that exercises
   *  the inline Add editor overrides it after the spread. */
  hostDirectoryBrowse: HostDirectoryBrowsePort
}

/** The permission-preset port the scope-bound write delegates to. */
export interface ScopedPermissionSource {
  applyPermissionPreset(scope: LiveSessionScope): Promise<PermissionPresetOutcome>
}

/** The skill catalog capability the scope-bound skill facades read through. */
export interface ScopedSkillSource {
  resolveSkill(sessionId: string, name: string): Promise<SkillDefinitionResult>
  hostLoadsSkillBody(sessionId: string): boolean
  listHumanSkills(sessionId: string, signal?: AbortSignal): Promise<HumanSkillCatalog | undefined>
}

/**
 * Build the scope CAPTURE members and the scope-bound facades over a stub's
 * live state.
 *
 * @param currentAgent - re-reads the stub's live agent (its OWNER is the agent
 *   object itself, so swapping the agent invalidates a capture).
 * @param currentGeneration - re-reads the stub's current generation.
 * @param skills - the stub's REAL skill catalog port, when a suite exercises
 *   the /skill paths (omitted stubs fail closed).
 */
export function sessionScopeFacts(
  currentAgent: () => Agent | undefined,
  currentGeneration: () => number,
  skills?: ScopedSkillSource,
  permissions?: ScopedPermissionSource,
): SessionScopeFacts {
  const subjectAuthority = createSessionSubjectAuthority(() => {
    const agent = currentAgent()
    if (agent === undefined) return undefined
    return { owner: agent as unknown as SessionOwnerRef, generation: currentGeneration() }
  })

  const scopeAuthority: SessionScopeAuthority = createSessionScopeAuthority({
    current: () => {
      const subject = subjectAuthority.capture()
      if (subject === undefined) {
        return { subject: undefined, sessionId: undefined, generation: currentGeneration() }
      }
      const agent = currentAgent()
      if (agent === undefined) throw new Error('a live ownership subject must carry a session id')
      return { subject, sessionId: agent.session.id, generation: currentGeneration() }
    },
    isSubjectCurrent: (subject) => subjectAuthority.isCurrent(subject),
  })

  /** The exact agent of a live scope, validated like the production provider. */
  const agentForLiveScope = (scope: LiveSessionScope): Agent => {
    if (!scopeAuthority.isCurrent(scope)) {
      throw new SupersededReadError('the session changed before the read')
    }
    const agent = currentAgent()
    if (agent === undefined || agent.session.id !== scope.sessionId) {
      throw new Error('a current live scope must resolve its exact Direct owner')
    }
    return agent
  }

  return {
    sessionWorkspaceFacts: unconfiguredSessionWorkspaceFacts(),
    hostDirectoryBrowse: {
      list: async () => ({ kind: 'unavailable', reason: 'the Host directory browse capability is not composed in this stub' }),
    },
    captureSessionScope: () => scopeAuthority.capture(),
    captureLiveSessionScope: () => scopeAuthority.captureLive(),
    isSessionScopeCurrent: (scope) => scopeAuthority.isCurrent(scope),
    requireLiveSessionScope: async () => {
      const scope = scopeAuthority.captureLive()
      if (scope === undefined) throw new Error('session could not be created')
      return scope
    },
    // The generic scoped view is empty; a suite that asserts scoped-command
    // collisions overrides this from its own commands registry.
    listScopedCommands: () => [],
    // The skill catalog reads mirror the production validate-before-dispatch /
    // re-validate-after-await shape; they delegate to the stub's real catalog
    // port when one is wired, and fail closed otherwise.
    resolveScopedSkill: async (scope, name) => {
      agentForLiveScope(scope)
      const resolved = skills === undefined ? { kind: 'unknown' as const } : await skills.resolveSkill(scope.sessionId, name)
      if (!scopeAuthority.isCurrent(scope)) {
        throw new SupersededReadError('the session changed while loading the skill')
      }
      return resolved
    },
    hostLoadsSkillBody: (scope) => {
      agentForLiveScope(scope)
      return skills === undefined ? false : skills.hostLoadsSkillBody(scope.sessionId)
    },
    listScopedSkills: async (scope, signal) => {
      agentForLiveScope(scope)
      const catalog = skills === undefined ? undefined : await skills.listHumanSkills(scope.sessionId, signal)
      if (!scopeAuthority.isCurrent(scope)) {
        throw new SupersededReadError('the session changed while reading the skill catalog')
      }
      return catalog
    },
    currentSessionActivity: (scope) => ({ running: agentForLiveScope(scope).status === 'running' }),
    currentSessionRouting: (scope) => {
      const agent = agentForLiveScope(scope)
      // `provider`/`model` stay OPTIONAL, exactly like the DSH contract.
      return {
        provider: agent.options.provider,
        model: agent.options.model,
        cwd: agent.session.header.cwd ?? '',
      }
    },
    currentSessionStats: async (scope) => computeStats(agentForLiveScope(scope).session.snapshotEvents()),
    lastAssistantText: async (scope) => {
      const session = agentForLiveScope(scope).session
      for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
        const event = session.eventAt(SessionSeq(seq))
        if (event?.type !== 'assistant/message') continue
        return event.data.message.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('')
      }
      return undefined
    },
    // Catalog refreshes are suite-specific; the default reports "not wired".
    refreshSessionCatalog: async (scope) => {
      if (!scopeAuthority.isCurrent(scope)) throw new SupersededReadError('the session changed before the read')
      return { kind: 'failed', error: 'catalog refresh not wired in tests' }
    },
    refreshStandingCatalog: async () => ({ kind: 'failed', error: 'catalog refresh not wired in tests' }),
    // The writes mirror the production stale-before-dispatch refusal.
    applyPermissionPreset: async (scope) => {
      // Two INDEPENDENT axes, exactly like the production provider: a stale scope
      // BEFORE the dispatch is `refused`; a dispatched operation keeps its
      // settlement even when the surface moved on (`superseded`).
      if (!scopeAuthority.isCurrent(scope)) return { ownership: 'refused' as const, reason: 'stale' as const }
      agentForLiveScope(scope)
      const outcome = permissions === undefined
        ? { kind: 'applied' as const }
        : await permissions.applyPermissionPreset(scope)
      if (!scopeAuthority.isCurrent(scope)) return { ownership: 'superseded' as const, outcome }
      return { ownership: 'current' as const, outcome }
    },
    // M6-1 F8: the ONE observation owner, by reference (a suite overrides
    // the members after the spread to exercise policy behavior).
    policy: unconfiguredPolicyObservation(),
    // The write mirrors the production stale-before-dispatch refusal with the
    // new ownership/outcome axes.
    setSessionApprovalPolicy: async (scope, value) => {
      if (!scopeAuthority.isCurrent(scope)) return { ownership: 'superseded' as const, outcome: undefined }
      agentForLiveScope(scope)
      return { ownership: 'current' as const, outcome: { kind: 'applied', sessionId: scope.sessionId } }
    },
    // C3 About seams: the generic stub has no StatusRuntime coordinator (the
    // explicit force reads `unavailable`) and a no-op invalidation trigger; a
    // suite that asserts About behavior overrides these AFTER the spread.
    forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
    backendKind: 'direct' as const,
    subscribeSessionScopeInvalidation: () => () => {},
  }
}
