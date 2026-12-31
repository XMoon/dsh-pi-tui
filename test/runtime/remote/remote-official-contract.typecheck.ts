/**
 * Compile-time compatibility of the pinned official Client/Remote faces
 * with the product adapter sources. Included by tsconfig.json; no runtime
 * test or function keep-alive is necessary for TypeScript to check the bodies.
 */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IJobs } from '@deepseek-ai/dsh-api-job-controller/client'
import type { ConnectionGenerationState } from '@deepseek-ai/dsh-client-connection/client'
import type { ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
// The generated namespace augmentations (`session`, `commands`, `subagents`,
// `skills`, `agentPresets`, `pluginManager`) are declared by each package's
// `./remote` face; this public assembly entry references them all, so the
// `ClientRemote[...]` indexed accesses below resolve to the published contract.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-agent-team/remote'
import type { RemoteClientRuntime } from '../../support/m3-inprocess/client-runtime.ts'
import { RemoteConfigPort } from '../../../src/runtime/remote/config-remote.ts'
import { RemoteSessionReader } from '../../../src/runtime/remote/session-reader-remote.ts'
import { RemoteSessionWriter, type RemotePromptSerializer } from '../../../src/runtime/remote/session-writer-remote.ts'
import { RemoteSessionLifecycle, type RemoteWorkspaceNamespaceLike } from '../../../src/runtime/remote/session-lifecycle-remote.ts'
import { RemoteModelCatalog, type RemoteLlmRemotes } from '../../../src/runtime/remote/model-remote.ts'
import { RemotePresetCatalog } from '../../../src/runtime/remote/preset-remote.ts'
import { RemotePendingInputReader } from '../../../src/runtime/remote/pending-input-reader-remote.ts'
import { RemoteHostCommandPort } from '../../../src/runtime/remote/host-command-remote.ts'
import { RemoteSubagentPort, type RemoteSubagentSource } from '../../../src/runtime/remote/subagent-remote.ts'
import { RemoteTaskReader } from '../../../src/runtime/remote/task-read-remote.ts'
import { RemotePresentationReader } from '../../../src/runtime/remote/presentation-read-remote.ts'
import { RemoteSurfaceAuthorityReader } from '../../../src/runtime/remote/surface-authority-remote.ts'
import { RemoteSubmissionPresentation } from '../../../src/app/remote/submission-presentation.ts'
import { RemotePluginManagerPort } from '../../../src/runtime/remote/plugin-manager-remote.ts'
import { RemoteJobObservationPort } from '../../../src/runtime/remote/job-observation-remote.ts'
import { RemoteSkillCatalog } from '../../../src/runtime/remote/skill-remote.ts'
import { createRemoteSemantics, remoteRuntimeSourceOf } from '../../../src/app/remote/semantics.ts'
import { RemoteHostFilePort } from '../../../src/runtime/remote/host-file-remote.ts'
import { RemoteInteractionPort } from '../../../src/runtime/remote/interaction-remote.ts'
import {
  RemoteSessionWorkspaceFacts,
  type RemoteSessionStatusEventsLike,
  type RemoteWorkspaceStreamSource,
} from '../../../src/runtime/remote/session-workspace-facts-remote.ts'
import {
  RemoteHostDirectoryBrowsePort,
  type RemoteDirectoryPickerNamespace,
} from '../../../src/runtime/remote/host-directory-browse-remote.ts'
import { RemoteTeamModePort } from '../../../src/runtime/remote/team-mode-remote.ts'
import {
  acquireCompanionViewReference,
  type CompanionViewReference,
} from '../../../src/runtime/remote/session-reference.ts'
import { RemoteSidechatPort } from '../../../src/runtime/remote/sidechat-remote.ts'
import type { SidechatPort } from '../../../src/runtime/sidechat-port.ts'
import type { ContextPressureProjection, ContextBreakdownProjection, TokenUsageProjection } from '@deepseek-ai/dsh-token-meter'
import type { TurnOutlineEntry } from '@deepseek-ai/dsh-session-turn-outline/types'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionsValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
import type { InboxWireState } from '@deepseek-ai/dsh-agent/types'

function officialSessionReader(sessions: ISessions, generation: ConnectionGenerationState): RemoteSessionReader {
  return new RemoteSessionReader(sessions, generation)
}

function officialSessionWriter(
  sessions: ISessions,
  generation: ConnectionGenerationState,
  serializer: RemotePromptSerializer,
): RemoteSessionWriter {
  return new RemoteSessionWriter(sessions, generation, serializer)
}

function officialSessionLifecycle(
  sessions: ISessions,
  generation: ConnectionGenerationState,
  workspace: ClientRemote['workspace'],
  session: ClientRemote['session'],
): RemoteSessionLifecycle {
  return new RemoteSessionLifecycle(sessions, generation, workspace, session, passthroughSessionAllocation, () => 'current')
}

/** WS-2: the official generated `workspace` namespace satisfies the
 *  lifecycle's narrow pre-selection source with no cast. */
function officialWorkspaceNamespace(remote: ClientRemote): RemoteWorkspaceNamespaceLike {
  return remote.workspace
}

function officialModelCatalog(
  session: ClientRemote['session'],
  models: ClientRemote['models'],
  sessions: ISessions,
  generation: ConnectionGenerationState,
): RemoteModelCatalog {
  return new RemoteModelCatalog(session, models, sessions, generation)
}

function officialPresetCatalog(
  presets: ClientRemote['agentPresets'],
  generation: ConnectionGenerationState,
): RemotePresetCatalog {
  return new RemotePresetCatalog(presets, generation)
}

function officialPendingInputReader(
  sessions: ISessions,
  generation: ConnectionGenerationState,
): RemotePendingInputReader {
  return new RemotePendingInputReader(sessions, generation)
}

function officialHostCommandPort(commands: ClientRemote['commands']): RemoteHostCommandPort {
  return new RemoteHostCommandPort(commands, {
    upload: async (_sessionId, file) => ({
      receiptId: 'receipt-official',
      file: { attachmentId: 'attachment-official', name: file.name, bytes: file.byteLength },
    }),
  })
}

function officialSubagentPort(
  subagents: ClientRemote['subagents'],
  generation: ConnectionGenerationState,
): RemoteSubagentPort {
  // The official generated namespace must assign directly, including the new
  // `selectModelByUser` Remote method — no structural re-declaration or cast.
  const source: RemoteSubagentSource = subagents
  return new RemoteSubagentPort(source, () => 'current', generation)
}

function officialTaskReader(
  sessions: ISessions,
  jobs: IJobs,
  generation: ConnectionGenerationState,
): RemoteTaskReader {
  return new RemoteTaskReader(sessions, jobs, generation)
}

function officialPresentationReader(
  sessions: ISessions,
  generation: ConnectionGenerationState,
): RemotePresentationReader {
  return new RemotePresentationReader(sessions, generation)
}

function officialSurfaceAuthorityReader(
  commands: ClientRemote['commands'],
  generation: ConnectionGenerationState,
): RemoteSurfaceAuthorityReader {
  return new RemoteSurfaceAuthorityReader({ commands }, generation)
}

function officialSubmissionPresentation(
  sessions: ISessions,
  generation: ConnectionGenerationState,
): RemoteSubmissionPresentation {
  return new RemoteSubmissionPresentation(sessions, generation)
}

function officialPluginManagerPort(
  remote: ClientRemote,
  generation: ConnectionGenerationState,
): RemotePluginManagerPort {
  return new RemotePluginManagerPort(remote, generation)
}

function officialJobObservationPort(jobs: IJobs): RemoteJobObservationPort {
  return new RemoteJobObservationPort(jobs)
}

/** Session Workspace PR1: the official generated `directoryPicker` namespace
 *  satisfies the browse adapter's declared source with NO cast. */
function officialHostDirectoryBrowseNamespace(
  directoryPicker: ClientRemote['directoryPicker'],
): RemoteDirectoryPickerNamespace {
  return directoryPicker
}

function officialHostDirectoryBrowsePort(
  directoryPicker: ClientRemote['directoryPicker'],
  generation: ConnectionGenerationState,
): RemoteHostDirectoryBrowsePort {
  return new RemoteHostDirectoryBrowsePort(directoryPicker, generation)
}

/** FR1: the official generated `agentTeams` namespace and the published
 *  `ISessions` binding/list face satisfy the Team port's source with NO cast. */
function officialTeamModePort(
  sessions: ISessions,
  remote: ClientRemote,
  generation: ConnectionGenerationState,
): RemoteTeamModePort {
  return new RemoteTeamModePort({
    sessions,
    remote: { agentTeams: remote.agentTeams },
    connection: { generation },
  })
}

function officialSkillCatalog(
  skills: ClientRemote['skills'],
  piTuiSkills: import('../../../src/runtime/remote/skill-remote.ts').PiTuiSkillsRemotes,
  generation: ConnectionGenerationState,
): RemoteSkillCatalog {
  return new RemoteSkillCatalog(skills, piTuiSkills, generation)
}

/** TS8-HF1: the Session `@` source is the PRIVATE `piTuiFileReferences`
 * contribution this bundle mounts itself (its namespace type is augmented by
 * `runtime/remote/pi-tui-file-reference-contract.ts`), not an upstream face.
 * The proof is still a real structural assignability check: the mounted Client
 * namespace must satisfy the adapter's declared source type with no cast. */
function piTuiHostFilePort(
  fileReferences: ClientRemote['piTuiFileReferences'],
  generation: ConnectionGenerationState,
): RemoteHostFilePort {
  return new RemoteHostFilePort(fileReferences, generation)
}


/** The official `Session.loadThrough(seq)` jump face (W5): the Remote
 * PresentationReader's paging target, straight off the published Client
 * binding type. */
function officialLoadThroughFace(
  binding: NonNullable<ReturnType<ISessions['binding']>>,
): (seq: SessionSeq) => Promise<void> {
  return binding.session.loadThrough
}

/** The official context-pressure projection face (W1): the exact published
 * `ContextPressureProjection` the occupancy numerator reads. */
function officialContextPressureFace(): ContextPressureProjection {
  return { projectedTokens: 1, pressureTokens: 2, contextWindow: 3 }
}

/** The official context-breakdown/usage faces (W6 status projection). */
function officialContextFactFaces(): { breakdown: ContextBreakdownProjection; usage: TokenUsageProjection } {
  return {
    breakdown: { systemTokens: 1, toolsTokens: 2, messageTokens: 3 },
    usage: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
  }
}

/** M5-U-A: the official `ISessions` read face, the generated `session`
 *  namespace and the generated `workspace` namespace satisfy the facts
 *  adapter's one-source face with NO cast — the passive `session.state` /
 *  `session.projections` methods and `workspace.follow` are the published
 *  contract, not a test-only shape. */
/** The real generated forwarded-event seat, narrowed to the ONE event the
 *  activity observation consumes. The generated `$on` is one generic method
 *  bound to its own service state (the P11 same-Host wire smoke caught the
 *  unbound failure), so the production runtime binds it once. */
function officialSessionStatusEvents(remote: ClientRemote): RemoteSessionStatusEventsLike {
  return remote.$on.bind(remote) as unknown as RemoteSessionStatusEventsLike
}

function officialSessionWorkspaceFacts(
  runtime: import('../../support/m3-inprocess/client-runtime.ts').RemoteClientRuntime,
  generation: ConnectionGenerationState,
): RemoteSessionWorkspaceFacts {
  return new RemoteSessionWorkspaceFacts({
    sessions: runtime.sessions,
    remote: { session: runtime.remote.session, workspace: runtime.remote.workspace },
    connection: { generation },
    events: {
      onSessionStatus: listener => officialSessionStatusEvents(runtime.remote)('api-session/status', listener),
    },
    // The mounted Client domain's own reconnecting stream source (the captured
    // `ClientRemote.$stream` receiver and the Gateway module's OWN carrier-error
    // constructor), not a test-only stand-in.
    workspaceStream: runtime.workspaceStream,
    initialGeneration: runtime.initialGeneration,
  })
}

/** The mounted domain's reconnecting stream source is the SAME narrow source
 *  shape the per-open `recovering` Workspace follow consumes. */
function officialWorkspaceStreamSource(
  runtime: import('../../support/m3-inprocess/client-runtime.ts').RemoteClientRuntime,
): RemoteWorkspaceStreamSource {
  return runtime.workspaceStream
}

/** M5-U-A: the official projection PAYLOAD the Attention classification reads
 *  — `sequenced` cut, typed `userQuestions.active` (callId/state/intent) and
 *  the `inbox` lanes — is the published `SessionProjectionValues` shape, with
 *  NO cast. The Runtime adapter parses the same JSON-safe value structurally
 *  because it may not import Host packages; this proof keeps the field names
 *  and value domains pinned to the published declarations. */
function officialQuestionProjectionPayload(value: SessionProjectionsValue): {
  readonly active: readonly {
    readonly callId: string
    readonly state: 'open' | 'continued'
    readonly intents: readonly string[]
  }[]
  readonly lanes: readonly ('next-step' | 'next-turn')[]
} {
  if (value === null || value.kind !== 'sequenced') return { active: [], lanes: [] }
  const questions: UserQuestionProjectionView | undefined = value.values.userQuestions
  const inbox: InboxWireState | undefined = value.values.inbox
  return {
    active: (questions?.active ?? []).map(entry => ({
      callId: String(entry.callId),
      state: entry.state,
      intents: entry.questions.flatMap(question =>
        question.intent === undefined ? [] : [question.intent.kind]),
    })),
    lanes: inbox === undefined ? [] : (['next-step', 'next-turn'] as const),
  }
}

/** The M3-3A partial assembly constructs from the REAL M3-1 runtime — a
 * compile-time proof that `RemoteClientRuntime` satisfies the narrow
 * one-source face (the same sessions service, Remote namespaces and
 * Connection generation source feed every adapter). */
function officialM3ASemanticsAssembly(
  runtime: import('../../support/m3-inprocess/client-runtime.ts').RemoteClientRuntime,
  options: {
    promptSerializer: import('../../../src/runtime/remote/session-writer-remote.ts').RemotePromptSerializer
    fileReceiptUploader: import('../../../src/runtime/remote/file-upload-remote.ts').RemoteFileReceiptUploader
  },
): ReturnType<typeof createRemoteSemantics> {
  return createRemoteSemantics(remoteRuntimeSourceOf(runtime), options)
}

/** The published turn-outline projection has the fields the picker maps. */
function officialTurnOutlineFace(seq: SessionSeq): readonly TurnOutlineEntry[] {
  return [{ turn: 1, seq, prompt: 'p', response: 'r' }]
}

/** The official `llm` namespace satisfies the wizard-probe source (W2): the
 * Remote catalog's `discoverModels` maps `ClientRemote['llm']` directly. */
function officialLlmDiscoverModelsSource(llm: ClientRemote['llm']): RemoteLlmRemotes {
  return llm
}


import { passthroughSessionAllocation } from '../../support/session-allocation-stub.ts'

/** The M3-3B Remote interaction adapter constructs from the REAL Client
 *  runtime faces with no cast: the published `userQuestions` namespace and
 *  the forwarded-event `$on` seat must satisfy the adapter's narrow source. */
function officialRemoteInteractionPort(
  sessions: ISessions,
  remote: ClientRemote,
  generation: ConnectionGenerationState,
): RemoteInteractionPort {
  return new RemoteInteractionPort({
    sessions,
    remote: { userQuestions: remote.userQuestions, $on: remote.$on },
    connection: { generation },
  })
}

/** The published settings and credentials Remote faces satisfy the production
 * Remote ConfigPort source without casts. */
function officialRemoteWebConfig(runtime: RemoteClientRuntime): RemoteConfigPort {
  return new RemoteConfigPort({ remote: runtime.remote, connection: runtime.connection })
}

/** PR1: the official `ISessions` face satisfies the companion-view reference
 *  acquisition with NO cast (the official source label is augmented in-module). */
function officialCompanionViewReference(sessions: ISessions, id: string): CompanionViewReference {
  return acquireCompanionViewReference(sessions, id)
}

/** PR1: the published `ISessions` list face and Connection generation satisfy
 *  the sidechat adapter's session source with NO cast. */
function officialSidechatPort(sessions: ISessions, generation: ConnectionGenerationState): SidechatPort {
  return new RemoteSidechatPort({ namespace: undefined, sessions, generation })
}
