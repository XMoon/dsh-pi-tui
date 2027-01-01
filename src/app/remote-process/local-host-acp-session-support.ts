/**
 * Pure structural seams, constants, and projection helpers for the Host ACP
 * Session access.
 *
 * This module performs no Cordis service lookup or event subscription; the
 * Host composition root owns every live service binding.
 *
 * @module app/remote-process/local-host-acp-session-support
 */

import { AcpHostCommandError, type AcpCommandCatalogRow } from './local-acp-commands.ts'
import type { AcpQuestionSpec } from './local-acp-question-form.ts'
import type { AcpHistoryHeader, AcpSessionReadRow } from './local-acp-projections.ts'
import type { AcpModelSelection } from './local-acp-model-selection.ts'
import type {
  AcpImageLimits,
  AcpQuestionAnswer,
  AcpSessionPromptRequest,
  LiveAgentViewIdentity,
} from './local-acp-session-view.ts'
import type { AcpAgentTeamService } from './local-acp-session-policy.ts'

export interface AttachmentServiceLike {
  readonly imageLimits: AcpImageLimits & { readonly maxImagePixels?: number; readonly maxImageDimension?: number }
  /** Read one committed image back with the Store's OWN integrity verification. */
  readImage(
    ref: {
      readonly attachmentId: string
      readonly mediaType: string
      readonly bytes: number
      readonly width: number
      readonly height: number
    },
    signal?: AbortSignal,
  ): Promise<{ readonly ref: { readonly mediaType: string }; readonly data: Uint8Array }>
  /**
   * Read one committed generic file back verbatim in bounded chunks. The
   * Store verifies the leaf/byte count/digest and rejects the iteration after
   * the final chunk; a provider without verbatim file storage rejects here.
   */
  readFileStream(
    ref: { readonly attachmentId: string; readonly name: string; readonly bytes: number },
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array>
}

/** The official FileUploads methods this Host may call; no private map is read. */
export interface FileUploadsSeamLike {
  upload(
    agent: object,
    request: { readonly data: string; readonly name?: string },
    signal?: AbortSignal,
  ): Promise<{ readonly receiptId: string }>
  resolve(agent: object, receiptId: string): unknown
  bindPrompt(
    agent: object,
    receiptIds: readonly string[],
    requestId: string,
  ): { [Symbol.dispose](): void }
  retirePrompt(agent: object, requestId: string): void
}

export interface LlmServiceLike {
  resolveModelInfo(provider: string, model: string): Promise<{ readonly inputModalities?: readonly string[] }>
  listProviders(): readonly { readonly id: string; readonly name: string }[]
  listModels(providerId: string): Promise<readonly { readonly id: string; readonly name: string }[]>
  resolveCallConfig(selection: AcpModelSelection, signal?: AbortSignal): Promise<AcpModelSelection>
}

export interface DefaultModelServiceLike {
  currentSelection(): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined
}

interface AgentModelLike {
  current(): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined
}

export function imageRouteError(reason: string, message: string): Error & {
  readonly isDSHRemoteError: true
  readonly code: 'session/attachment-invalid'
  readonly details: { readonly reason: string }
} {
  return Object.assign(new Error(message), {
    isDSHRemoteError: true as const,
    code: 'session/attachment-invalid' as const,
    details: { reason },
  })
}

export interface ImageRouteAgentLike extends LiveAgentViewIdentity {
  readonly model?: AgentModelLike
}

/** The structural views of the official Host services the ACP access borrows. */
export interface WorkspaceControllerLike {
  create(request: { path: string }): Promise<{ workspace: { workspaceId: string; path: string }; created: boolean }>
}
export interface SessionControllerLike {
  create(request: { workspaceId: string }): Promise<{ sessionId: string }>
  /**
   * The official authorized Session roster: the Controller already filters it
   * through `remoteAccess.allows({kind:'session'})` and never resumes an Agent.
   */
  list(request: { readonly cursor?: string }, signal: AbortSignal): Promise<{
    readonly items: readonly {
      readonly sessionId: string
      readonly updatedAt: number
      readonly cwd?: string
      readonly origin?: 'subagent' | 'side' | 'rewind'
    }[]
  }>
  resolveAgent(sessionId: string): Promise<
    { agent: LiveAgentViewIdentity } | { error: { code: string; message: string } }
  >
  /** The official Remote prompt surface; `signal` gates admission only. */
  prompt(request: AcpSessionPromptRequest, signal: AbortSignal): Promise<{ readonly accepted: true }>
}
export interface AgentRegistryLike {
  get(id: string): LiveAgentViewIdentity | undefined
  /** The official current turn/step boundary projection of one Session. */
  turnBoundaryOf(session: object): {
    readonly openTurnStartSeq: number | null
    readonly lastTurn: number
  }
}
export interface SessionRegistryLike {
  get(id: string): object | undefined
}
export interface ToolsServiceLike {
  getAll(scope?: object): readonly { readonly name: string }[]
}

/** The official one-item answer shape (`AskUserQuestionAnswerItem`). */
interface UserQuestionAnswerItemLike {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** The structural seam of the official `userQuestions` service. */
export interface UserQuestionServiceLike {
  /**
   * Commit ONE late answer for a continued timed call. `true` means the reply
   * was accepted into the Agent inbox; `false` that the call is no longer
   * answerable. A rejection keeps its official code (`REPLY_QUEUED`,
   * `BAD_ANSWER`, `CALLER_NOT_LIVE`, …).
   */
  answer(
    agent: LiveAgentViewIdentity,
    callId: string,
    answer: { readonly answers: readonly UserQuestionAnswerItemLike[] },
  ): boolean
}

/** One official continued timed question (`PendingUserQuestion`). */
interface PendingUserQuestionLike {
  readonly callId: string
  readonly questions: readonly AcpQuestionSpec[]
  readonly state: 'open' | 'continued'
}

/** The official `userQuestions` projection state as this seam reads it. */
export interface UserQuestionProjectionStateLike {
  readonly active: readonly PendingUserQuestionLike[]
  readonly settled: readonly { readonly callId: string }[]
}

/** The structural seam of the official `sessionProjections` registry. */
export interface SessionProjectionServiceLike {
  getProjections(session: object, keys?: readonly string[]): {
    readonly asOfSeq: number
    readonly values: Readonly<Record<string, unknown>>
    readonly meta: Readonly<Record<string, { readonly error?: boolean }>>
  }
  onChanged(listener: (session: object, key: string) => void): () => void
}

/** The official header facts a Session List/History read needs (structural). */
export interface SessionHeaderFactsLike {
  readonly id: string
  readonly cwd?: string
  readonly parentSession?: string
  readonly origin?: 'subagent' | 'side' | 'rewind'
}

/**
 * One title/header observation result of the official Session Query
 * (structural). The official `SessionTitleObservation` carries the folded
 * header as `value.session` (a `structuredClone` of the durable header) plus an
 * optional `value.title`; the seam is asserted against that official result in
 * `test/app/local-acp-host-cold-header.vitest.ts` so a renamed field cannot fall
 * through to `undefined` at runtime.
 */
export type SessionTitleObservationLike =
  | {
    readonly sessionId: string
    readonly status: 'fulfilled'
    readonly value: {
      readonly session: SessionHeaderFactsLike
      readonly title?: { readonly title: string }
    }
  }
  | { readonly sessionId: string; readonly status: 'rejected' }

/**
 * The structural seam of the official `sessionQuery` read surface. It is
 * declared structurally (never imported) so this Host composition root does
 * not pull a second physical copy of `dsh-session` into the program.
 */
export interface SessionQueryReadLike {
  readSession(sessionId: string): Promise<{
    readonly session: SessionHeaderFactsLike
    readonly events: readonly { readonly seq: number; readonly type: string; readonly data: unknown; readonly time?: number }[]
  }>
  readTitleSnapshots(sessionIds: readonly string[], signal?: AbortSignal): Promise<readonly SessionTitleObservationLike[]>
}

/**
 * The synchronous cancel seam of one live Agent. PO-3B calls these two official
 * methods only, always on the EXACT attached object and in the same Host
 * callback stack that read the current-turn fence.
 */
export interface AgentCancelSeamLike {
  readonly inbox: {
    remove(messageId: string): boolean
    readonly nextTurn: readonly { readonly id: string }[]
    readonly nextStep: readonly { readonly id: string }[]
  }
  cancel(cause: { readonly kind: 'user' }, options?: { readonly keepInbox?: boolean }): void
}

/** The official running/idle phase the turn fence cross-checks. */
export interface AgentStatusSeamLike {
  readonly status: 'idle' | 'running'
}

/** The exact official command descriptor/definition facts this adapter uses. */
export interface CommandDescriptorLike {
  readonly name: string
  readonly description: string
  readonly definitionId?: unknown
  readonly input?: { readonly hint?: string }
}

interface CommandExecutionLike {
  readonly result?: { readonly kind?: unknown; readonly text?: unknown }
}

export interface CommandRuntimeLike {
  list(agent: object): readonly CommandDescriptorLike[]
  find(agent: object, name: string): CommandDescriptorLike | undefined
  execute(
    agent: object,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<CommandExecutionLike | undefined>
}

interface AgentPresetInspectionLike {
  readonly id: string
  readonly modules: readonly { readonly moduleName: string }[]
  readonly leakedServices?: readonly string[]
}

export interface AgentPresetRegistryLike {
  inspectCompositions(ctx?: object): readonly AgentPresetInspectionLike[]
  serviceFor(agent: { readonly ctx: object }, name: 'compaction' | 'skills' | 'planMode'): unknown
}

/** The official root-only Agent Team write seam (structural). */
export interface AgentTeamServiceLike extends AcpAgentTeamService {}

/** The official subagent registry root resolver (structural). */
export interface SubagentRegistryLike {
  rootOf(agent: object): object
}

export interface WorkingDirectoryLike {
  get(session: object): string
}

interface SkillSummaryLike {
  readonly name?: unknown
  readonly description?: unknown
  readonly invocation?: { readonly userInvocable?: unknown }
}

export interface SkillRegistryLike {
  snapshot(options: {
    readonly cwd: string
    readonly scope: object
    readonly signal?: AbortSignal
  }): Promise<{ readonly skills: readonly SkillSummaryLike[]; readonly complete: boolean }>
}

export interface CompactionEngineLike {
  compactNow(agent: object, signal: AbortSignal): Promise<unknown>
}

/** The official command definition identities this Host may advertise. */
export const FEEDBACK_DEFINITION_ID = '@deepseek-ai/dsh-command-feedback'
export const COMPACT_DEFINITION_ID = '@deepseek-ai/dsh-command-compact'

/** Official generated preset identities whose compaction composition is audited. */
const AUDITED_COMPACTION_PRESETS: ReadonlySet<string> = new Set(['standard', 'chat', 'ptc', 'minimal', 'cordis'])

/** The audited official compaction modules of one isolated preset group. */
const AUDITED_COMPACTION_MODULES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
])

/** One live Agent exposes its exact Cordis context to the preset registry. */
interface HostAgentLike extends LiveAgentViewIdentity {
  readonly ctx: object
}

/** Fail closed unless the exact Agent/Session objects are still the live pair. */
export function assertExactHostIdentity(
  agents: AgentRegistryLike,
  sessions: SessionRegistryLike,
  agent: LiveAgentViewIdentity,
  session: object,
): void {
  if (agents.get(agent.id) !== agent || sessions.get(agent.id) !== session || agent.session !== session) {
    throw new AcpHostCommandError('stale', 'the exact Host Agent/Session identity is no longer current')
  }
}

/** Whether this Agent exposes the exact Cordis context required for preset reads. */
export function hasContext(agent: LiveAgentViewIdentity): agent is HostAgentLike {
  return typeof (agent as { readonly ctx?: unknown }).ctx === 'object' && (agent as { readonly ctx?: unknown }).ctx !== null
}

/** The active modules of the exact retained preset revision. */
function retainedInspection(
  agent: LiveAgentViewIdentity,
  presets: AgentPresetRegistryLike,
): AgentPresetInspectionLike | undefined {
  if (!hasContext(agent)) return undefined
  let inspections: readonly AgentPresetInspectionLike[]
  try {
    inspections = presets.inspectCompositions(agent.ctx)
  } catch {
    throw new AcpHostCommandError('unavailable', 'the retained preset composition could not be inspected')
  }
  if (inspections.length !== 1) return undefined
  return inspections[0]
}

function retainedModules(agent: LiveAgentViewIdentity, presets: AgentPresetRegistryLike): readonly string[] | undefined {
  return retainedInspection(agent, presets)?.modules.map(module => module.moduleName)
}

/** Whether the exact retained revision mounts the native human Skill loader. */
export function hasNativeSkillLoader(agent: LiveAgentViewIdentity, presets: AgentPresetRegistryLike): boolean {
  return retainedModules(agent, presets)?.includes('@deepseek-ai/dsh-tool-skill') === true
}

/**
 * Resolve the registry the exact retained loader actually consumes. The
 * standard composition mounts `tool-skill` against the global `skills`
 * service (there is no scoped isolate), while a custom composition may
 * publish an Agent-scoped registry. Prefer the scoped registry when it
 * exists; otherwise the official global service is the effective registry.
 * A missing/unusable registry is absent, never a third authority.
 */
export function readSkillRegistry(
  agent: LiveAgentViewIdentity,
  presets: AgentPresetRegistryLike,
  global: SkillRegistryLike | undefined,
): SkillRegistryLike | undefined {
  if (!hasContext(agent)) return undefined
  let scoped: unknown
  try {
    scoped = presets.serviceFor(agent, 'skills')
  } catch {
    // A failed authoritative read is not absence; never switch to the global
    // registry because the scoped read could not answer.
    throw new AcpHostCommandError('unavailable', 'the retained Skill service could not be resolved')
  }
  const registry = (scoped as SkillRegistryLike | undefined) ?? global
  return registry !== undefined && typeof registry.snapshot === 'function' ? registry : undefined
}

/**
 * The ONE audited compaction composition gate: exactly one retained revision,
 * the official basic engine + command definition modules, no other compaction
 * engine module, and the exact scoped service object.
 */
export function auditedCompactionEngine(
  agent: LiveAgentViewIdentity,
  presets: AgentPresetRegistryLike | undefined,
  expectedEngineClass: Function | undefined,
): CompactionEngineLike | undefined {
  if (presets === undefined || !hasContext(agent)) return undefined
  const inspection = retainedInspection(agent, presets)
  if (inspection === undefined || !AUDITED_COMPACTION_PRESETS.has(inspection.id)) return undefined
  const modules = inspection.modules.map(module => module.moduleName)
  if (!modules.includes('@deepseek-ai/dsh-compaction-basic')
    || !modules.includes('@deepseek-ai/dsh-command-compact')
    || !modules.filter(name => name.includes('compaction')).every(name => AUDITED_COMPACTION_MODULES.has(name))) {
    return undefined
  }
  let service: unknown
  try {
    service = presets.serviceFor(agent, 'compaction')
  } catch {
    throw new AcpHostCommandError('unavailable', 'the retained compaction service could not be resolved')
  }
  const engine = service as CompactionEngineLike | undefined
  if (engine === undefined || typeof engine.compactNow !== 'function') return undefined
  if (expectedEngineClass === undefined) return undefined
  try {
    if (!(engine instanceof expectedEngineClass)) return undefined
  } catch {
    return undefined
  }
  return engine
}

/** Project one official command definition onto the detached wire row. */
export function commandRow(definition: CommandDescriptorLike): AcpCommandCatalogRow {
  return {
    kind: 'command',
    name: definition.name,
    description: definition.description,
    ...definition.input?.hint === undefined ? {} : { inputHint: definition.input.hint },
  }
}

/**
 * Read the official authorized Session roster plus the durable title fold of
 * EXACTLY those ids. Titles are read only for ids the Session Controller
 * already admitted, so an ACP client can never receive an unauthorized title.
 * A per-session title failure leaves that row without a title instead of
 * failing the whole roster.
 */
export async function readAuthorizedSessionRows(
  sessionController: SessionControllerLike,
  sessionQuery: SessionQueryReadLike | undefined,
  signal: AbortSignal | undefined,
): Promise<readonly AcpSessionReadRow[]> {
  const page = await sessionController.list({}, signal ?? new AbortController().signal)
  const rows: AcpSessionReadRow[] = page.items.map(item => ({
    sessionId: item.sessionId,
    updatedAt: item.updatedAt,
    ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
    ...(item.origin === undefined ? {} : { origin: item.origin }),
  }))
  if (sessionQuery === undefined || rows.length === 0) return rows
  const titles = new Map<string, string>()
  for (const result of await sessionQuery.readTitleSnapshots(rows.map(row => row.sessionId), signal)) {
    if (result.status !== 'fulfilled') continue
    const title = result.value.title?.title
    if (title !== undefined && title.length > 0) titles.set(result.sessionId, title)
  }
  return rows.map(row => {
    const title = titles.get(row.sessionId)
    return title === undefined ? row : { ...row, title }
  })
}

/** Project one official Session header onto the neutral history facts. */
export function headerFactsOf(header: SessionHeaderFactsLike): AcpHistoryHeader {
  return {
    sessionId: header.id,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
  }
}

/** Read ONE detached official projection value of the exact Session, or `undefined`. */
export function projectionValueOf(
  projections: SessionProjectionServiceLike | undefined,
  session: object,
  key: string,
): unknown {
  if (projections === undefined) return undefined
  const snapshot = projections.getProjections(session, [key])
  return snapshot.meta[key]?.error === true ? undefined : snapshot.values[key]
}

/** Detach one official answer batch into the mutable wire shape consumers expect. */
export function detachAnswerBatch(answer: AcpQuestionAnswer): { answers: Array<{ id: string; selected: string[]; custom?: string }> } {
  return {
    answers: answer.answers.map(item => ({
      id: item.id,
      selected: [...item.selected],
      ...item.custom === undefined ? {} : { custom: item.custom },
    })),
  }
}

/** A stable code from an official RemoteError without importing its class. */
export function remoteErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}
