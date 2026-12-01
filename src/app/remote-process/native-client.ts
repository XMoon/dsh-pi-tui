import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { IJobs } from '@deepseek-ai/dsh-api-job-controller/client'
import type { JobListFrame } from '@deepseek-ai/dsh-api-job-controller/types'
import type {
  ISessions,
  SessionBinding,
  SessionReference,
  SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionAddress,
  SessionEventsPage,
  SessionEventEntry,
  SessionState,
  SessionSummary as SessionListRow,
  SessionPageRequest,
  SessionProjectionsValue,
  SessionSearchValue,
  SessionWaitValue,
  SessionWireHeader,
  SkillEntry,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { CommandDescriptor, CommandExecution } from '@deepseek-ai/dsh-commands/types'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/types'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'

import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { MountedRemoteClientDomains, MountedRemoteClientDomainPrerequisites } from '../remote/client-runtime.ts'
import type { InstalledLocalClientTransport, LocalClientTransport, LocalTransportStatus } from './local-transport.ts'
import type { LocalInstanceRecord } from './local-discovery.ts'
import type { PiTuiSessionPolicyNamespace } from '../../runtime/remote/pi-tui-session-policy-contract.ts'
import type { SessionPolicyRead } from '../../runtime/session-policy-port.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import type { RemoteFileReceiptUploader } from '../../runtime/remote/file-upload-remote.ts'
import type { RemoteWriteFailure } from '../../runtime/remote/write-failure.ts'
import { createRemoteFileReceiptUploader } from '../../runtime/remote/file-upload-remote.ts'
import {
  classifyRemoteModelFailure,
} from '../../runtime/remote/model-remote.ts'
import {
  classifyRemotePresetFailure,
} from '../../runtime/remote/preset-remote.ts'
import {
  classifyRemoteWriteFailure,
  remoteFailureCode,
  remoteFailureMessage,
} from '../../runtime/remote/write-failure.ts'
import { RemoteTaskReader } from '../../runtime/remote/task-read-remote.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { observeSettled, runDetached, runOwned } from '../../runtime/process/tasks.ts'
import { GATEWAY_PRE_INVOCATION_CODES, isRemoteBusinessRefusalCode } from '../../runtime/write-outcome.ts'
import { mergeCause } from '../remote/dispose-cause.ts'
import { createDiag, type Diag } from '../../runtime/process/diagnostics.ts'
import {
  assertClientHostCompatible,
  assertRecordedHostKernelIdentityCurrent,
  authenticateLocalHost,
  inspectHostProcess,
  readLocalRecord,
} from './local-discovery.ts'
import {
  installedPackageRootFromEntry,
  inspectInstalledProfileScope,
  readInstalledDshVersion,
} from './local-scope.ts'
import {
  createNativeContinuedQuestionReceiver,
  type NativeContinuedDeliveryReservation,
  type NativeContinuedQuestionReceiver,
} from './native-client-continued.ts'
import { abortable } from './native-client-operations.ts'
import { promptResolutionOf } from './native-client-prompt.ts'
import { completeNativeClientRealm, reserveNativeClientRealm } from './native-client-realm.ts'
import { readNativeWorkspaceBaseline } from './native-client-workspace.ts'
import { publishedSessionIdOfCreateError } from './session-create-facts.ts'
import { nativePromptWriteFailure, nativeWriteFailure } from './native-client-write-result.ts'
import {
  nativeJsonValueOf,
  projectNativeSessionWindow,
  sessionEventOf,
  type NativeSessionWindowProjection,
} from './native-client-window.ts'
import {
  prepareNativeSubagentActivity,
  settleNativeSubagentActivity,
  type NativeSubagentActivityDeps,
  type PreparedNativeSubagentActivity,
} from './native-client-subagents.ts'

type SessionId = SessionReference['sessionId']
type WorkspaceId = NonNullable<NonNullable<Parameters<ISessions['create']>[0]>['workspaceId']>

export const NATIVE_CLIENT_API_VERSION = 1 as const

const NATIVE_DSH_VERSION = '0.2.2-rc.5'
const NATIVE_PACKAGE_NAME = '@xmoon76/dsh-pi-tui'
const NATIVE_PROJECTION_KEYS = ['title', 'plan', 'tokenUsage', 'contextPressure', 'userQuestions', 'inbox'] as const

export type NativeJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly NativeJsonValue[]
  | { readonly [key: string]: NativeJsonValue }

export interface NativeFailure {
  readonly code: string
  readonly message: string
}

export type NativeNotDispatchedFailure = { readonly kind: 'not-dispatched' } & NativeFailure
export type NativeRejectedFailure = { readonly kind: 'rejected' } & NativeFailure
export type NativeUnsupportedFailure = { readonly kind: 'unsupported' } & NativeFailure
export type NativeUnavailableFailure = { readonly kind: 'unavailable' } & NativeFailure
export type NativeStaleFailure = { readonly kind: 'stale' } & NativeFailure
export type NativeClosedFailure = { readonly kind: 'closed' } & NativeFailure

/** A dispatched write whose outcome could not be proven. */
export type NativeUnknownFailure = { readonly kind: 'unknown' } & NativeFailure

/** A create/open unknown that genuinely knows the requested Session id. */
export type NativeUnknownRequestedFailure = NativeUnknownFailure & {
  readonly requestedSessionId: string
}

/** A permission/Plan unknown; commandId is known only after a settled execution. */
export type NativeConfigurationUnknownFailure = NativeUnknownFailure & {
  readonly commandId?: string
}

/** Actual read outcomes: no accepted, committed or unknown success claim. */
export type NativeReadFailure =
  | NativeRejectedFailure
  | NativeUnsupportedFailure
  | NativeUnavailableFailure
  | NativeStaleFailure
  | NativeClosedFailure
export type NativeReadResult<T> = { readonly kind: 'ok'; readonly value: T } | NativeReadFailure

/** A read result that can also prove a caller cancellation before dispatch. */
export type NativeCancellableReadResult<T> = NativeReadResult<T> | NativeNotDispatchedFailure

/** Actual mutation outcomes: no generic `ok` and no admission ACK. */
export type NativeMutationFailure =
  | NativeRejectedFailure
  | NativeUnknownFailure
  | NativeUnsupportedFailure
  | NativeUnavailableFailure
  | NativeStaleFailure
  | NativeClosedFailure
export type NativeMutationResult<T> = { readonly kind: 'committed'; readonly value: T } | NativeMutationFailure

/** A permission/Plan configuration mutation: only this family correlates a settled command. */
export type NativeConfigurationMutationFailure =
  | Exclude<NativeMutationFailure, NativeUnknownFailure>
  | NativeConfigurationUnknownFailure
export type NativeConfigurationMutationResult<T> =
  | { readonly kind: 'committed'; readonly value: T }
  | NativeConfigurationMutationFailure

/** One official admission ACK; never a committed, stopped or terminal claim. */
export type NativeAdmissionResult<T> = { readonly kind: 'accepted'; readonly value: T } | NativeMutationFailure

export type NativeCreateResult =
  | { readonly kind: 'committed'; readonly value: { readonly sessionId: string } }
  | {
    readonly kind: 'published-with-error'
    readonly sessionId: string
    readonly code: string
    readonly message: string
    readonly requestedSessionId?: string
  }
  | NativeRejectedFailure
  | NativeUnavailableFailure
  | NativeClosedFailure
  | NativeUnknownRequestedFailure

export type NativeOpenResult =
  | { readonly kind: 'ok'; readonly value: NativeSession }
  | NativeUnavailableFailure
  | NativeStaleFailure
  | NativeClosedFailure
  | NativeUnknownRequestedFailure

export type NativePromptFailure =
  | NativeNotDispatchedFailure
  | NativeRejectedFailure
  | NativeUnsupportedFailure
  | NativeUnavailableFailure
  | NativeStaleFailure
  | NativeClosedFailure
export type NativePromptResult =
  | { readonly kind: 'accepted'; readonly requestId: string }
  | ({ readonly kind: 'unknown'; readonly requestId: string } & NativeFailure)
  | NativePromptFailure

type NativeAdmissionFailure =
  | NativeNotDispatchedFailure
  | NativeStaleFailure
  | NativeClosedFailure

export interface NativePromptResolutionOptions {
  readonly maxMessages?: number
  readonly pageLimit?: number
  readonly signal?: AbortSignal
}

export type NativePromptResolution =
  | { readonly source: 'accepted-echo'; readonly requestId: string }
  | {
      readonly source: 'inbox-insertion'
      readonly requestId: string
      readonly messageId: string
      readonly target: 'next-turn' | 'next-step'
      readonly seq: number
    }
  | {
      readonly source: 'user-message'
      readonly requestId: string
      readonly messageId: string
      readonly seq: number
      readonly turn?: number
      readonly step?: number
    }

export type NativePromptResolutionResult =
  | { readonly kind: 'accepted'; readonly requestId: string; readonly value: NativePromptResolution }
  | ({ readonly kind: 'unknown'; readonly requestId: string } & NativeFailure)
  | Exclude<NativePromptResult, { readonly kind: 'accepted' | 'unknown' }>

export interface NativeDarwinKernelIdentity {
  readonly platform: 'darwin'
  readonly pid: number
  readonly bootUUID: string
  readonly uniqueId: string
  readonly parentUniqueId: string
  readonly processUUID: string
  readonly startSec: string
  readonly startUsec: string
  readonly ppid: number
  readonly pgid: number
  readonly sid: number
  readonly uid: number
  readonly state: number
}

export type NativeHostKernelIdentity =
  | { readonly platform: 'linux'; readonly hostStarttime: string }
  | NativeDarwinKernelIdentity

export interface NativeHostIdentity {
  readonly scopeId: string
  readonly instanceId: string
  readonly hostPid: number
  readonly kernel: NativeHostKernelIdentity
  readonly protocol: string
  readonly dshVersion: string
  readonly bundleVersion: string
  readonly buildId: string
}

export type NativeLocalizedText = string | { readonly en: string; readonly [locale: string]: string }

export interface NativeQuestionOption {
  readonly label: string
  readonly description?: string
}

export type NativeQuestionIntent =
  | {
    readonly kind: 'plan-review'
    readonly approve: string
    readonly callId?: string
  }
  | {
    readonly kind: 'approval'
    readonly approve: string
    readonly reject: string
    readonly always?: string
    readonly subject?: { readonly name: string; readonly icon?: string }
    readonly display?: {
      readonly question: { readonly en: string; readonly [locale: string]: string }
      readonly detail?: { readonly en: string; readonly [locale: string]: string }
      readonly approve?: { readonly en: string; readonly [locale: string]: string }
    }
  }

export interface NativeQuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly NativeQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: NativeQuestionIntent
}

export interface NativeQuestionRequest {
  readonly sessionId: string
  readonly callId?: string
  readonly timed?: boolean
  readonly questions: readonly NativeQuestionItem[]
  readonly signal?: AbortSignal
}

export interface NativeQuestionAnswer {
  readonly answers: readonly {
    readonly id: string
    readonly selected: readonly string[]
    readonly custom?: string
  }[]
}

export interface NativeApprovalRequest {
  readonly sessionId: string
  readonly callId?: string
  readonly toolName: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
}

export type NativeApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface NativeAttachOptions {
  readonly dshAnchor: string
  readonly profile: string
  readonly expectedScopeId?: string
  readonly expectedInstanceId?: string
  readonly signal?: AbortSignal
  readonly onQuestion?: (request: NativeQuestionRequest) => Promise<NativeQuestionAnswer>
  readonly onApproval?: (request: NativeApprovalRequest) => Promise<NativeApprovalOutcome>
}

export interface NativeClientStatus {
  readonly transport: 'connecting' | 'connected' | 'disconnected' | 'closed'
  readonly generationId?: number
  readonly activeWrappers: number
  readonly liveSockets: number
  readonly pendingInteractions: number
  readonly interactionIdentityGaps: number
  readonly identity: NativeHostIdentity
}

export interface NativeSessionSummary {
  readonly sessionId: string
  readonly title?: string
  readonly cwd?: string
  readonly agentAvailable: boolean
  readonly running: boolean
  readonly blank: boolean
  readonly updatedAt: number
  readonly parentSessionId?: string
  readonly origin?: 'subagent'
  readonly formatStatus?: 'current' | 'migration-required'
}

export interface NativeHistoryOptions {
  readonly beforeSeq?: number
  readonly throughSeq?: number
  readonly maxMessages?: number
  readonly turnWindow?: {
    readonly minMessages: number
    readonly minTurns: number
  }
}

/** Cancellation for one root passive read. */
export interface NativeReadOptions {
  readonly signal?: AbortSignal
}

export interface NativeRootHistoryOptions extends NativeHistoryOptions, NativeReadOptions {}

export interface NativeWaitOptions extends NativeReadOptions {
  readonly timeoutMs?: number
  readonly afterSeq?: number
  readonly maxMessages?: number
}

export interface NativeSessionEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: NativeJsonValue
  readonly ignorable?: true
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
  readonly sourceEventSeqs?: readonly number[]
}

export interface NativeLiveChunkEvent {
  readonly type: 'assistant/live-chunk'
  readonly seq: number
  readonly time: number
  readonly data: {
    readonly attemptId: string
    readonly turn: number
    readonly step: number
    readonly chunk: NativeJsonValue
  }
}

export type NativeSessionEventEntry =
  | { readonly type: 'event'; readonly event: NativeSessionEvent }
  | { readonly type: 'transient'; readonly event: NativeLiveChunkEvent }

export type NativeSessionChange =
  | { readonly kind: 'replace'; readonly entries: readonly NativeSessionEventEntry[] }
  | { readonly kind: 'prepend'; readonly entries: readonly NativeSessionEventEntry[] }
  | { readonly kind: 'append'; readonly entries: readonly NativeSessionEventEntry[] }
  | {
    readonly kind: 'settle-assistant'
    readonly attemptId: string
    readonly entry?: NativeSessionEventEntry
  }

export interface NativeHistoryPage {
  readonly cursor: number
  readonly records: readonly NativeSessionEventEntry[]
  readonly hasMore: boolean
}

/** One passive Session header, read from its exact official follow opening. */
export interface NativeSessionInfo {
  readonly sessionId: string
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSessionId?: string
  readonly isSeeded: boolean
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** One bounded official Session content-search result. */
export interface NativeSessionSearchResult {
  readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
  readonly hasMore: boolean
}

export interface NativeSessionQueuedItem {
  readonly id: string
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: string
  readonly content: readonly NativeJsonValue[]
}

export interface NativeSessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly NativeSessionQueuedItem[] | null
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[]
}

export interface NativeSessionWaitResult {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: NativeSessionState
  readonly output: { readonly records: readonly NativeSessionEventEntry[]; readonly truncated: boolean }
}

export interface NativeSessionHistoryWindow {
  readonly entries: readonly NativeSessionEventEntry[]
  readonly hasMore: boolean
  readonly revision: number
  readonly change: NativeSessionChange
}

export interface NativeFileAttachmentRef {
  readonly attachmentId: string
  readonly name: string
  readonly bytes: number
}

export interface NativeImageAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

export interface NativePendingSubmission {
  readonly requestId: string
  readonly placement: 'transcript' | 'queued' | 'steering'
  readonly time: number
  readonly text: string
  readonly attachments: readonly (
    | { readonly type: 'image'; readonly value: {
      readonly previewUrl?: string
      readonly name?: string
      readonly width?: number
      readonly height?: number
    } }
    | { readonly type: 'file'; readonly value: NativeFileAttachmentRef }
  )[]
}

export interface NativePlanProjection {
  readonly active: boolean
  readonly pending: boolean
}

export interface NativeTokenUsage {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

export interface NativeContextPressure {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

export interface NativeUserQuestionProjection {
  readonly active: readonly {
    readonly callId: string
    readonly questions: readonly NativeQuestionItem[]
    readonly state: 'open' | 'continued'
  }[]
  readonly settled: readonly {
    readonly callId: string
    readonly answers: readonly {
      readonly id: string
      readonly selected: readonly string[]
      readonly custom?: string
    }[]
  }[]
}

export interface NativeSessionSnapshot {
  readonly sessionId: string
  readonly pendingSubmissions: readonly NativePendingSubmission[]
  readonly running: boolean
  readonly subagent: {
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  } | null
  readonly removed: boolean
  readonly openState: 'cold' | 'loading' | 'open' | 'error'
  readonly openError: NativeFailure | null
  readonly hasMore: boolean
  readonly historyWasPartial: boolean
  readonly loadingOlder: boolean
  readonly historyLoadStatus: 'idle' | 'loading' | 'pendingConsumption' | 'error'
  readonly promptError: {
    readonly op: 'send' | 'stop'
    readonly error: NativeFailure
  } | null
  readonly blank: boolean
  readonly lastAgentError: string | null
  readonly promptAttempted: boolean
  readonly awaitingFirstTurn: boolean
  readonly projections: {
    readonly state: 'idle' | 'loading' | 'ready' | 'error' | 'migration-required'
    readonly title?: string | null
    readonly plan?: NativePlanProjection
    readonly tokenUsage?: NativeTokenUsage
    readonly contextPressure?: NativeContextPressure
    readonly userQuestions?: NativeUserQuestionProjection
    readonly inbox?: {
      readonly 'next-turn': readonly NativeJsonValue[]
      readonly 'next-step': readonly NativeJsonValue[]
    }
  }
}

export interface NativeSessionView {
  readonly sessionId: string
  readonly snapshot: NativeSessionSnapshot
  readonly window: NativeSessionHistoryWindow
  readonly reconcileRequired: boolean
}

export type NativePromptPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: NativeImageAttachmentRef['mediaType']
    readonly bytes: Uint8Array
    readonly name?: string
  }
  | { readonly type: 'file'; readonly name: string; readonly bytes: Uint8Array }

export interface NativePromptInput {
  readonly content: readonly NativePromptPart[]
  readonly mode?: 'queue' | 'steer'
  readonly signal?: AbortSignal
}

export type NativeQueueAction =
  | { readonly kind: 'edit'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

export interface NativeModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface NativeModelSelectionProjection {
  readonly lastUsed: NativeModelSelection | null
  readonly next: NativeModelSelection | null
}

export interface NativeModelCatalog {
  readonly default: NativeModelSelection
  readonly routableProviders: readonly string[]
  readonly groups: readonly {
    readonly id: string
    readonly name: string
    readonly models: readonly {
      readonly id: string
      readonly name: string
      readonly description?: string
      readonly reasoning?: {
        readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
        readonly defaultEffort?: string
      }
      readonly badge?: { readonly text: NativeLocalizedText; readonly tone: 'neutral' | 'info' | 'success' | 'warning' }
    }[]
  }[]
  readonly failures: readonly { readonly id: string; readonly name: string; readonly message: string }[]
}

export interface NativePresetRoster {
  readonly presets: readonly {
    readonly id: string
    readonly isDefault?: boolean
    readonly name?: string
    readonly description?: string
    readonly broken?: string
  }[]
}

export interface NativePermissionCatalog {
  readonly options: readonly { readonly value: string; readonly name: string; readonly description?: string }[]
  readonly defaultOptions: readonly { readonly value: string; readonly name: string; readonly description?: string }[]
  readonly defaultPreset: string
}

export interface NativePermissionSelection {
  readonly currentValue: string
}

export type NativePolicySide<T extends string> =
  | { readonly state: 'ready'; readonly effective: T; readonly override?: T }
  | { readonly state: 'unavailable'; readonly reason: 'service-not-installed' }

export type NativeSessionPolicyRead = {
  readonly kind: 'ready'
  readonly sessionId: string
  readonly approval: NativePolicySide<'ask' | 'never'>
  readonly sandbox: NativePolicySide<'read-only' | 'workspace-write' | 'danger-full-access'>
}

export interface NativeSessionConfiguration {
  readonly modelSelection?: NativeModelSelectionProjection
  readonly currentModel?: NativeModelSelection
  readonly agentPreset?: string | null
  readonly title?: string | null
  readonly permissions?: NativePermissionSelection
  readonly plan?: NativePlanProjection
}

export interface NativeCommandDescriptor {
  readonly definitionId?: string
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string; readonly attachments?: boolean }
}

/** One official human-invocable skill in the current owned Session. */
export interface NativeSkillDescriptor {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly modelInvocable: boolean
}

export type NativeCommandResult =
  | { readonly kind: 'success'; readonly text?: string; readonly sourceEventSeq?: number }
  | { readonly kind: 'error'; readonly text: string }

export interface NativeCommandExecution {
  readonly commandId: string
  readonly result: NativeCommandResult
}

export interface NativeWorkspace {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
}

export interface NativeWorkspaceSummary extends NativeWorkspace {
  readonly sessionIds: readonly string[]
}

export interface NativeWorkspaceCreateResult {
  readonly workspace: NativeWorkspace
  readonly created: boolean
}

export interface NativeFileReadInput {
  readonly path: string
  readonly baseFile?: string
  readonly range?: { readonly offset?: number; readonly length?: number }
}

export interface NativeFileBytes {
  readonly absolutePath: string
  readonly version: string
  readonly bytes?: number
  readonly offset: number
  readonly data: Uint8Array
  readonly eof: boolean
}

export interface NativeStoredImage {
  readonly attachment: NativeImageAttachmentRef
  readonly data: Uint8Array
}

export interface NativeJob {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly progress?: string
  readonly detail?: string
  readonly startedAt: number
  readonly finishedAt?: number
}

export type NativeSubagentEntry =
  | {
    readonly kind: 'child'
    readonly id: string
    readonly label?: string
    readonly mode: 'one-shot' | 'continuable' | 'external'
    readonly activity: 'running' | 'inactive'
    readonly hasChildren: boolean
    readonly parentId: string
    readonly depth: number
    readonly path?: string
  }
  | {
    readonly kind: 'diagnostic'
    readonly id: string
    readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    readonly parentId: string
    readonly depth: number
  }

export interface NativeSubagentSnapshot {
  readonly parentSessionId: string
  readonly parentAvailable: boolean
  readonly descendants: readonly NativeSubagentEntry[]
}

export interface NativeSession {
  snapshot(): NativeReadResult<NativeSessionSnapshot>
  history(options?: NativeHistoryOptions): Promise<NativeReadResult<NativeHistoryPage>>
  subscribe(listener: (result: NativeReadResult<NativeSessionView>) => void): () => void
  prompt(input: NativePromptInput): Promise<NativePromptResult>
  cancel(): Promise<NativeAdmissionResult<undefined>>
  updateQueue(itemId: string, action: NativeQueueAction): Promise<NativeAdmissionResult<undefined>>
  rename(title: string): Promise<NativeMutationResult<{ readonly title: string; readonly seq: number }>>
  selectModel(input: Omit<NativeModelSelection, 'reasoningEffort'> & { readonly reasoningEffort?: string }): Promise<NativeMutationResult<NativeModelSelection>>
  selectPreset(presetId: string): Promise<NativeMutationResult<string>>
  selectPermissionPreset(presetId: string): Promise<NativeConfigurationMutationResult<NativePermissionSelection>>
  selectPlanMode(active: boolean): Promise<NativeConfigurationMutationResult<NativePlanProjection>>
  commands(): Promise<NativeReadResult<readonly NativeCommandDescriptor[]>>
  skills(): Promise<NativeReadResult<readonly NativeSkillDescriptor[]>>
  command(line: string): Promise<NativeMutationResult<NativeCommandExecution | { readonly matched: false }>>
  readFile(input: NativeFileReadInput): Promise<NativeReadResult<NativeFileBytes>>
  readAttachment(attachment: NativeImageAttachmentRef): Promise<NativeReadResult<NativeStoredImage>>
  observeJobs(listener: (result: NativeReadResult<readonly NativeJob[]>) => void): () => void
  observeSubagents(listener: (result: NativeReadResult<NativeSubagentSnapshot>) => void): () => void
  close(): Promise<void>
}

export interface NativeClient {
  status(): NativeReadResult<NativeClientStatus>
  subscribeStatus(listener: (result: NativeReadResult<NativeClientStatus>) => void): () => void
  listSessions(options?: NativeReadOptions): Promise<NativeCancellableReadResult<readonly NativeSessionSummary[]>>
  searchSessions(query: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionSearchResult>>
  readSessionInfo(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionInfo>>
  readSessionState(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionState>>
  waitSession(sessionId: string, options?: NativeWaitOptions): Promise<NativeCancellableReadResult<NativeSessionWaitResult>>
  listWorkspaces(): Promise<NativeReadResult<readonly NativeWorkspaceSummary[]>>
  readSession(sessionId: string, options?: NativeRootHistoryOptions): Promise<NativeCancellableReadResult<NativeHistoryPage>>
  resolvePrompt(
    sessionId: string,
    requestId: string,
    options?: NativePromptResolutionOptions,
  ): Promise<NativePromptResolutionResult>
  createWorkspace(path: string): Promise<NativeMutationResult<NativeWorkspaceCreateResult>>
  createSession(input?: {
    readonly workspaceId?: string
    readonly sessionId?: string
    readonly agentPreset?: string
  }): Promise<NativeCreateResult>
  openSession(sessionId: string): Promise<NativeOpenResult>
  readConfiguration(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionConfiguration>>
  readSessionPolicy(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionPolicyRead>>
  modelCatalog(): Promise<NativeReadResult<NativeModelCatalog>>
  listPresets(): Promise<NativeReadResult<NativePresetRoster>>
  permissionCatalog(): Promise<NativeReadResult<NativePermissionCatalog>>
  close(): Promise<void>
}

type NativeRemote = MountedRemoteClientDomains['remote']
type Generation = object | undefined

interface OfficialLoader {
  readonly builtins: Record<string, () => Promise<void>>
  create(options: { readonly name: string }): Promise<unknown>
}

interface OfficialClientHostModules {
  readonly Context: typeof Context
  readonly PluginPackages: abstract new (...args: never[]) => unknown
  readonly Loader: new (ctx: Context) => OfficialLoader
  readonly loadProfileDirectory: (binName: string, profileDir: string, installAnchor: string) => unknown
  readonly readProfileManifest: (binName: string, profileDir: string) => unknown
  readonly createRuntimeResolution: (options: { readonly installAnchor: string; readonly profile: unknown }) => Promise<unknown>
  readonly resolveDshHome: () => string
  readonly resolveProfileDir: (name: string, home?: string) => string
}

interface StartupGate {
  readonly plugin: () => Promise<void>
  readonly pending: boolean
  release(): void
  cancel(reason: unknown): void
}

interface NativeInteractionReceivers {
  readonly pendingCount: number
  readonly identityGaps: number
  dispose(): void
}

interface NativeClientState {
  readonly sessions: ISessions
  readonly remote: NativeRemote
  jobs: IJobs | undefined
  readonly transport: LocalClientTransport
  readonly uploader: RemoteFileReceiptUploader
  readonly generation: RemoteConnectionGenerationSource
  initialGeneration: Generation
  carrierError?: new (message: string, options?: ErrorOptions) => Error
  readonly identity: NativeHostIdentity
  readonly diag: Diag
  readonly handles: Set<OwnedNativeSession>
  readonly handlesBySession: Map<string, Set<OwnedNativeSession>>
  readonly handleListeners: Set<() => void>
  readonly statusListeners: Set<(result: NativeReadResult<NativeClientStatus>) => void>
  readonly statusSubscriptions: Array<() => void>
  readonly lifetime: AbortController
  readonly operations: Set<Promise<unknown>>
  closed: boolean
  closePromise?: Promise<void>
  closeFailed: boolean
  terminalStatus?: LocalTransportStatus
  fatalError: unknown
  notifyStatus(): void
  notifyHandles(): void
}

function nativeError(code: string, message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code })
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw nativeError('NATIVE_CLIENT_INVALID_INPUT', `${label} is required`)
  return value
}

function validateProfileName(profile: string): void {
  if (profile === '' || profile.includes('/') || profile.includes('\\') || profile === '.'
    || profile === '..' || profile === 'node_modules') {
    throw nativeError('NATIVE_CLIENT_INVALID_PROFILE', 'profile is not a valid official profile name')
  }
}

function validateNodeAndPlatform(): void {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw nativeError('NATIVE_CLIENT_UNSUPPORTED_PLATFORM', 'Native Client supports Linux and macOS only')
  }
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(process.versions.node)
  if (match === null || Number(match[1]) !== 24 || Number(match[2]) < 9) {
    throw nativeError('NATIVE_CLIENT_UNSUPPORTED_NODE', 'Native Client requires Node 24.9 or later within Node 24')
  }
}

function validateDshAnchor(value: string): string {
  requireNonEmpty(value, 'dshAnchor')
  if (!isAbsolute(value)) throw nativeError('NATIVE_CLIENT_INVALID_DSH_ANCHOR', 'dshAnchor must be an absolute package.json path')
  const anchor = realpathSync(value)
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(anchor, 'utf8'))
  } catch (error) {
    throw nativeError('NATIVE_CLIENT_INVALID_DSH_ANCHOR', 'dshAnchor is not a readable DSH package manifest')
  }
  const record = recordOf(manifest, 'dshAnchor manifest')
  if (record.name !== '@deepseek-ai/dsh' || record.version !== NATIVE_DSH_VERSION) {
    throw nativeError('NATIVE_CLIENT_UNSUPPORTED_DSH', `Native Client requires @deepseek-ai/dsh ${NATIVE_DSH_VERSION}`)
  }
  return anchor
}

async function loadOfficialClientHost(anchor: string): Promise<OfficialClientHostModules> {
  const requireFromDsh = createRequire(anchor)
  const importResolved = async (specifier: string): Promise<Record<string, unknown>> =>
    import(pathToFileURL(requireFromDsh.resolve(specifier)).href)
  const appBoot = await importResolved('@deepseek-ai/dsh-app-boot')
  const cordis = await importResolved('@deepseek-ai/cordis')
  const loaderModule = await importResolved('@deepseek-ai/cordis-plugin-loader')
  const homePaths = await importResolved('@deepseek-ai/dsh-home-paths')
  return {
    Context: cordis.Context as OfficialClientHostModules['Context'],
    PluginPackages: appBoot.PluginPackages as OfficialClientHostModules['PluginPackages'],
    Loader: loaderModule.default as OfficialClientHostModules['Loader'],
    loadProfileDirectory: appBoot.loadProfileDirectory as OfficialClientHostModules['loadProfileDirectory'],
    readProfileManifest: appBoot.readProfileManifest as OfficialClientHostModules['readProfileManifest'],
    createRuntimeResolution: appBoot.createRuntimeResolution as OfficialClientHostModules['createRuntimeResolution'],
    resolveDshHome: homePaths.resolveDshHome as OfficialClientHostModules['resolveDshHome'],
    resolveProfileDir: appBoot.resolveProfileDir as OfficialClientHostModules['resolveProfileDir'],
  }
}

function createStartupGate(): StartupGate {
  let resolveBarrier: (() => void) | undefined
  let rejectBarrier: ((reason: unknown) => void) | undefined
  let state: 'pending' | 'released' | 'cancelled' = 'pending'
  const barrier = new Promise<void>((resolve, reject) => {
    resolveBarrier = resolve
    rejectBarrier = reject
  })
  barrier.catch(() => {})
  return {
    plugin: async () => { await barrier },
    get pending(): boolean { return state === 'pending' },
    release(): void {
      if (state !== 'pending') return
      state = 'released'
      resolveBarrier?.()
    },
    cancel(reason: unknown): void {
      if (state !== 'pending') return
      state = 'cancelled'
      rejectBarrier?.(reason)
    },
  }
}

function projectIdentity(identity: LocalInstanceRecord): NativeHostIdentity {
  const shared = {
    scopeId: identity.scopeId,
    instanceId: identity.instanceId,
    hostPid: identity.hostPid,
    protocol: identity.protocol,
    dshVersion: identity.dshVersion,
    bundleVersion: identity.bundleVersion,
    buildId: identity.buildId,
  }
  if (identity.schema === 1) {
    return Object.freeze({ ...shared, kernel: Object.freeze({ platform: 'linux' as const, hostStarttime: identity.hostStarttime }) })
  }
  if (identity.schema === 2) {
    return Object.freeze({ ...shared, kernel: Object.freeze({ ...identity.hostKernelIdentity, platform: 'darwin' as const }) })
  }
  throw nativeError('NATIVE_CLIENT_UNSUPPORTED_PLATFORM', 'the authenticated Host uses an unsupported kernel identity schema')
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label}: expected an object`)
  }
  return value as Record<string, unknown>
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function failureOf(error: unknown, fallbackCode: string, fallbackMessage: string, officialMessage: boolean): NativeFailure {
  const code = remoteFailureCode(error)
  return {
    code: code !== undefined && (isRemoteBusinessRefusalCode(code) || code.startsWith('gateway/')) ? code : fallbackCode,
    message: officialMessage ? remoteFailureMessage(error) : fallbackMessage,
  }
}

/**
 * The official `SessionCreateError` wraps the real Host/transport failure as
 * `rpcError`; only that wrapped fact is a trustworthy create classification,
 * never a code attached by an arbitrary local throw.
 */
function sessionCreateRpcErrorOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined
  const rpcError = (error as { readonly rpcError?: unknown }).rpcError
  return typeof rpcError === 'object' && rpcError !== null ? rpcError : undefined
}

function closedResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
}

function closedSessionResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_SESSION_CLOSED', message: 'The Native Session handle is closed.' }
}

function staleResult(): NativeStaleFailure {
  return { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'The result belongs to a replaced Connection generation.' }
}

function unavailableResult(code: string, message: string): NativeUnavailableFailure {
  return { kind: 'unavailable', code, message }
}

function notDispatchedResult(code = 'NATIVE_OPERATION_NOT_DISPATCHED', message = 'The operation was not dispatched.'): NativeNotDispatchedFailure {
  return { kind: 'not-dispatched', code, message }
}

function unsupportedResult(code: string, message: string): NativeUnsupportedFailure {
  return { kind: 'unsupported', code, message }
}

function rejectedResult(failure: NativeFailure): NativeRejectedFailure {
  return { kind: 'rejected', ...failure }
}

function unknownResult(failure: NativeFailure): NativeUnknownFailure
function unknownResult(
  failure: NativeFailure,
  extra: { readonly requestedSessionId: string },
): NativeUnknownRequestedFailure
function unknownResult(
  failure: NativeFailure,
  extra: { readonly commandId: string },
): NativeConfigurationUnknownFailure
function unknownResult(
  failure: NativeFailure,
  extra?: { readonly requestedSessionId?: string; readonly commandId?: string },
): NativeUnknownFailure {
  return { kind: 'unknown', ...failure, ...extra }
}

function asPromptFailure(result: NativePromptFailure): NativePromptResult {
  return result
}

function asPromptResolutionFailure(
  result: NativePromptFailure | NativeUnknownFailure,
  requestId: string,
): NativePromptResolutionResult {
  return result.kind === 'unknown' ? { ...result, requestId } : result
}

function readFailure(error: unknown, officialMessage: boolean): NativeReadFailure {
  const failure = failureOf(error, 'NATIVE_READ_UNAVAILABLE', 'The authoritative read is unavailable.', officialMessage)
  return isRemoteBusinessRefusalCode(remoteFailureCode(error))
    ? rejectedResult(failure)
    : unavailableResult(failure.code, failure.message)
}

function currentGeneration(state: NativeClientState): Generation {
  return state.transport.connection.generation.getSnapshot()
}

function isInitialGenerationCurrent(state: NativeClientState): boolean {
  return state.initialGeneration !== undefined && Object.is(currentGeneration(state), state.initialGeneration)
}

function trackClientOperation<T>(state: NativeClientState, operation: Promise<T>): Promise<T> {
  state.operations.add(operation)
  observeSettled(operation, () => { state.operations.delete(operation) })
  return operation
}

async function settleRead<T, U>(
  call: () => Promise<RemoteResult<T>>,
  captured: Generation,
  generation: RemoteConnectionGenerationSource,
  map: (value: T) => U,
): Promise<NativeReadResult<U>> {
  let result: RemoteResult<T>
  try {
    result = await call()
  } catch (error) {
    if (!Object.is(captured, generation.getSnapshot())) return staleResult()
    return readFailure(error, false)
  }
  if (!Object.is(captured, generation.getSnapshot())) return staleResult()
  if (!result.ok) return readFailure(result.error, true)
  try {
    return { kind: 'ok', value: map(result.value) }
  } catch {
    return unavailableResult('NATIVE_INVALID_RESPONSE', 'The official service returned an unusable response.')
  }
}

/** One root passive read admitted against this Client root's actual currentness. */
interface RootReadAdmission {
  /** The current generation captured in the same synchronous admission. */
  readonly generation: Generation
  /** Root lifetime + caller signal + this observation's generation invalidation. */
  readonly signal: AbortSignal
  /** Whether the caller (never the Client root) aborted this read. */
  readonly callerAborted: () => boolean
  /** Release the generation subscription once the read and its teardown settle. */
  release(): void
}

type RootReadValue<T> = { readonly kind: 'ok'; readonly value: T } | NativeReadFailure

/**
 * Admit one passive root read. A pre-aborted caller never dispatches, while a
 * closed root and a replaced/absent generation keep their existing outcome.
 */
function admitRootRead(
  state: NativeClientState,
  signal?: AbortSignal,
): RootReadAdmission | NativeReadFailure | NativeNotDispatchedFailure {
  if (state.closed) return closedResult()
  if (signal?.aborted === true) {
    return notDispatchedResult('NATIVE_READ_NOT_DISPATCHED', 'The read was cancelled before dispatch.')
  }
  const generation = currentGeneration(state)
  if (generation === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
  const invalidation = new AbortController()
  const unsubscribe = state.generation.subscribe(() => {
    if (Object.is(generation, state.generation.getSnapshot())) return
    invalidation.abort(new Error('native-client: read generation changed'))
  })
  const lifetime = state.lifetime.signal
  const combined = signal === undefined
    ? AbortSignal.any([lifetime, invalidation.signal])
    : AbortSignal.any([lifetime, signal, invalidation.signal])
  return { generation, signal: combined, callerAborted: () => signal?.aborted === true, release: unsubscribe }
}

/**
 * Closed > replaced generation > caller cancellation > the actual read result.
 * The caller cancellation is only ever published after the read stops, never
 * as a fabricated wait timeout or a not-dispatched claim.
 */
function rootReadInterruption(state: NativeClientState, admission: RootReadAdmission): NativeReadFailure | undefined {
  if (state.closed) return closedResult()
  if (!Object.is(admission.generation, currentGeneration(state))) return staleResult()
  if (admission.callerAborted()) {
    return unavailableResult('NATIVE_READ_CANCELLED', 'The read was cancelled by the caller.')
  }
  return undefined
}

/** One official unary result, or the transport failure that replaced it. */
type RootRemoteOutcome<T> = RemoteResult<T> | NativeReadFailure

/** Await one official unary read without publishing it. */
async function awaitRootRead<T>(
  admission: RootReadAdmission,
  call: () => Promise<RemoteResult<T>>,
): Promise<RootRemoteOutcome<T>> {
  try {
    return await call()
  } catch (error) {
    return readFailure(error, false)
  }
}

function mapRootValue<T, U>(result: RootReadValue<T>, map: (value: T) => U): RootReadValue<U> {
  if (result.kind !== 'ok') return result
  try {
    return { kind: 'ok', value: map(result.value) }
  } catch {
    return unavailableResult('NATIVE_INVALID_RESPONSE', 'The official service returned an unusable response.')
  }
}

/** Convert one already-awaited official unary result, including its mapping. */
function rootReadCandidate<T, U>(outcome: RootRemoteOutcome<T>, map: (value: T) => U): RootReadValue<U> {
  if (!('ok' in outcome)) return outcome
  if (!outcome.ok) return readFailure(outcome.error, true)
  return mapRootValue({ kind: 'ok', value: outcome.value }, map)
}

/**
 * The owning read's final publication boundary. This MUST stay the last
 * synchronous step before the owning read returns: conversion happened first,
 * and no await may follow the check.
 */
function finalizeRootRead<T>(state: NativeClientState, admission: RootReadAdmission, candidate: RootReadValue<T>): RootReadValue<T> {
  return rootReadInterruption(state, admission) ?? candidate
}

async function settleWrite<T, U>(
  call: () => Promise<RemoteResult<T>>,
  success: 'accepted',
  map: (value: T) => U,
  classify?: (error: unknown) => RemoteWriteFailure,
): Promise<NativeAdmissionResult<U>>
async function settleWrite<T, U>(
  call: () => Promise<RemoteResult<T>>,
  success: 'committed',
  map: (value: T) => U,
  classify?: (error: unknown) => RemoteWriteFailure,
): Promise<NativeMutationResult<U>>
async function settleWrite<T, U>(
  call: () => Promise<RemoteResult<T>>,
  success: 'accepted' | 'committed',
  map: (value: T) => U,
  classify: (error: unknown) => RemoteWriteFailure = classifyRemoteWriteFailure,
): Promise<NativeAdmissionResult<U> | NativeMutationResult<U>> {
  let result: RemoteResult<T>
  try {
    result = await call()
  } catch (error) {
    return unknownResult(failureOf(error, 'NATIVE_OPERATION_OUTCOME_UNKNOWN', 'The operation outcome could not be determined.', false))
  }
  if (!result.ok) return nativeWriteFailure(classify(result.error))
  try {
    const value = map(result.value)
    return success === 'accepted'
      ? { kind: 'accepted', value }
      : { kind: 'committed', value }
  } catch {
    return unknownResult({ code: 'NATIVE_INVALID_RESPONSE', message: 'The official service returned an unusable response.' })
  }
}

/**
 * A create's success proves the official receipt. Only the pinned Gateway
 * pre-invocation refusal set proves that the addressed create never ran; every
 * business/domain code stays unknown because a create can publish before a
 * later step fails.
 */
function classifyCreateWriteFailure(error: unknown): RemoteWriteFailure {
  const failure = classifyRemoteWriteFailure(error)
  if (failure.kind !== 'rejected') return failure
  return GATEWAY_PRE_INVOCATION_CODES.has(failure.error.code)
    ? failure
    : { kind: 'indeterminate', error: failure.error }
}

function classifyConfigurationCommandFailure(error: unknown): RemoteWriteFailure {
  const failure = classifyRemoteWriteFailure(error)
  if (failure.kind !== 'rejected') return failure
  return failure.error.code === 'gateway/bad-request' || GATEWAY_PRE_INVOCATION_CODES.has(failure.error.code)
    ? failure
    : { kind: 'indeterminate', error: failure.error }
}

function modelSelectionOf(value: unknown): NativeModelSelection {
  const record = recordOf(value, 'model selection')
  const provider = optionalString(record, 'provider')
  const model = optionalString(record, 'model')
  if (provider === undefined || provider === '' || model === undefined || model === '') {
    throw new TypeError('model selection: provider and model are required')
  }
  const reasoningEffort = optionalString(record, 'reasoningEffort')
  if (record.reasoningEffort !== undefined && (reasoningEffort === undefined || reasoningEffort === '')) {
    throw new TypeError('model selection: invalid reasoning effort')
  }
  return { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } }
}

function nullableModelSelectionOf(value: unknown): NativeModelSelection | null {
  return value === null ? null : modelSelectionOf(value)
}

function nullableStringOf(value: unknown, label: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value === '') throw new TypeError(`${label}: invalid value`)
  return value
}

function localizedTextOf(value: unknown): NativeLocalizedText {
  if (typeof value === 'string') return value
  const record = recordOf(value, 'localized text')
  if (typeof record.en !== 'string') throw new TypeError('localized text: English entry is required')
  const output: { en: string; [locale: string]: string } = { en: record.en }
  for (const [locale, text] of Object.entries(record)) {
    if (typeof text !== 'string') throw new TypeError('localized text: every entry must be a string')
    if (locale !== 'en') output[locale] = text
  }
  return output
}

function modelCatalogOf(value: unknown): NativeModelCatalog {
  const record = recordOf(value, 'model catalog')
  if (!Array.isArray(record.routableProviders) || !Array.isArray(record.groups) || !Array.isArray(record.failures)) {
    throw new TypeError('model catalog: invalid arrays')
  }
  return {
    default: modelSelectionOf(record.default),
    routableProviders: record.routableProviders.map(provider => {
      if (typeof provider !== 'string') throw new TypeError('model catalog: invalid provider')
      return provider
    }),
    groups: record.groups.map(groupValue => {
      const group = recordOf(groupValue, 'model group')
      if (typeof group.id !== 'string' || typeof group.name !== 'string' || !Array.isArray(group.models)) {
        throw new TypeError('model group: invalid fields')
      }
      return {
        id: group.id,
        name: group.name,
        models: group.models.map(modelValue => {
          const model = recordOf(modelValue, 'catalog model')
          if (typeof model.id !== 'string' || typeof model.name !== 'string') throw new TypeError('catalog model: invalid identity')
          const description = optionalString(model, 'description')
          const reasoning = model.reasoning === undefined ? undefined : (() => {
            const value = recordOf(model.reasoning, 'model reasoning')
            if (!Array.isArray(value.efforts)) throw new TypeError('model reasoning: invalid efforts')
            const defaultEffort = optionalString(value, 'defaultEffort')
            return {
              efforts: value.efforts.map(effortValue => {
                const effort = recordOf(effortValue, 'reasoning effort')
                if (typeof effort.id !== 'string' || typeof effort.name !== 'string') throw new TypeError('reasoning effort: invalid identity')
                const effortDescription = optionalString(effort, 'description')
                return { id: effort.id, name: effort.name, ...effortDescription === undefined ? {} : { description: effortDescription } }
              }),
              ...defaultEffort === undefined ? {} : { defaultEffort },
            }
          })()
          const badge: { readonly text: NativeLocalizedText; readonly tone: 'neutral' | 'info' | 'success' | 'warning' } | undefined = model.badge === undefined ? undefined : (() => {
            const value = recordOf(model.badge, 'model badge')
            const tone = value.tone
            if (tone !== 'neutral' && tone !== 'info' && tone !== 'success' && tone !== 'warning') {
              throw new TypeError('model badge: invalid tone')
            }
            return { text: localizedTextOf(value.text), tone }
          })()
          return {
            id: model.id,
            name: model.name,
            ...description === undefined ? {} : { description },
            ...reasoning === undefined ? {} : { reasoning },
            ...badge === undefined ? {} : { badge },
          }
        }),
      }
    }),
    failures: record.failures.map(failureValue => {
      const failure = recordOf(failureValue, 'model catalog failure')
      if (typeof failure.id !== 'string' || typeof failure.name !== 'string' || typeof failure.message !== 'string') {
        throw new TypeError('model catalog failure: invalid fields')
      }
      return { id: failure.id, name: failure.name, message: failure.message }
    }),
  }
}

function presetRosterOf(value: unknown): NativePresetRoster {
  const record = recordOf(value, 'preset roster')
  if (!Array.isArray(record.presets)) throw new TypeError('preset roster: invalid presets')
  return {
    presets: record.presets.map(value => {
      const preset = recordOf(value, 'preset row')
      if (typeof preset.id !== 'string') throw new TypeError('preset row: invalid id')
      const name = optionalString(preset, 'name')
      const description = optionalString(preset, 'description')
      const broken = optionalString(preset, 'broken')
      return {
        id: preset.id,
        ...typeof preset.isDefault === 'boolean' ? { isDefault: preset.isDefault } : {},
        ...name === undefined ? {} : { name },
        ...description === undefined ? {} : { description },
        ...broken === undefined ? {} : { broken },
      }
    }),
  }
}

function permissionOptionOf(value: unknown): { readonly value: string; readonly name: string; readonly description?: string } {
  const option = recordOf(value, 'permission option')
  if (typeof option.value !== 'string' || typeof option.name !== 'string') throw new TypeError('permission option: invalid identity')
  const description = optionalString(option, 'description')
  return { value: option.value, name: option.name, ...description === undefined ? {} : { description } }
}

function permissionCatalogOf(value: unknown): NativePermissionCatalog {
  const record = recordOf(value, 'permission catalog')
  if (!Array.isArray(record.options) || !Array.isArray(record.defaultOptions) || typeof record.defaultPreset !== 'string') {
    throw new TypeError('permission catalog: invalid fields')
  }
  return {
    options: record.options.map(permissionOptionOf),
    defaultOptions: record.defaultOptions.map(permissionOptionOf),
    defaultPreset: record.defaultPreset,
  }
}

function questionIntentOf(value: unknown): NativeQuestionIntent {
  const intent = recordOf(value, 'question intent')
  if (intent.kind === 'plan-review') {
    if (typeof intent.approve !== 'string') throw new TypeError('plan-review intent: approve is required')
    const callId = optionalString(intent, 'callId')
    return { kind: 'plan-review', approve: intent.approve, ...callId === undefined ? {} : { callId } }
  }
  if (intent.kind === 'approval') {
    if (typeof intent.approve !== 'string' || typeof intent.reject !== 'string') {
      throw new TypeError('approval intent: approve and reject are required')
    }
    const always = optionalString(intent, 'always')
    const subject = intent.subject === undefined ? undefined : (() => {
      const value = recordOf(intent.subject, 'approval subject')
      if (typeof value.name !== 'string') throw new TypeError('approval subject: name is required')
      const icon = optionalString(value, 'icon')
      return { name: value.name, ...icon === undefined ? {} : { icon } }
    })()
    const display = intent.display === undefined ? undefined : (() => {
      const value = recordOf(intent.display, 'approval display')
      const question = localizedTextOf(value.question)
      if (typeof question === 'string') throw new TypeError('approval display: question must be localized')
      const detail = value.detail === undefined ? undefined : localizedTextOf(value.detail)
      const approve = value.approve === undefined ? undefined : localizedTextOf(value.approve)
      if ((detail !== undefined && typeof detail === 'string') || (approve !== undefined && typeof approve === 'string')) {
        throw new TypeError('approval display: detail and approve must be localized')
      }
      return {
        question,
        ...detail === undefined ? {} : { detail },
        ...approve === undefined ? {} : { approve },
      }
    })()
    return {
      kind: 'approval',
      approve: intent.approve,
      reject: intent.reject,
      ...always === undefined ? {} : { always },
      ...subject === undefined ? {} : { subject },
      ...display === undefined ? {} : { display },
    }
  }
  throw new TypeError('question intent: unknown kind')
}

function questionItemOf(value: unknown): NativeQuestionItem {
  const item = recordOf(value, 'question item')
  if (typeof item.id !== 'string' || typeof item.question !== 'string') throw new TypeError('question item: invalid identity')
  const detail = optionalString(item, 'detail')
  const header = optionalString(item, 'header')
  const options = item.options === undefined ? undefined : (() => {
    if (!Array.isArray(item.options)) throw new TypeError('question item: invalid options')
    return item.options.map(optionValue => {
      const option = recordOf(optionValue, 'question option')
      if (typeof option.label !== 'string') throw new TypeError('question option: label is required')
      const description = optionalString(option, 'description')
      return { label: option.label, ...description === undefined ? {} : { description } }
    })
  })()
  if (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') throw new TypeError('question item: invalid multiSelect')
  return {
    id: item.id,
    question: item.question,
    ...detail === undefined ? {} : { detail },
    ...header === undefined ? {} : { header },
    ...options === undefined ? {} : { options },
    ...item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect },
    ...item.intent === undefined ? {} : { intent: questionIntentOf(item.intent) },
  }
}

function questionItemsOf(value: readonly AskUserQuestionItem[]): readonly NativeQuestionItem[] {
  return value.map(questionItemOf)
}

function historyPageOf(page: SessionEventsPage): NativeHistoryPage {
  return {
    cursor: page.cursor,
    records: page.records.map(sessionEventOf),
    hasMore: page.hasMore,
  }
}

/** Resolve one root read's official address, preserving the exact-child contract. */
function rootSessionAddress(state: NativeClientState, sessionId: string): { readonly address: SessionAddress } | NativeReadFailure {
  const known = state.sessions.subagentAddress(sessionId as SessionId)
  const listedChild = state.sessions.list.getSnapshot().byId[sessionId as SessionId]?.origin === 'subagent'
  const knownChild = known !== undefined || listedChild
  if (knownChild && !isInitialGenerationCurrent(state)) return staleResult()
  if (knownChild && known === undefined) {
    return unavailableResult('NATIVE_SUBAGENT_ADDRESS_UNAVAILABLE', 'The native child has no current official direct-parent address.')
  }
  return { address: known === undefined ? ordinaryAddress(sessionId) : knownSubagentAddress(known) }
}

async function readRootHistory(
  state: NativeClientState,
  sessionId: string,
  options: NativeRootHistoryOptions | undefined,
): Promise<NativeCancellableReadResult<NativeHistoryPage>> {
  requireNonEmpty(sessionId, 'sessionId')
  validateHistoryOptions(options)
  const admission = admitRootRead(state, options?.signal)
  if ('kind' in admission) return admission
  const target = rootSessionAddress(state, sessionId)
  if ('kind' in target) {
    admission.release()
    return target
  }
  try {
    const outcome = await awaitRootRead(
      admission,
      () => state.remote.session.page(historyRequest(target.address, options), admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, historyPageOf))
  } finally {
    admission.release()
  }
}

/**
 * One synchronous fast path before the durable scan: borrow the already
 * retained first-generation binding's accepted echo, or recognize a known
 * native child that this read does not support. A missing/retired binding is
 * not an error; it simply has no echo authority and falls through to history.
 */
function initialPromptResolution(
  state: NativeClientState,
  sessionId: string,
  requestId: string,
): NativePromptResolutionResult | undefined {
  if (isInitialGenerationCurrent(state)) {
    const binding = state.sessions.binding(sessionId as SessionId)
    if (binding !== undefined) {
      let snapshot: SessionSnapshot
      try {
        snapshot = binding.session.getSnapshot()
      } catch {
        return unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Session snapshot is unusable.')
      }
      if (snapshot.subagent !== null) {
        return unsupportedResult('NATIVE_PROMPT_RESOLUTION_SUBAGENT_UNSUPPORTED', 'Prompt resolution is supported only for an ordinary root Session.')
      }
      if (snapshot.pendingSubmissions.some(submission => submission.requestId === requestId)) {
        return { kind: 'accepted', requestId, value: { source: 'accepted-echo', requestId } }
      }
      return undefined
    }
  }
  const knownChild = state.sessions.subagentAddress(sessionId as SessionId) !== undefined
    || state.sessions.list.getSnapshot().byId[sessionId as SessionId]?.origin === 'subagent'
  if (!knownChild) return undefined
  if (!isInitialGenerationCurrent(state)) return staleResult()
  return unsupportedResult('NATIVE_PROMPT_RESOLUTION_SUBAGENT_UNSUPPORTED', 'Prompt resolution is supported only for an ordinary root Session.')
}

/**
 * One passive prompt reconciliation. It never opens, retains or activates the
 * Session: the accepted echo is borrowed from the exact live binding, and the
 * durable scan is one fixed official history cut bounded by the caller budget.
 */
async function resolveRootPrompt(
  state: NativeClientState,
  sessionId: string,
  requestId: string,
  options: NativePromptResolutionOptions | undefined,
): Promise<NativePromptResolutionResult> {
  requireNonEmpty(sessionId, 'sessionId')
  requireNonEmpty(requestId, 'requestId')
  const maxMessages = options?.maxMessages ?? 200
  const pageLimit = options?.pageLimit ?? 20
  validateHistoryOptions({ maxMessages })
  if (!Number.isSafeInteger(pageLimit) || pageLimit <= 0) {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'pageLimit is invalid')
  }
  const admission = admitRootRead(state, options?.signal)
  if ('kind' in admission) return asPromptResolutionFailure(admission, requestId)
  try {
    const immediate = initialPromptResolution(state, sessionId, requestId)
    if (immediate !== undefined) return rootReadInterruption(state, admission) ?? immediate
    const pages: NativeSessionEvent[][] = []
    let throughSeq: number | undefined
    let beforeSeq: number | undefined
    for (let pageNumber = 0; pageNumber < pageLimit; pageNumber += 1) {
      const interrupted = rootReadInterruption(state, admission)
      if (interrupted !== undefined) return interrupted
      const page = rootReadCandidate(
        await awaitRootRead(
          admission,
          () => state.remote.session.page(historyRequest(ordinaryAddress(sessionId), {
            maxMessages,
            ...throughSeq === undefined ? {} : { throughSeq },
            ...beforeSeq === undefined ? {} : { beforeSeq },
          }), admission.signal),
        ),
        historyPageOf,
      )
      if (page.kind !== 'ok') {
        const failure = rootReadInterruption(state, admission) ?? page
        return failure.kind === 'rejected'
          ? { kind: 'unknown', requestId, code: failure.code, message: failure.message }
          : failure
      }
      const interruptedAfterRead = rootReadInterruption(state, admission)
      if (interruptedAfterRead !== undefined) return interruptedAfterRead
      const history = page.value
      pages.push(history.records.filter(entry => entry.type === 'event').map(entry => entry.event))
      throughSeq ??= history.cursor
      if (!history.hasMore) {
        const events = pages.slice().reverse().flat()
        let resolution: NativePromptResolution | undefined
        try {
          resolution = promptResolutionOf(events, requestId)
        } catch {
          return asPromptResolutionFailure(unavailableResult('NATIVE_INVALID_RESPONSE', 'The official prompt evidence is unusable.'), requestId)
        }
        const candidate: NativePromptResolutionResult = resolution === undefined
          ? {
              kind: 'unknown',
              requestId,
              code: 'NATIVE_PROMPT_NOT_OBSERVED',
              message: 'The complete fixed Session cut contains no positive evidence for this request.',
            }
          : { kind: 'accepted', requestId, value: resolution }
        return rootReadInterruption(state, admission) ?? candidate
      }
      const first = history.records[0]
      if (first?.type !== 'event') {
        return rootReadInterruption(state, admission)
          ?? asPromptResolutionFailure(unavailableResult('NATIVE_PROMPT_HISTORY_STALLED', 'The official history did not advance while resolving the prompt.'), requestId)
      }
      const next = first.event.seq
      if (next <= 0 || (beforeSeq !== undefined && next >= beforeSeq)) {
        return rootReadInterruption(state, admission)
          ?? asPromptResolutionFailure(unavailableResult('NATIVE_PROMPT_HISTORY_STALLED', 'The official history did not advance while resolving the prompt.'), requestId)
      }
      beforeSeq = next
    }
    const incomplete: NativePromptResolutionResult = {
      kind: 'unknown',
      requestId,
      code: 'NATIVE_PROMPT_HISTORY_INCOMPLETE',
      message: 'The bounded history scan ended before the fixed Session cut was complete.',
    }
    return rootReadInterruption(state, admission) ?? incomplete
  } finally {
    admission.release()
  }
}

function sessionInfoOf(header: SessionWireHeader, expectedSessionId: string): NativeSessionInfo {
  if (header.id !== expectedSessionId) throw new TypeError('Session header: identity does not match the requested Session')
  return {
    sessionId: header.id,
    createdAt: header.createdAt,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    ...header.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
    isSeeded: header.isSeeded,
    ...header.origin === undefined ? {} : { origin: header.origin },
    ...header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth },
    ...header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset },
  }
}

/**
 * Read one real official follow opening as passive header metadata. The
 * observation is disposed after its first snapshot; it never activates,
 * retains or scans the Session.
 */
async function readRootSessionInfo(
  state: NativeClientState,
  sessionId: string,
  signal?: AbortSignal,
): Promise<NativeCancellableReadResult<NativeSessionInfo>> {
  requireNonEmpty(sessionId, 'sessionId')
  const admission = admitRootRead(state, signal)
  if ('kind' in admission) return admission
  const target = rootSessionAddress(state, sessionId)
  if ('kind' in target) {
    admission.release()
    return target
  }
  try {
    let stream: ReturnType<NativeRemote['session']['follow']>
    try {
      stream = state.remote.session.follow({ address: target.address, activate: false, maxMessages: 1 }, admission.signal)
    } catch (error) {
      return rootReadInterruption(state, admission) ?? readFailure(error, false)
    }
    let opening: RootReadValue<NativeSessionInfo> | undefined
    try {
      for await (const frame of stream) {
        opening = frame.type !== 'snapshot'
          ? unavailableResult('NATIVE_HEADER_UNAVAILABLE', 'The official Session follow did not open with a snapshot.')
          : mapRootValue({ kind: 'ok', value: frame.header }, header => sessionInfoOf(header, sessionId))
        break
      }
    } catch (error) {
      return rootReadInterruption(state, admission) ?? readFailure(error, true)
    } finally {
      stream.dispose()
    }
    return rootReadInterruption(state, admission)
      ?? opening
      ?? unavailableResult('NATIVE_HEADER_UNAVAILABLE', 'The official Session follow ended before its opening snapshot.')
  } finally {
    admission.release()
  }
}

function sessionStateOf(state: SessionState): NativeSessionState {
  return {
    cursor: state.cursor,
    active: state.active,
    running: state.running,
    queue: state.queue === null ? null : state.queue.map(item => ({
      id: item.id,
      placement: item.placement,
      ...item.rpcId === undefined ? {} : { rpcId: item.rpcId },
      content: item.content.map(entry => nativeJsonValueOf(entry, 'queue content')),
    })),
    pendingInput: [...state.pendingInput],
  }
}

function sessionWaitValueOf(value: SessionWaitValue): NativeSessionWaitResult {
  return {
    reason: value.reason,
    state: sessionStateOf(value.state),
    output: { records: value.output.records.map(sessionEventOf), truncated: value.output.truncated },
  }
}

function sessionSearchResultOf(value: SessionSearchValue): NativeSessionSearchResult {
  return {
    items: value.items.map(item => ({ sessionId: item.sessionId, snippet: item.snippet })),
    hasMore: value.hasMore,
  }
}

/** The exact projection values one configuration read may consume. */
function sequencedConfigurationValues(value: SessionProjectionsValue): Readonly<Record<string, unknown>> | undefined {
  return value !== null && value.kind === 'sequenced' ? value.values : undefined
}

async function readRootSessionState(
  state: NativeClientState,
  sessionId: string,
  signal?: AbortSignal,
): Promise<NativeCancellableReadResult<NativeSessionState>> {
  requireNonEmpty(sessionId, 'sessionId')
  const admission = admitRootRead(state, signal)
  if ('kind' in admission) return admission
  try {
    const outcome = await awaitRootRead(
      admission,
      () => state.remote.session.state({ sessionId: sessionId as SessionId }, admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, sessionStateOf))
  } finally {
    admission.release()
  }
}

async function readRootSessionWait(
  state: NativeClientState,
  sessionId: string,
  options: NativeWaitOptions | undefined,
): Promise<NativeCancellableReadResult<NativeSessionWaitResult>> {
  requireNonEmpty(sessionId, 'sessionId')
  const admission = admitRootRead(state, options?.signal)
  if ('kind' in admission) return admission
  try {
    const outcome = await awaitRootRead(
      admission,
      () => state.remote.session.wait({
        sessionId: sessionId as SessionId,
        ...options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
        ...options?.afterSeq === undefined ? {} : { afterSeq: options.afterSeq },
        ...options?.maxMessages === undefined ? {} : { maxMessages: options.maxMessages },
      }, admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, sessionWaitValueOf))
  } finally {
    admission.release()
  }
}

async function readRootSessionSearch(
  state: NativeClientState,
  query: string,
  signal?: AbortSignal,
): Promise<NativeCancellableReadResult<NativeSessionSearchResult>> {
  requireNonEmpty(query, 'query')
  const admission = admitRootRead(state, signal)
  if ('kind' in admission) return admission
  try {
    const outcome = await awaitRootRead(
      admission,
      () => state.remote.session.search({ query }, admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, sessionSearchResultOf))
  } finally {
    admission.release()
  }
}

async function readRootConfiguration(
  state: NativeClientState,
  sessionId: string,
  signal?: AbortSignal,
): Promise<NativeCancellableReadResult<NativeSessionConfiguration>> {
  requireNonEmpty(sessionId, 'sessionId')
  const admission = admitRootRead(state, signal)
  if ('kind' in admission) return admission
  try {
    const outcome = await awaitRootRead(
      admission,
      () => state.remote.session.projections({ sessionId: sessionId as SessionId }, admission.signal),
    )
    return finalizeRootRead(state, admission, configurationCandidate(outcome))
  } finally {
    admission.release()
  }
}

/** Convert the exact projection response without ever falling back to hints. */
function configurationCandidate(
  outcome: RootRemoteOutcome<SessionProjectionsValue>,
): RootReadValue<NativeSessionConfiguration> {
  if (!('ok' in outcome)) return outcome
  if (!outcome.ok) return readFailure(outcome.error, true)
  if (outcome.value === null) {
    return unavailableResult('NATIVE_PROJECTIONS_ABSENT', 'No exact Session projection baseline exists.')
  }
  const values = sequencedConfigurationValues(outcome.value)
  if (values === undefined) {
    return unavailableResult('NATIVE_PROJECTIONS_MIGRATION_REQUIRED', 'The Session projections require migration; cached hints are not current values.')
  }
  return mapRootValue({ kind: 'ok', value: values }, configurationOf)
}

async function readRootSessionPolicy(
  state: NativeClientState,
  sessionId: string,
  signal?: AbortSignal,
): Promise<NativeCancellableReadResult<NativeSessionPolicyRead>> {
  requireNonEmpty(sessionId, 'sessionId')
  const admission = admitRootRead(state, signal)
  if ('kind' in admission) return admission
  try {
    const namespace = (state.remote as unknown as { readonly piTuiSessionPolicy?: PiTuiSessionPolicyNamespace }).piTuiSessionPolicy
    if (namespace === undefined) {
      return unsupportedResult('NATIVE_SESSION_POLICY_UNAVAILABLE', 'The Host does not expose the optional Session policy read.')
    }
    const outcome = await awaitRootRead(admission, () => namespace.read(sessionId, admission.signal))
    return finalizeRootRead(state, admission, policyCandidate(outcome))
  } finally {
    admission.release()
  }
}

/** Convert the optional live policy response without inventing a default. */
function policyCandidate(
  outcome: RootRemoteOutcome<SessionPolicyRead>,
): RootReadValue<NativeSessionPolicyRead> {
  if (!('ok' in outcome)) return outcome
  if (!outcome.ok) {
    const failure = readFailure(outcome.error, true)
    return failure.kind === 'rejected' && failure.code === 'gateway/invocation-unavailable'
      ? unsupportedResult(failure.code, 'The Host does not expose the optional Session policy read.')
      : failure
  }
  if (outcome.value.kind === 'unavailable') {
    return unavailableResult('NATIVE_SESSION_NOT_LIVE', 'No live Agent exists for this Session.')
  }
  return { kind: 'ok', value: outcome.value }
}

function sessionSummaryOf(row: SessionListRow): NativeSessionSummary {
  const title = row.projections?.values.title
  return {
    sessionId: row.sessionId,
    ...typeof title === 'string' && title !== '' ? { title } : {},
    ...row.cwd === undefined ? {} : { cwd: row.cwd },
    agentAvailable: row.agentAvailable,
    running: row.running,
    blank: row.blank,
    updatedAt: row.updatedAt,
    ...row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId },
    ...row.origin === undefined ? {} : { origin: row.origin },
    ...row.formatStatus === undefined ? {} : { formatStatus: row.formatStatus },
  }
}

function sessionSnapshotFacts(snapshot: SessionSnapshot): readonly unknown[] {
  return [
    snapshot.pendingSubmissions,
    snapshot.running,
    snapshot.subagent?.address.parentSessionId,
    snapshot.subagent?.address.childSessionId,
    snapshot.subagent?.address.mode,
    snapshot.removed,
    snapshot.openState,
    snapshot.openError,
    snapshot.hasMore,
    snapshot.historyWasPartial,
    snapshot.loadingOlder,
    snapshot.historyLoadStatus,
    snapshot.promptError,
    snapshot.blank,
    snapshot.lastAgentError,
    snapshot.promptAttempted,
    snapshot.awaitingFirstTurn,
  ]
}

function failureDtoOf(value: unknown): NativeFailure {
  const failure = recordOf(value, 'remote failure')
  if (typeof failure.code !== 'string' || typeof failure.message !== 'string') throw new TypeError('remote failure: invalid fields')
  return { code: failure.code, message: failure.message }
}

function planOf(value: unknown): NativePlanProjection {
  const plan = recordOf(value, 'plan projection')
  if (typeof plan.active !== 'boolean' || typeof plan.pending !== 'boolean') throw new TypeError('plan projection: invalid fields')
  return { active: plan.active, pending: plan.pending }
}

function tokenUsageOf(value: unknown): NativeTokenUsage {
  const usage = recordOf(value, 'token usage')
  const keys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
  for (const key of keys) {
    if (typeof usage[key] !== 'number' || !Number.isSafeInteger(usage[key]) || (usage[key] as number) < 0) {
      throw new TypeError('token usage: invalid counters')
    }
  }
  return {
    uncachedInputTokens: usage.uncachedInputTokens as number,
    outputTokens: usage.outputTokens as number,
    cacheReadTokens: usage.cacheReadTokens as number,
    cacheWriteTokens: usage.cacheWriteTokens as number,
  }
}

function contextPressureOf(value: unknown): NativeContextPressure {
  const pressure = recordOf(value, 'context pressure')
  const output: { pressureTokens?: number; projectedTokens?: number; contextWindow?: number } = {}
  for (const key of ['pressureTokens', 'projectedTokens', 'contextWindow'] as const) {
    const value = pressure[key]
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('context pressure: invalid value')
      output[key] = value
    }
  }
  return output
}

function questionAnswerOf(value: unknown): NativeUserQuestionProjection['settled'][number]['answers'][number] {
  const answer = recordOf(value, 'question answer')
  if (typeof answer.id !== 'string' || !Array.isArray(answer.selected) || !answer.selected.every(item => typeof item === 'string')) {
    throw new TypeError('question answer: invalid fields')
  }
  const custom = optionalString(answer, 'custom')
  return { id: answer.id, selected: answer.selected as string[], ...custom === undefined ? {} : { custom } }
}

function officialQuestionAnswers(answer: NativeQuestionAnswer): { id: string; selected: string[]; custom?: string }[] {
  if (!Array.isArray(answer.answers)) throw new TypeError('question answer: answers must be an array')
  return answer.answers.map(item => {
    if (typeof item.id !== 'string' || !Array.isArray(item.selected)
      || !item.selected.every((selected: unknown) => typeof selected === 'string')
      || (item.custom !== undefined && typeof item.custom !== 'string')) {
      throw new TypeError('question answer: invalid answer item')
    }
    return { id: item.id, selected: [...item.selected], ...item.custom === undefined ? {} : { custom: item.custom } }
  })
}

function userQuestionsOf(value: unknown): NativeUserQuestionProjection {
  const projection = recordOf(value, 'user questions projection')
  if (!Array.isArray(projection.active) || !Array.isArray(projection.settled)) throw new TypeError('user questions projection: invalid arrays')
  return {
    active: projection.active.map(value => {
      const active = recordOf(value, 'pending question')
      if (typeof active.callId !== 'string' || !Array.isArray(active.questions)
        || (active.state !== 'open' && active.state !== 'continued')) {
        throw new TypeError('pending question: invalid fields')
      }
      return { callId: active.callId, questions: active.questions.map(questionItemOf), state: active.state }
    }),
    settled: projection.settled.map(value => {
      const settled = recordOf(value, 'settled question')
      if (typeof settled.callId !== 'string' || !Array.isArray(settled.answers)) throw new TypeError('settled question: invalid fields')
      return { callId: settled.callId, answers: settled.answers.map(questionAnswerOf) }
    }),
  }
}

function queuedQuestionReply(value: unknown, callId: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const source = (value as { readonly source?: unknown }).source
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return false
  const record = source as { readonly kind?: unknown; readonly callId?: unknown }
  return record.kind === 'user-question-reply' && record.callId === callId
}

function inboxOf(value: unknown): NativeSessionSnapshot['projections']['inbox'] {
  const inbox = recordOf(value, 'inbox projection')
  if (!Array.isArray(inbox['next-turn']) || !Array.isArray(inbox['next-step'])) throw new TypeError('inbox projection: invalid arrays')
  return {
    'next-turn': inbox['next-turn'].map(value => nativeJsonValueOf(value, 'inbox message')),
    'next-step': inbox['next-step'].map(value => nativeJsonValueOf(value, 'inbox message')),
  }
}

function permissionSelectionOf(value: unknown): NativePermissionSelection {
  const selection = recordOf(value, 'permission selection')
  if (typeof selection.currentValue !== 'string') throw new TypeError('permission selection: invalid value')
  return { currentValue: selection.currentValue }
}

function configurationOf(values: Readonly<Record<string, unknown>>): NativeSessionConfiguration {
  const modelSelection = values.modelSelection === undefined ? undefined : (() => {
    const value = recordOf(values.modelSelection, 'model selection projection')
    return { lastUsed: nullableModelSelectionOf(value.lastUsed), next: nullableModelSelectionOf(value.next) }
  })()
  const currentModel = modelSelection === undefined ? undefined : modelSelection.next ?? modelSelection.lastUsed
  return {
    ...modelSelection === undefined ? {} : { modelSelection },
    ...currentModel === undefined || currentModel === null ? {} : { currentModel },
    ...values.agentPreset === undefined ? {} : { agentPreset: nullableStringOf(values.agentPreset, 'agentPreset projection') },
    ...values.title === undefined ? {} : { title: nullableStringOf(values.title, 'title projection') },
    ...values.permissions === undefined ? {} : { permissions: permissionSelectionOf(values.permissions) },
    ...values.plan === undefined ? {} : { plan: planOf(values.plan) },
  }
}

function commandDescriptorOf(value: CommandDescriptor): NativeCommandDescriptor {
  return {
    ...value.definitionId === undefined ? {} : { definitionId: value.definitionId },
    name: value.name,
    description: value.description,
    ...value.input === undefined ? {} : { input: {
      hint: value.input.hint,
      ...value.input.attachments === undefined ? {} : { attachments: value.input.attachments },
    } },
  }
}

function skillDescriptorOf(value: SkillEntry): NativeSkillDescriptor {
  return {
    name: value.name,
    description: value.description,
    ...value.whenToUse === undefined ? {} : { whenToUse: value.whenToUse },
    modelInvocable: value.modelInvocable,
  }
}

function commandExecutionOf(value: CommandExecution): NativeCommandExecution {
  return {
    commandId: value.commandId,
    result: value.result.kind === 'success'
      ? {
        kind: 'success',
        ...value.result.text === undefined ? {} : { text: value.result.text },
        ...value.result.sourceEventSeq === undefined ? {} : { sourceEventSeq: value.result.sourceEventSeq },
      }
      : { kind: 'error', text: value.result.text },
  }
}

function jobOf(value: unknown): NativeJob {
  const job = recordOf(value, 'job row')
  if (typeof job.id !== 'string' || typeof job.kind !== 'string' || typeof job.label !== 'string'
    || typeof job.startedAt !== 'number'
    || (job.status !== 'running' && job.status !== 'stopping' && job.status !== 'completed'
      && job.status !== 'killed' && job.status !== 'failed')) {
    throw new TypeError('job row: invalid fields')
  }
  const progress = optionalString(job, 'progress')
  const detail = optionalString(job, 'detail')
  const finishedAt = job.finishedAt
  if (finishedAt !== undefined && typeof finishedAt !== 'number') throw new TypeError('job row: invalid finishedAt')
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...progress === undefined ? {} : { progress },
    ...detail === undefined ? {} : { detail },
    startedAt: job.startedAt,
    ...finishedAt === undefined ? {} : { finishedAt },
  }
}

function subagentSnapshotOf(value: unknown): NativeSubagentSnapshot {
  const snapshot = recordOf(value, 'subagent snapshot')
  if (typeof snapshot.parentSessionId !== 'string' || typeof snapshot.parentAvailable !== 'boolean'
    || !Array.isArray(snapshot.descendants)) {
    throw new TypeError('subagent snapshot: invalid fields')
  }
  return {
    parentSessionId: snapshot.parentSessionId,
    parentAvailable: snapshot.parentAvailable,
    descendants: snapshot.descendants.map(value => {
      const entry = recordOf(value, 'subagent entry')
      if (typeof entry.id !== 'string' || typeof entry.parentId !== 'string' || typeof entry.depth !== 'number') {
        throw new TypeError('subagent entry: invalid identity')
      }
      if (entry.kind === 'diagnostic') {
        if (entry.reason !== 'corrupt' && entry.reason !== 'unsupported' && entry.reason !== 'unavailable') {
          throw new TypeError('subagent diagnostic: invalid reason')
        }
        return { kind: 'diagnostic', id: entry.id, reason: entry.reason, parentId: entry.parentId, depth: entry.depth }
      }
      if (entry.kind !== 'child' || (entry.mode !== 'one-shot' && entry.mode !== 'continuable' && entry.mode !== 'external')
        || (entry.activity !== 'running' && entry.activity !== 'inactive') || typeof entry.hasChildren !== 'boolean') {
        throw new TypeError('subagent child: invalid fields')
      }
      const label = optionalString(entry, 'label')
      const path = optionalString(entry, 'path')
      return {
        kind: 'child',
        id: entry.id,
        ...label === undefined ? {} : { label },
        mode: entry.mode,
        activity: entry.activity,
        hasChildren: entry.hasChildren,
        parentId: entry.parentId,
        depth: entry.depth,
        ...path === undefined ? {} : { path },
      }
    }),
  }
}

function validateHistoryOptions(options: NativeHistoryOptions | undefined): void {
  if (options === undefined) return
  for (const key of ['beforeSeq', 'throughSeq', 'maxMessages'] as const) {
    const value = options[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (key === 'throughSeq' ? -1 : key === 'maxMessages' ? 1 : 0))) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', `${key} is invalid`)
    }
  }
  if (options.turnWindow !== undefined) {
    if (!Number.isSafeInteger(options.turnWindow.minMessages) || options.turnWindow.minMessages <= 0
      || !Number.isSafeInteger(options.turnWindow.minTurns) || options.turnWindow.minTurns <= 0
      || options.turnWindow.minMessages > (options.maxMessages ?? 50)) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'turnWindow is invalid')
    }
  }
}

function ordinaryAddress(sessionId: string): SessionAddress {
  return { kind: 'session', sessionId: sessionId as SessionId }
}

function knownSubagentAddress(address: {
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly mode: 'one-shot' | 'continuable' | 'unknown'
}): SessionAddress {
  return {
    kind: 'subagent',
    parentSessionId: address.parentSessionId as SessionId,
    childSessionId: address.childSessionId as SessionId,
    mode: address.mode,
  }
}

function historyRequest(address: SessionAddress, options?: NativeHistoryOptions): SessionPageRequest {
  return {
    address,
    ...options?.beforeSeq === undefined ? {} : { beforeSeq: options.beforeSeq },
    ...options?.throughSeq === undefined ? {} : { throughSeq: options.throughSeq },
    ...options?.maxMessages === undefined ? {} : { maxMessages: options.maxMessages },
    ...options?.turnWindow === undefined ? {} : { turnWindow: options.turnWindow },
  }
}

async function readHistory(
  state: NativeClientState,
  request: SessionPageRequest,
  signal?: AbortSignal,
): Promise<NativeReadResult<NativeHistoryPage>> {
  if (state.closed) return closedResult()
  const captured = currentGeneration(state)
  if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
  return await settleRead(
    () => state.remote.session.page(request, signal),
    captured,
    state.generation,
    historyPageOf,
  )
}

function sameImage(left: NativeImageAttachmentRef, right: NativeImageAttachmentRef): boolean {
  return left.attachmentId === right.attachmentId
    && left.mediaType === right.mediaType
    && left.bytes === right.bytes
    && left.width === right.width
    && left.height === right.height
    && left.name === right.name
}

function imageRefOf(value: unknown): NativeImageAttachmentRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const ref = value as Record<string, unknown>
  if (typeof ref.attachmentId !== 'string' || typeof ref.bytes !== 'number'
    || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0
    || typeof ref.width !== 'number' || !Number.isSafeInteger(ref.width) || ref.width < 0
    || typeof ref.height !== 'number' || !Number.isSafeInteger(ref.height) || ref.height < 0
    || (ref.mediaType !== 'image/png' && ref.mediaType !== 'image/jpeg'
      && ref.mediaType !== 'image/webp' && ref.mediaType !== 'image/gif')) {
    return undefined
  }
  const name = optionalString(ref, 'name')
  const original = ref.originalDimensions
  if (original !== undefined) {
    const dimensions = recordOf(original, 'original dimensions')
    if (typeof dimensions.width !== 'number' || typeof dimensions.height !== 'number') return undefined
    return {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...name === undefined ? {} : { name },
      originalDimensions: { width: dimensions.width, height: dimensions.height },
    }
  }
  return {
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...name === undefined ? {} : { name },
  }
}

function contentHasImage(content: unknown, expected: NativeImageAttachmentRef): boolean {
  if (!Array.isArray(content)) return false
  return content.some(part => {
    if (typeof part !== 'object' || part === null) return false
    const record = part as Record<string, unknown>
    if (record.type !== 'image') return false
    const ref = imageRefOf(record.attachment)
    return ref !== undefined && sameImage(ref, expected)
  })
}

function eventHasImage(entry: NativeSessionEventEntry, expected: NativeImageAttachmentRef): boolean {
  if (entry.type !== 'event') return false
  const data = entry.event.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false
  const record = data as Record<string, NativeJsonValue>
  if (contentHasImage(record.content, expected)) return true
  if (entry.event.type === 'agent/inbox/spliced' && Array.isArray(record.inserted)) {
    return record.inserted.some(message => {
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return false
      return contentHasImage((message as Record<string, NativeJsonValue>).content, expected)
    })
  }
  return false
}

class OwnedNativeSession implements NativeSession {
  private readonly lifetime = new AbortController()
  private readonly subscriptions = new Set<() => void>()
  private readonly operations = new Set<Promise<unknown>>()
  private closed = false
  private closePromise: Promise<void> | undefined

  private readonly state: NativeClientState
  private readonly reference: SessionReference
  private readonly binding: SessionBinding
  private readonly historyAddress: SessionAddress

  constructor(
    state: NativeClientState,
    reference: SessionReference,
    binding: SessionBinding,
    historyAddress: SessionAddress,
  ) {
    this.state = state
    this.reference = reference
    this.binding = binding
    this.historyAddress = historyAddress
  }

  get sessionId(): string { return this.reference.sessionId }
  get isClosed(): boolean { return this.closed }
  matchesSession(session: unknown): boolean { return this.binding.session === session }
  bindingIdentity(): object { return this.binding }
  isCurrentBinding(): boolean { return this.state.sessions.binding(this.sessionId as SessionId) === this.binding }
  lifetimeSignal(): AbortSignal { return this.lifetime.signal }
  continuedCalls(): readonly { readonly callId: string; readonly questions: unknown; readonly state: 'open' | 'continued' }[] {
    if (this.closed || this.state.closed || !isInitialGenerationCurrent(this.state) || !this.isCurrentBinding()) return []
    return userQuestionsOf(this.projection('userQuestions')).active
  }

  observeOfficialQuestionFacts(listener: () => void): () => void {
    const questions = this.binding.session.projections.faceOf('userQuestions')
    const inbox = this.binding.session.projections.faceOf('inbox')
    const offQuestions = questions.subscribe(listener)
    const offInbox = inbox.subscribe(listener)
    return () => { offQuestions(); offInbox() }
  }

  continuedEligible(callId: string): boolean {
    if (this.closed || this.state.closed || !isInitialGenerationCurrent(this.state)
      || !this.isCurrentBinding()) return false
    try {
      const questions = userQuestionsOf(this.projection('userQuestions'))
      if (questions.settled.some(entry => entry.callId === callId)
        || !questions.active.some(entry => entry.callId === callId && entry.state === 'continued')) return false
      const inbox = inboxOf(this.projection('inbox'))
      if (inbox === undefined) return false
      return ![...inbox['next-turn'], ...inbox['next-step']]
        .some(message => queuedQuestionReply(message, callId))
    } catch {
      return false
    }
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation)
    observeSettled(operation, () => { this.operations.delete(operation) })
    return operation
  }

  private signal(signal?: AbortSignal): AbortSignal {
    return signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
  }

  private recheck(generation: Generation): NativeClosedFailure | NativeStaleFailure | undefined {
    if (this.closed || this.state.closed) return this.closed ? closedSessionResult() : closedResult()
    if (!Object.is(generation, currentGeneration(this.state)) || !isInitialGenerationCurrent(this.state)) return staleResult()
    if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
      return { kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' }
    }
    return undefined
  }

  private admission(): { readonly signal: AbortSignal; readonly generation: Generation } | NativeClosedFailure | NativeStaleFailure
  private admission(signal: AbortSignal | undefined): { readonly signal: AbortSignal; readonly generation: Generation } | NativeAdmissionFailure
  private admission(signal?: AbortSignal): { readonly signal: AbortSignal; readonly generation: Generation } | NativeAdmissionFailure {
    if (this.closed || this.state.closed) return this.closed ? closedSessionResult() : closedResult()
    if (signal?.aborted) return notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.')
    if (!isInitialGenerationCurrent(this.state)) return staleResult()
    if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
      return { kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' }
    }
    return { signal: this.signal(signal), generation: currentGeneration(this.state) }
  }

  private projection(key: string): unknown {
    return this.binding.session.projections.faceOf(key).getSnapshot()
  }

  private projectionFacts(): {
    readonly state: NativeSessionSnapshot['projections']['state']
    readonly error: unknown
    readonly values: readonly unknown[]
  } {
    const projection = this.state.sessions.list.getSnapshot().projectionsBySession[this.sessionId as SessionId]
    return {
      state: projection?.state ?? 'idle',
      error: projection?.error ?? null,
      values: NATIVE_PROJECTION_KEYS.map(key => this.projection(key)),
    }
  }

  snapshot(): NativeReadResult<NativeSessionSnapshot> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    try {
      const snapshot: SessionSnapshot = this.binding.session.getSnapshot()
      const projection = this.projectionFacts()
      const includeValues = projection.state === 'ready'
        || (snapshot.openState === 'open' && projection.state === 'idle')
      const [title, plan, tokenUsage, contextPressure, userQuestions, inbox] = projection.values
      const values = includeValues ? {
        ...title === undefined ? {} : { title: nullableStringOf(title, 'title projection') },
        ...plan === undefined ? {} : { plan: planOf(plan) },
        ...tokenUsage === undefined ? {} : { tokenUsage: tokenUsageOf(tokenUsage) },
        ...contextPressure === undefined ? {} : { contextPressure: contextPressureOf(contextPressure) },
        ...userQuestions === undefined ? {} : { userQuestions: userQuestionsOf(userQuestions) },
        ...inbox === undefined ? {} : { inbox: inboxOf(inbox) },
      } : {}
      return {
        kind: 'ok',
        value: {
          sessionId: snapshot.sessionId,
          pendingSubmissions: snapshot.pendingSubmissions.map(submission => ({
            requestId: submission.requestId,
            placement: submission.placement,
            time: submission.time,
            text: submission.text,
            attachments: submission.attachments.map(attachment => attachment.type === 'file'
              ? { type: 'file', value: {
                attachmentId: attachment.value.attachmentId,
                name: attachment.value.name,
                bytes: attachment.value.bytes,
              } }
              : { type: 'image', value: {
                ...typeof attachment.value.previewUrl === 'string' && attachment.value.previewUrl !== ''
                  ? { previewUrl: attachment.value.previewUrl }
                  : {},
                ...attachment.value.name === undefined ? {} : { name: attachment.value.name },
                ...attachment.value.width === undefined ? {} : { width: attachment.value.width },
                ...attachment.value.height === undefined ? {} : { height: attachment.value.height },
              } }),
          })),
          running: snapshot.running,
          subagent: snapshot.subagent === null ? null : {
            parentSessionId: snapshot.subagent.address.parentSessionId,
            childSessionId: snapshot.subagent.address.childSessionId,
            mode: snapshot.subagent.address.mode,
          },
          removed: snapshot.removed,
          openState: snapshot.openState,
          openError: snapshot.openError === null ? null : failureDtoOf(snapshot.openError),
          hasMore: snapshot.hasMore,
          historyWasPartial: snapshot.historyWasPartial,
          loadingOlder: snapshot.loadingOlder,
          historyLoadStatus: snapshot.historyLoadStatus,
          promptError: snapshot.promptError === null ? null : {
            op: snapshot.promptError.op,
            error: failureDtoOf(snapshot.promptError.error),
          },
          blank: snapshot.blank,
          lastAgentError: snapshot.lastAgentError,
          promptAttempted: snapshot.promptAttempted,
          awaitingFirstTurn: snapshot.awaitingFirstTurn,
          projections: { state: projection.state, ...values },
        },
      }
    } catch {
      return unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Session snapshot is unusable.')
    }
  }

  async history(options?: NativeHistoryOptions): Promise<NativeReadResult<NativeHistoryPage>> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    validateHistoryOptions(options)
    const result = await this.track(readHistory(this.state, historyRequest(this.historyAddress, options), admission.signal))
    if (result.kind !== 'ok') return result
    const interrupted = this.recheck(admission.generation)
    return interrupted ?? result
  }

  subscribe(listener: (result: NativeReadResult<NativeSessionView>) => void): () => void {
    if (this.closed || this.state.closed) {
      listener(this.closed ? closedSessionResult() : closedResult())
      return () => {}
    }
    let released = false
    let initialized = false
    let projection: NativeSessionWindowProjection | undefined
    let deliveredSessionFacts: readonly unknown[] | undefined
    let deliveredProjectionValues: readonly unknown[] | undefined
    let deliveredProjectionState: string | undefined
    let deliveredProjectionError: unknown
    const offs: Array<() => void> = []
    const release = (): void => {
      if (released) return
      released = true
      for (const off of offs) {
        this.subscriptions.delete(off)
        off()
      }
      offs.length = 0
    }
    const terminal = (result: NativeReadFailure): void => {
      if (released) return
      release()
      try { listener(result) } catch (error) {
        this.state.diag.error('native-client: Session listener failed', { error: safeErrorMessage(error) })
      }
    }
    if (!isInitialGenerationCurrent(this.state)) {
      terminal(staleResult())
      return () => {}
    }
    if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
      terminal({ kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' })
      return () => {}
    }
    const notify = (): void => {
      if (released || this.closed || this.state.closed) return
      const failure = this.recheck(this.state.initialGeneration)
      if (failure !== undefined) {
        terminal(failure)
        return
      }
      let result: NativeReadResult<NativeSessionView>
      try {
        const source = this.binding.eventSource.getSnapshot()
        const sessionFacts = sessionSnapshotFacts(this.binding.session.getSnapshot())
        const facts = this.projectionFacts()
        const sourceChanged = projection === undefined || !Object.is(source, projection.source)
        const stateChanged = !initialized || sessionFacts.length !== deliveredSessionFacts?.length
          || sessionFacts.some((value, index) => !Object.is(value, deliveredSessionFacts?.[index]))
          || facts.state !== deliveredProjectionState
          || !Object.is(facts.error, deliveredProjectionError)
          || facts.values.length !== deliveredProjectionValues?.length
          || facts.values.some((value, index) => !Object.is(value, deliveredProjectionValues?.[index]))
        if (!sourceChanged && !stateChanged) return
        const nextProjection = projectNativeSessionWindow(source, projection, true)
        const snapshot = this.snapshot()
        if (snapshot.kind !== 'ok') throw nativeError(snapshot.code, snapshot.message)
        result = {
          kind: 'ok',
          value: {
            sessionId: this.sessionId,
            snapshot: snapshot.value,
            window: nextProjection.window,
            reconcileRequired: nextProjection.reconcileRequired,
          },
        }
        projection = nextProjection
        deliveredSessionFacts = sessionFacts
        deliveredProjectionValues = facts.values
        deliveredProjectionState = facts.state
        deliveredProjectionError = facts.error
        initialized = true
      } catch {
        result = unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Session window is unusable.')
      }
      try { listener(result) } catch (error) {
        this.state.diag.error('native-client: Session listener failed', { error: safeErrorMessage(error) })
        release()
        return
      }
      if (result.kind !== 'ok') release()
    }
    try {
      offs.push(this.binding.session.subscribe(() => { notify() }))
      for (const key of NATIVE_PROJECTION_KEYS) {
        offs.push(this.binding.session.projections.faceOf(key).subscribe(() => { notify() }))
      }
      offs.push(this.state.sessions.list.subscribe(() => { notify() }))
      offs.push(this.binding.eventSource.subscribe(() => { notify() }))
      offs.push(this.state.generation.subscribe(() => { notify() }))
      for (const off of offs) this.subscriptions.add(off)
    } catch (error) {
      for (const off of offs.reverse()) off()
      throw error
    }
    notify()
    return release
  }

  async prompt(input: NativePromptInput): Promise<NativePromptResult> {
    if (!Array.isArray(input.content) || input.content.length === 0) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'prompt content must contain at least one part')
    }
    const mode = input.mode ?? 'queue'
    if (mode !== 'queue' && mode !== 'steer') throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'prompt mode is invalid')
    const admission = this.admission(input.signal)
    if ('kind' in admission) return asPromptFailure(admission)
    const signal = admission.signal
    return await this.track((async (): Promise<NativePromptResult> => {
      const content: Array<
        | { readonly type: 'text'; readonly text: string }
        | { readonly type: 'image'; readonly mediaType: NativeImageAttachmentRef['mediaType']; readonly data: string; readonly name?: string }
        | { readonly type: 'file'; readonly receiptId: FileUploadReceiptId }
      > = []
      const echoAttachments: Array<
        | {
          readonly type: 'image'
          readonly value: { readonly previewUrl: string; readonly name?: string }
        }
        | {
          readonly type: 'file'
          readonly value: {
            readonly attachmentId: ImageAttachmentRef['attachmentId']
            readonly name: string
            readonly bytes: number
          }
        }
      > = []
      let text = ''
      try {
        for (const part of input.content) {
          if (typeof part !== 'object' || part === null) {
            throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'prompt parts must be objects')
          }
          switch (part.type) {
            case 'text':
              if (typeof part.text !== 'string') throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'text prompt part must contain text')
              break
            case 'image':
              if (!(part.bytes instanceof Uint8Array)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment bytes must be Uint8Array')
              if (part.mediaType !== 'image/png' && part.mediaType !== 'image/jpeg'
                && part.mediaType !== 'image/webp' && part.mediaType !== 'image/gif') {
                throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'image media type is invalid')
              }
              if (part.name !== undefined && typeof part.name !== 'string') {
                throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'image name must be a string')
              }
              break
            case 'file':
              if (!(part.bytes instanceof Uint8Array)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment bytes must be Uint8Array')
              requireNonEmpty(part.name, 'file name')
              break
            default:
              throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'prompt part type is invalid')
          }
        }
        for (const part of input.content) {
          switch (part.type) {
            case 'text':
              text += part.text
              content.push({ type: 'text', text: part.text })
              break
            case 'image':
              content.push({
                type: 'image',
                mediaType: part.mediaType,
                data: Buffer.from(part.bytes.buffer, part.bytes.byteOffset, part.bytes.byteLength).toString('base64'),
                ...part.name === undefined ? {} : { name: part.name },
              })
              echoAttachments.push({ type: 'image', value: { previewUrl: '', ...part.name === undefined ? {} : { name: part.name } } })
              break
            case 'file': {
              const interrupted = this.recheck(admission.generation)
              if (interrupted !== undefined) return asPromptFailure(interrupted)
              const uploaded = await this.state.uploader.upload(this.sessionId, {
                name: part.name,
                byteLength: part.bytes.byteLength,
                source: {
                  kind: 'client-stream',
                  open: () => (async function* (): AsyncIterable<Uint8Array> { yield part.bytes })(),
                },
              }, signal)
              content.push({ type: 'file', receiptId: uploaded.receiptId as FileUploadReceiptId })
              echoAttachments.push({ type: 'file', value: {
                ...uploaded.file,
                attachmentId: uploaded.file.attachmentId as ImageAttachmentRef['attachmentId'],
              } })
              break
            }
          }
        }
      } catch (error) {
        if (signal.aborted) {
          return asPromptFailure(unavailableResult(
            'NATIVE_PROMPT_STAGING_INTERRUPTED',
            'The prompt was not dispatched; attachment staging was interrupted after it began.',
          ))
        }
        return asPromptFailure(notDispatchedResult(
          remoteFailureCode(error) ?? 'NATIVE_PROMPT_STAGING_FAILED',
          'The prompt was not dispatched; attachment staging did not return a usable receipt.',
        ))
      }
      if (signal.aborted) return asPromptFailure(notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.'))
      const interrupted = this.recheck(admission.generation)
      if (interrupted !== undefined) return asPromptFailure(interrupted)
      let accepted = false
      const submission = this.binding.session.beginSubmission({
        mode,
        text,
        attachments: echoAttachments,
        onAccept: () => { accepted = true },
      })
      let dispatched = false
      try {
        dispatched = true
        const result = await this.binding.session.prompt(content, mode, signal, submission.requestId)
        if (accepted) return { kind: 'accepted', requestId: submission.requestId }
        if (!result.ok) return nativePromptWriteFailure(classifyRemoteWriteFailure(result.error), submission.requestId)
        return {
          kind: 'unknown',
          code: 'NATIVE_ACCEPTANCE_UNCONFIRMED',
          message: 'The prompt reply arrived without official acceptance evidence.',
          requestId: submission.requestId,
        }
      } catch (error) {
        if (accepted) return { kind: 'accepted', requestId: submission.requestId }
        if (!dispatched) return asPromptFailure(notDispatchedResult('NATIVE_PROMPT_NOT_DISPATCHED', 'The prompt was not dispatched.'))
        return {
          kind: 'unknown',
          ...failureOf(error, 'NATIVE_PROMPT_OUTCOME_UNKNOWN', 'The prompt outcome could not be determined.', false),
          requestId: submission.requestId,
        }
      } finally {
        if (!dispatched) submission.abandon()
      }
    })())
  }

  async cancel(): Promise<NativeAdmissionResult<undefined>> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleWrite(
      () => abortable(this.binding.session.cancel(), admission.signal),
      'accepted',
      () => undefined,
    ))
  }

  async updateQueue(itemId: string, action: NativeQueueAction): Promise<NativeAdmissionResult<undefined>> {
    requireNonEmpty(itemId, 'itemId')
    if (action.kind === 'edit' && (action.content.length === 0
      || action.content.some(block => block.type !== 'text' || block.text.trim() === ''))) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'queue edits require non-empty text content')
    }
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleWrite(
      () => abortable(this.binding.session.updateQueue(itemId as MessageId, action), admission.signal),
      'accepted',
      () => undefined,
    ))
  }

  async rename(title: string): Promise<NativeMutationResult<{ readonly title: string; readonly seq: number }>> {
    requireNonEmpty(title, 'title')
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleWrite(
      () => abortable(this.binding.session.rename(title), admission.signal),
      'committed',
      value => ({ title: value.title, seq: value.seq }),
    ))
  }

  private async readConfigurationValues(admission: {
    readonly signal: AbortSignal
    readonly generation: Generation
  }): Promise<NativeReadResult<Readonly<Record<string, unknown>>>> {
    const interrupted = this.recheck(admission.generation)
    if (interrupted !== undefined) return interrupted
    const projections = await settleRead(
      () => this.state.remote.session.projections({ sessionId: this.sessionId as SessionId }, admission.signal),
      admission.generation,
      this.state.generation,
      (value: SessionProjectionsValue) => {
        const values = sequencedConfigurationValues(value)
        if (values === undefined) throw new Error('exact Session projections are unavailable')
        return values
      },
    )
    return projections
  }

  async selectModel(input: NativeModelSelection): Promise<NativeMutationResult<NativeModelSelection>> {
    requireNonEmpty(input.provider, 'provider')
    requireNonEmpty(input.model, 'model')
    if (input.reasoningEffort !== undefined) requireNonEmpty(input.reasoningEffort, 'reasoningEffort')
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleWrite(
      () => abortable(this.state.remote.session.selectModel({
        sessionId: this.sessionId as SessionId,
        provider: input.provider,
        model: input.model,
        ...input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort },
      }), admission.signal),
      'committed',
      value => modelSelectionOf(value.selected),
      classifyRemoteModelFailure,
    ))
  }

  async selectPreset(presetId: string): Promise<NativeMutationResult<string>> {
    requireNonEmpty(presetId, 'presetId')
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleWrite(
      () => abortable(this.state.remote.agentPresets.select(this.sessionId as SessionId, presetId), admission.signal),
      'committed',
      value => {
        if (typeof value !== 'string' || value === '') throw new TypeError('invalid preset result')
        return value
      },
      classifyRemotePresetFailure,
    ))
  }

  private async execute(
    line: string,
    admission: { readonly signal: AbortSignal; readonly generation: Generation },
    classify: (error: unknown) => RemoteWriteFailure = classifyRemoteWriteFailure,
  ): Promise<NativeMutationResult<NativeCommandExecution | { readonly matched: false }>> {
    const interrupted = this.recheck(admission.generation)
    if (interrupted !== undefined) return interrupted
    let result: RemoteResult<CommandExecution | undefined>
    try {
      result = await this.state.remote.commands.execute(this.sessionId as SessionId, line, [], admission.signal)
    } catch (error) {
      return unknownResult(failureOf(error, 'NATIVE_COMMAND_OUTCOME_UNKNOWN', 'The command outcome could not be determined.', false))
    }
    if (!result.ok) return nativeWriteFailure(classify(result.error))
    if (result.value === undefined) return { kind: 'committed', value: { matched: false } }
    try {
      return { kind: 'committed', value: commandExecutionOf(result.value) }
    } catch {
      return unknownResult({ code: 'NATIVE_INVALID_RESPONSE', message: 'The official command returned an unusable execution.' })
    }
  }

  async command(line: string): Promise<NativeMutationResult<NativeCommandExecution | { readonly matched: false }>> {
    requireNonEmpty(line, 'line')
    if (!line.startsWith('/')) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'command line must start with a slash')
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(this.execute(line, admission))
  }

  private async commandDefinition(admission: {
    readonly signal: AbortSignal
    readonly generation: Generation
  }, name: string): Promise<NativeReadResult<NativeCommandDescriptor | undefined>> {
    return await settleRead(
      () => abortable(this.state.remote.commands.list(this.sessionId as SessionId), admission.signal),
      admission.generation,
      this.state.generation,
      value => value.map(commandDescriptorOf).find(command => command.name === name),
    )
  }

  async commands(): Promise<NativeReadResult<readonly NativeCommandDescriptor[]>> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleRead(
      () => abortable(this.state.remote.commands.list(this.sessionId as SessionId), admission.signal),
      admission.generation,
      this.state.generation,
      value => value.map(commandDescriptorOf),
    ))
  }

  async skills(): Promise<NativeReadResult<readonly NativeSkillDescriptor[]>> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    return await this.track(settleRead(
      () => abortable(this.state.remote.skills.list({ sessionId: this.sessionId as SessionId }, admission.signal), admission.signal),
      admission.generation,
      this.state.generation,
      value => value.skills.map(skillDescriptorOf),
    ))
  }

  async selectPermissionPreset(presetId: string): Promise<NativeConfigurationMutationResult<NativePermissionSelection>> {
    requireNonEmpty(presetId, 'presetId')
    const admission = this.admission()
    if ('kind' in admission) return admission
    const operation = (async (): Promise<NativeConfigurationMutationResult<NativePermissionSelection>> => {
      const catalog = await settleRead(
        () => abortable(this.state.remote.permissionPresets.catalog(), admission.signal),
        admission.generation,
        this.state.generation,
        permissionCatalogOf,
      )
      const catalogInterrupted = this.recheck(admission.generation)
      if (catalogInterrupted !== undefined) return catalogInterrupted
      if (catalog.kind !== 'ok') return catalog
      if (!catalog.value.options.some(option => option.value === presetId)) {
        return rejectedResult({ code: 'NATIVE_PERMISSION_PRESET_UNKNOWN', message: 'The permission preset is not in the official catalog.' })
      }
      const command = await this.commandDefinition(admission, 'permission')
      const commandInterrupted = this.recheck(admission.generation)
      if (commandInterrupted !== undefined) return commandInterrupted
      if (command.kind !== 'ok') return command
      if (command.value === undefined) {
        return unsupportedResult('NATIVE_PERMISSION_COMMAND_UNAVAILABLE', 'The official permission command is not registered.')
      }
      if (command.value.definitionId !== '@deepseek-ai/dsh-permission-presets') {
        return unsupportedResult('NATIVE_PERMISSION_COMMAND_UNSUPPORTED', 'The effective permission command is not the official canonical definition.')
      }
      const execution = await this.execute(`/permission ${presetId}`, admission, classifyConfigurationCommandFailure)
      if (execution.kind !== 'committed') return execution
      if ('matched' in execution.value) {
        return unsupportedResult('NATIVE_PERMISSION_COMMAND_UNAVAILABLE', 'The official permission command is not registered.')
      }
      const commandId = execution.value.commandId
      if (execution.value.result.kind === 'error') {
        return unknownResult({ code: 'NATIVE_PERMISSION_COMMAND_OUTCOME_UNKNOWN', message: execution.value.result.text }, { commandId })
      }
      const projections = await this.readConfigurationValues(admission)
      const readbackInterrupted = this.recheck(admission.generation)
      if (readbackInterrupted !== undefined) {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_STALE', message: 'The permission command settled but its Session readback is no longer current.' }, { commandId })
      }
      if (projections.kind !== 'ok') {
        return unknownResult({
          code: 'NATIVE_CONFIG_READBACK_FAILED',
          message: 'The permission command settled but its Session readback is unavailable.',
        }, { commandId })
      }
      if (projections.value.permissions === undefined) {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_MISSING', message: 'The official permission projection is absent after the command.' }, { commandId })
      }
      let selection: NativePermissionSelection
      try {
        selection = permissionSelectionOf(projections.value.permissions)
      } catch {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_INVALID', message: 'The official permission projection is unusable after the command.' }, { commandId })
      }
      if (selection.currentValue !== presetId) {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_MISMATCH', message: 'The official permission readback did not match the accepted selection.' }, { commandId })
      }
      return { kind: 'committed', value: selection }
    })()
    return await this.track(operation)
  }

  async selectPlanMode(active: boolean): Promise<NativeConfigurationMutationResult<NativePlanProjection>> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    const operation = (async (): Promise<NativeConfigurationMutationResult<NativePlanProjection>> => {
      const command = await this.commandDefinition(admission, 'plan')
      const commandInterrupted = this.recheck(admission.generation)
      if (commandInterrupted !== undefined) return commandInterrupted
      if (command.kind !== 'ok') return command
      if (command.value === undefined) {
        return unsupportedResult('NATIVE_PLAN_COMMAND_UNAVAILABLE', 'The official plan command is not registered.')
      }
      if (command.value.definitionId !== '@deepseek-ai/dsh-plan-mode') {
        return unsupportedResult('NATIVE_PLAN_COMMAND_UNSUPPORTED', 'The effective plan command is not the official canonical definition.')
      }
      const execution = await this.execute(active ? '/plan' : '/plan off', admission, classifyConfigurationCommandFailure)
      if (execution.kind !== 'committed') return execution
      if ('matched' in execution.value) {
        return unsupportedResult('NATIVE_PLAN_COMMAND_UNAVAILABLE', 'The official plan command is not registered.')
      }
      const commandId = execution.value.commandId
      if (execution.value.result.kind === 'error') {
        return unknownResult({ code: 'NATIVE_PLAN_COMMAND_OUTCOME_UNKNOWN', message: execution.value.result.text }, { commandId })
      }
      const projections = await this.readConfigurationValues(admission)
      const readbackInterrupted = this.recheck(admission.generation)
      if (readbackInterrupted !== undefined) {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_STALE', message: 'The plan command settled but its Session readback is no longer current.' }, { commandId })
      }
      if (projections.kind !== 'ok') {
        return unknownResult({
          code: 'NATIVE_CONFIG_READBACK_FAILED',
          message: 'The plan command settled but its Session readback is unavailable.',
        }, { commandId })
      }
      if (projections.value.plan === undefined) {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_MISSING', message: 'The official plan projection is absent after the command.' }, { commandId })
      }
      let plan: NativePlanProjection
      try {
        plan = planOf(projections.value.plan)
      } catch {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_INVALID', message: 'The official plan projection is unusable after the command.' }, { commandId })
      }
      const matches = plan.pending ? plan.active !== active : plan.active === active
      if (!matches) {
        return unknownResult({ code: 'NATIVE_CONFIG_READBACK_MISMATCH', message: 'The official plan readback did not confirm the requested mode.' }, { commandId })
      }
      return { kind: 'committed', value: plan }
    })()
    return await this.track(operation)
  }

  async readFile(input: NativeFileReadInput): Promise<NativeReadResult<NativeFileBytes>> {
    requireNonEmpty(input.path, 'path')
    if (input.range !== undefined) {
      for (const value of [input.range.offset, input.range.length]) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'file range is invalid')
        }
      }
    }
    const admission = this.admission()
    if ('kind' in admission) return admission
    const range = input.range === undefined ? undefined : {
      ...input.range.offset === undefined ? {} : { offset: input.range.offset },
      ...input.range.length === undefined ? {} : { length: input.range.length },
    }
    return await this.track(settleRead(
      () => this.state.remote.workspaceFiles.readBytes(this.sessionId as SessionId, input.path, {
        ...input.baseFile === undefined ? {} : { baseFile: input.baseFile },
        ...range === undefined ? {} : { range },
      }, admission.signal),
      admission.generation,
      this.state.generation,
      value => ({
        absolutePath: value.absolutePath,
        version: value.version,
        ...value.bytes === undefined ? {} : { bytes: value.bytes },
        offset: value.offset,
        data: value.data,
        eof: value.eof,
      }),
    ))
  }

  async readAttachment(attachment: NativeImageAttachmentRef): Promise<NativeReadResult<NativeStoredImage>> {
    if (attachment.attachmentId === '' || !Number.isSafeInteger(attachment.bytes) || attachment.bytes < 0
      || !Number.isSafeInteger(attachment.width) || attachment.width < 0
      || !Number.isSafeInteger(attachment.height) || attachment.height < 0
      || (attachment.mediaType !== 'image/png' && attachment.mediaType !== 'image/jpeg'
        && attachment.mediaType !== 'image/webp' && attachment.mediaType !== 'image/gif')) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment reference is invalid')
    }
    const officialAttachment: ImageAttachmentRef = {
      ...attachment,
      attachmentId: attachment.attachmentId as ImageAttachmentRef['attachmentId'],
    }
    const admission = this.admission()
    if ('kind' in admission) return admission
    const operation = (async (): Promise<NativeReadResult<NativeStoredImage>> => {
      let beforeSeq: number | undefined
      while (true) {
        const interrupted = this.recheck(admission.generation)
        if (interrupted !== undefined) return interrupted
        const historyOptions = { maxMessages: 50, ...beforeSeq === undefined ? {} : { beforeSeq } }
        validateHistoryOptions(historyOptions)
        const page = await readHistory(this.state, historyRequest(ordinaryAddress(this.sessionId), historyOptions), admission.signal)
        if (page.kind !== 'ok') return page
        if (page.value.records.some(entry => eventHasImage(entry, attachment))) break
        const first = page.value.records[0]
        if (!page.value.hasMore || first === undefined || first.type !== 'event' || first.event.seq === 0) {
          return rejectedResult({ code: 'NATIVE_ATTACHMENT_NOT_IN_SESSION', message: 'The image reference is not present in this Session canonical history.' })
        }
        const next = first.event.seq
        if (next === beforeSeq) return rejectedResult({ code: 'NATIVE_ATTACHMENT_HISTORY_STALLED', message: 'The canonical history did not advance.' })
        beforeSeq = next
      }
      const interrupted = this.recheck(admission.generation)
      if (interrupted !== undefined) return interrupted
      const result = await settleRead(
        () => abortable(this.binding.session.readAttachment(officialAttachment), admission.signal),
        admission.generation,
        this.state.generation,
        value => {
          const ref = imageRefOf(value.attachment)
          if (ref === undefined || !sameImage(ref, attachment)) throw new TypeError('attachment readback mismatch')
          return { attachment: ref, data: value.data }
        },
      )
      return result
    })()
    return await this.track(operation)
  }

  observeJobs(listener: (result: NativeReadResult<readonly NativeJob[]>) => void): () => void {
    if (this.closed || this.state.closed) {
      listener(this.closed ? closedSessionResult() : closedResult())
      return () => {}
    }
    if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
      try { listener(staleResult()) } catch (error) {
        this.state.diag.error('native-client: Job listener failed', { error: safeErrorMessage(error) })
      }
      return () => {}
    }
    const carrierError = this.state.carrierError
    if (carrierError === undefined) {
      listener(unavailableResult('NATIVE_JOBS_UNAVAILABLE', 'The official Job stream authority is unavailable.'))
      return () => {}
    }
    let released = false
    let bindingInvalidated = false
    let observedGeneration: Generation = currentGeneration(this.state)
    let openedGeneration: Generation
    let release: () => void
    const publish = (result: NativeReadResult<readonly NativeJob[]>): void => {
      if (released || this.closed || this.state.closed) return
      try {
        listener(result)
      } catch (error) {
        this.state.diag.error('native-client: Job listener failed', { error: safeErrorMessage(error) })
        release()
      }
    }
    const invalidateBinding = (): void => {
      if (bindingInvalidated) return
      bindingInvalidated = true
      publish(staleResult())
      release()
    }
    const stream = this.state.remote.$stream<JobListFrame>({
      name: 'native-client: Job roster observation',
      open: signal => {
        if (released || this.closed || this.state.closed) throw new Error('native-client: the Job roster observer is closed')
        openedGeneration = currentGeneration(this.state)
        if (openedGeneration === undefined) {
          throw new carrierError('native-client: the Job roster open is waiting for an authenticated generation')
        }
        if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
          throw nativeError('NATIVE_BINDING_STALE', 'The owned Session binding is not current for a Job roster open.')
        }
        return this.state.remote.job.list({ sessionId: this.sessionId as SessionId }, signal)
      },
      ended: accepted => accepted
        ? new carrierError('native-client: the Job roster stream ended after an accepted frame')
        : new Error('native-client: the Job roster stream ended before its opening frame'),
      carrierFailed: () => { publish(staleResult()) },
    })
    const offGeneration = this.state.generation.subscribe(() => {
      const generation = currentGeneration(this.state)
      if (Object.is(generation, observedGeneration)) return
      observedGeneration = generation
      if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
        invalidateBinding()
        return
      }
      if (generation !== undefined) stream.restart()
      publish(staleResult())
    })
    release = (): void => {
      if (released) return
      released = true
      offGeneration()
      this.subscriptions.delete(release)
      const disposal = stream.dispose()
      this.operations.add(disposal)
      observeSettled(disposal, () => { this.operations.delete(disposal) })
      runDetached('native-client: Job roster dispose', () => disposal, {
        diag: this.state.diag,
        sessionId: () => this.sessionId,
      })
    }
    this.subscriptions.add(release)
    runDetached('native-client: Job roster observation', async () => {
      try {
        for await (const item of stream) {
          if (released || this.closed || this.state.closed) return
          const current = currentGeneration(this.state)
          if (this.state.sessions.binding(this.sessionId as SessionId) !== this.binding) {
            invalidateBinding()
            return
          }
          if (current === undefined || item.signal.aborted) {
            publish(staleResult())
            continue
          }
          if (!Object.is(openedGeneration, current)) {
            publish(staleResult())
            continue
          }
          if (item.value.type !== 'rows') continue
          let value: readonly NativeJob[]
          try {
            value = item.value.jobs.map(jobOf)
          } catch {
            publish(unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Job roster row is unusable.'))
            release()
            return
          }
          item.accept()
          publish({ kind: 'ok', value })
        }
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined
        if (remoteFailureCode(error) === 'NATIVE_BINDING_STALE'
          || remoteFailureCode(cause) === 'NATIVE_BINDING_STALE') {
          invalidateBinding()
        } else {
          publish(unavailableResult(remoteFailureCode(error) ?? 'NATIVE_JOBS_UNAVAILABLE', 'The official Job roster stream is unavailable.'))
        }
      } finally {
        release()
      }
    }, {
      diag: this.state.diag,
      sessionId: () => this.sessionId,
    })
    return release
  }

  observeSubagents(listener: (result: NativeReadResult<NativeSubagentSnapshot>) => void): () => void {
    if (this.closed || this.state.closed) {
      listener(this.closed ? closedSessionResult() : closedResult())
      return () => {}
    }
    const captured = this.state.initialGeneration
    const initialFailure = this.recheck(captured)
    if (initialFailure !== undefined) {
      try { listener(initialFailure) } catch (error) {
        this.state.diag.error('native-client: Subagent listener failed', { error: safeErrorMessage(error) })
      }
      return () => {}
    }
    if (captured === undefined) return () => {}
    const jobs = this.state.jobs
    if (jobs === undefined) {
      listener(unsupportedResult('NATIVE_SUBAGENTS_UNAVAILABLE', 'The official Jobs service required by subagent observation is unavailable.'))
      return () => {}
    }
    const reader = new RemoteTaskReader(this.state.sessions, jobs, this.state.generation)
    const controller = new AbortController()
    const observerSignal = AbortSignal.any([controller.signal, this.lifetime.signal])
    let released = false
    let reading = false
    let again = false
    const offs: Array<() => void> = []
    const release = (): void => {
      if (released) return
      released = true
      controller.abort(new Error('native-client: Subagent observer released'))
      for (const off of offs) off()
      reader.dispose()
      this.subscriptions.delete(release)
    }
    const terminal = (result: NativeReadFailure): void => {
      if (released || this.closed || this.state.closed) {
        release()
        return
      }
      release()
      if (this.closed || this.state.closed) return
      try { listener(result) } catch (error) {
        this.state.diag.error('native-client: Subagent listener failed', { error: safeErrorMessage(error) })
      }
    }
    const consumeTrailing = (): void => {
      if (again && !released) {
        again = false
        read()
      }
    }
    const activityDeps: NativeSubagentActivityDeps = {
      roster: () => this.state.sessions.list.getSnapshot(),
      parentEvidence: () => {
        const snapshot = this.binding.session.getSnapshot()
        return this.isCurrentBinding() && snapshot.openState === 'open' && !snapshot.removed
      },
      state: (childId, signal) => this.state.remote.session.state({ sessionId: childId as SessionId }, signal),
      isCurrent: () => !released && !this.closed && !this.state.closed
        && !observerSignal.aborted && this.recheck(captured) === undefined,
    }
    const read = (): void => {
      if (released || this.closed || this.state.closed) return
      const interrupted = this.recheck(captured)
      if (interrupted !== undefined) {
        terminal(interrupted)
        return
      }
      if (released || this.closed || this.state.closed) return
      if (reading) {
        again = true
        return
      }
      reading = true
      const operation = (async (): Promise<PreparedNativeSubagentActivity | undefined> => {
        const value = await reader.readDescendants(this.sessionId, observerSignal)
        if (released || this.closed || this.state.closed || observerSignal.aborted) return undefined
        const interruptedAfterRead = this.recheck(captured)
        if (interruptedAfterRead !== undefined) {
          terminal(interruptedAfterRead)
          return undefined
        }
        if (value === undefined) return undefined
        return await prepareNativeSubagentActivity(value, activityDeps, observerSignal)
      })().then(
        prepared => {
          reading = false
          if (released || this.closed || this.state.closed) return
          if (prepared === undefined) {
            const interrupted = this.recheck(captured)
            if (interrupted !== undefined) terminal(interrupted)
            else consumeTrailing()
            return
          }
          const outcome = settleNativeSubagentActivity(prepared, activityDeps, observerSignal)
          if (outcome.kind === 'abandoned') {
            const interrupted = this.recheck(captured)
            if (interrupted !== undefined) terminal(interrupted)
            else consumeTrailing()
            return
          }
          let result: NativeReadResult<NativeSubagentSnapshot>
          try {
            result = { kind: 'ok', value: subagentSnapshotOf(outcome.value) }
          } catch {
            result = unavailableResult('NATIVE_INVALID_RESPONSE', 'The official subagent snapshot is unusable.')
          }
          try { listener(result) } catch (error) {
            this.state.diag.error('native-client: Subagent listener failed', { error: safeErrorMessage(error) })
            release()
            return
          }
          consumeTrailing()
        },
        error => {
          reading = false
          if (released || this.closed || this.state.closed || observerSignal.aborted) return
          const interruptedAfterRead = this.recheck(captured)
          if (interruptedAfterRead !== undefined) {
            terminal(interruptedAfterRead)
            return
          }
          try {
            listener(unavailableResult(remoteFailureCode(error) ?? 'NATIVE_SUBAGENTS_UNAVAILABLE', 'The official subagent catalog is unavailable.'))
          } catch (listenerError) {
            this.state.diag.error('native-client: Subagent listener failed', { error: safeErrorMessage(listenerError) })
            release()
            return
          }
          consumeTrailing()
        },
      )
      this.operations.add(operation)
      observeSettled(operation, () => { this.operations.delete(operation) })
    }
    offs.push(this.state.sessions.list.subscribe(read))
    offs.push(jobs.state.subscribe(read))
    offs.push(this.state.generation.subscribe(() => {
      if (released || this.closed || this.state.closed) return
      terminal(staleResult())
    }))
    this.subscriptions.add(release)
    read()
    return release
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    let settle!: () => void
    let fail!: (error: unknown) => void
    this.closePromise = new Promise<void>((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    runOwned('native-client: Session close', async () => {
      this.closed = true
      this.lifetime.abort(new Error('native-client: Session closed'))
      const errors: unknown[] = []
      for (const release of [...this.subscriptions]) {
        try { release() } catch (error) { errors.push(error) }
      }
      this.subscriptions.clear()
      await Promise.allSettled([...this.operations])
      try { this.reference.release() } catch (error) { errors.push(error) }
      this.state.handles.delete(this)
      const siblings = this.state.handlesBySession.get(this.sessionId)
      siblings?.delete(this)
      if (siblings?.size === 0) this.state.handlesBySession.delete(this.sessionId)
      this.state.notifyHandles()
      if (errors.length > 0) {
        const primary = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]))
        for (const error of errors.slice(1)) mergeCause(primary, error)
        throw primary
      }
    }, {
      diag: this.state.diag,
      sessionId: () => this.sessionId,
      onResult: () => settle(),
      onError: error => fail(error),
    })
    return this.closePromise
  }
}

function createNativeInteractionReceivers(
  state: NativeClientState,
  options: NativeAttachOptions,
): NativeInteractionReceivers {
  let disposed = false
  let pending = 0
  let identityGaps = 0
  const owned: Array<() => void> = []
  const changed = (): void => { if (!disposed) state.notifyStatus() }
  const liveQuestionCalls = new Set<string>()
  const currentBindingHandle = (sessionId: string, binding: object): OwnedNativeSession | undefined =>
    [...(state.handlesBySession.get(sessionId) ?? [])]
      .find(handle => !handle.isClosed && handle.bindingIdentity() === binding && handle.isCurrentBinding())

  const continuedFencesValid = (reservation: NativeContinuedDeliveryReservation): boolean => {
    if (disposed || state.closed || reservation.controller.signal.aborted
      || !Object.is(reservation.generation, currentGeneration(state))) return false
    const handle = currentBindingHandle(reservation.sessionId, reservation.binding)
    return handle !== undefined && handle.continuedEligible(reservation.callId)
  }

  const deliverContinued = async (
    reservation: NativeContinuedDeliveryReservation,
    callId: string,
    questions: unknown,
    onQuestion: NonNullable<NativeAttachOptions['onQuestion']>,
  ): Promise<void> => {
    if (!continuedFencesValid(reservation)) {
      throw nativeError('NATIVE_INTERACTION_STALE', 'the continued Question answer is no longer current')
    }
    const lifetime = AbortSignal.any([reservation.controller.signal, state.lifetime.signal])
    const answer = await abortable(onQuestion({
      sessionId: reservation.sessionId,
      callId,
      timed: true,
      questions: questions as readonly NativeQuestionItem[],
      signal: lifetime,
    }), lifetime)
    if (!continuedFencesValid(reservation) || lifetime.aborted) {
      throw nativeError('NATIVE_INTERACTION_STALE', 'the continued Question answer is no longer current')
    }
    const result = await state.remote.userQuestions.answer(reservation.sessionId as SessionId, callId as ToolCallId, {
      answers: officialQuestionAnswers(answer),
    })
    if (!result.ok) {
      throw nativeError(remoteFailureCode(result.error) ?? 'NATIVE_QUESTION_ANSWER_FAILED', 'The continued Question answer was not accepted.')
    }
    if (result.value !== true) {
      throw nativeError('NATIVE_QUESTION_NOT_CONTINUED', 'The continued Question was no longer answerable.')
    }
  }

  let continued: NativeContinuedQuestionReceiver | undefined
  if (options.onQuestion !== undefined) {
    const onQuestion = options.onQuestion
    continued = createNativeContinuedQuestionReceiver({
      generation: state.generation,
      handles: state.handles,
      handlesBySession: state.handlesBySession,
      handleListeners: state.handleListeners,
      isClosed: () => state.closed,
      onInvalidProjection: error => {
        state.diag.error('native-client: continued Question projection was unusable', { error: safeErrorMessage(error) })
      },
      onOffer: (reservation, callId, questions) => {
        if (liveQuestionCalls.has(callId) || !continuedFencesValid(reservation)) return false
        // Own the one operation before notify. deliverContinued re-proves the
        // fences before the external callback, so reentrant close cannot start it.
        const operation = Promise.resolve()
          .then(() => deliverContinued(reservation, callId, questions, onQuestion))
          .finally(() => {
            pending -= 1
            changed()
          })
        trackClientOperation(state, operation)
        pending += 1
        changed()
        runDetached('native-client: continued Question delivery', () => operation, {
          diag: state.diag,
          sessionId: () => reservation.sessionId,
        })
        return true
      },
    })
    owned.push(() => continued?.dispose())
  }

  const waitForHandle = async (
    sessionId: string,
    session: unknown,
    signal: AbortSignal | undefined,
    captured: Generation,
  ): Promise<OwnedNativeSession> => {
    const find = (): OwnedNativeSession | undefined => [...(state.handlesBySession.get(sessionId) ?? [])]
      .find(handle => !handle.isClosed && handle.matchesSession(session))
    const current = find()
    if (current !== undefined && Object.is(captured, currentGeneration(state))) return current
    return await new Promise<OwnedNativeSession>((resolve, reject) => {
      let settled = false
      let offGeneration: (() => void) | undefined
      const cleanup = (): void => {
        state.handleListeners.delete(check)
        offGeneration?.()
        signal?.removeEventListener('abort', abort)
      }
      const settle = (handle: OwnedNativeSession | undefined): void => {
        if (settled) return
        if (state.closed || disposed) {
          settled = true
          cleanup()
          reject(nativeError('NATIVE_INTERACTION_CLOSED', 'the Native Client closed before the interaction could be attributed'))
        } else if (handle !== undefined && Object.is(captured, currentGeneration(state))) {
          settled = true
          cleanup()
          resolve(handle)
        } else if (!Object.is(captured, currentGeneration(state))) {
          settled = true
          cleanup()
          reject(nativeError('NATIVE_INTERACTION_GENERATION_STALE', 'the interaction generation was replaced'))
        }
      }
      const abort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(signal?.reason ?? new Error('native-client: interaction aborted'))
      }
      const check = (): void => settle(find())
      state.handleListeners.add(check)
      offGeneration = state.generation.subscribe(check)
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      check()
    })
  }

  owned.push(state.remote.$on('user-questions/request', async function (this: Context, request, next) {
    const sessionId = state.sessions.scopeOf(this)
    const planIntent = Array.isArray(request.questions)
      ? request.questions.find(question => question.intent?.kind === 'plan-review')?.intent
      : undefined
    const planCallId = planIntent?.kind === 'plan-review' ? planIntent.callId : undefined
    const callId = request.wait?.callId ?? planCallId
    if (sessionId === undefined || typeof callId !== 'string' || options.onQuestion === undefined) {
      if (sessionId === undefined || typeof callId !== 'string') identityGaps += 1
      changed()
      return await next()
    }
    const captured = currentGeneration(state)
    const session = state.sessions.sessionOf(this)
    if (session === undefined) {
      identityGaps += 1
      changed()
      return await next()
    }
    liveQuestionCalls.add(callId)
    pending += 1
    changed()
    try {
      const handle = await waitForHandle(sessionId, session, request.signal, captured)
      const lifetime = request.signal === undefined ? handle.lifetimeSignal() : AbortSignal.any([request.signal, handle.lifetimeSignal()])
      if (disposed || state.closed || handle.isClosed || lifetime.aborted
        || !Object.is(captured, currentGeneration(state))
        || !handle.matchesSession(state.sessions.sessionOf(this))) {
        throw nativeError('NATIVE_INTERACTION_STALE', 'the interaction answer is no longer current')
      }
      const answer = await abortable(options.onQuestion({
        sessionId,
        callId,
        timed: request.wait?.timed === true,
        questions: questionItemsOf(request.questions),
        signal: lifetime,
      }), lifetime)
      if (disposed || state.closed || handle.isClosed || lifetime.aborted
        || !Object.is(captured, currentGeneration(state))
        || !handle.matchesSession(state.sessions.sessionOf(this))) {
        throw nativeError('NATIVE_INTERACTION_STALE', 'the interaction answer is no longer current')
      }
      return { answers: officialQuestionAnswers(answer) }
    } finally {
      liveQuestionCalls.delete(callId)
      pending -= 1
      changed()
      continued?.reconcile()
    }
  }))

  owned.push(state.remote.$on('approval/request', async function (this: Context, request, next) {
    const sessionId = state.sessions.scopeOf(this)
    const callId = request.callId
    if (sessionId === undefined || typeof callId !== 'string' || options.onApproval === undefined) {
      if (sessionId === undefined || typeof callId !== 'string') identityGaps += 1
      changed()
      return await next()
    }
    const captured = currentGeneration(state)
    const session = state.sessions.sessionOf(this)
    if (session === undefined) {
      identityGaps += 1
      changed()
      return await next()
    }
    pending += 1
    changed()
    try {
      const handle = await waitForHandle(sessionId, session, request.signal, captured)
      const lifetime = request.signal === undefined ? handle.lifetimeSignal() : AbortSignal.any([request.signal, handle.lifetimeSignal()])
      if (disposed || state.closed || handle.isClosed || lifetime.aborted
        || !Object.is(captured, currentGeneration(state))
        || !handle.matchesSession(state.sessions.sessionOf(this))) {
        throw nativeError('NATIVE_INTERACTION_STALE', 'the approval answer is no longer current')
      }
      const outcome = await abortable(options.onApproval({
        sessionId,
        callId,
        toolName: request.toolName,
        ...request.reason === undefined ? {} : { reason: request.reason },
        ...request.displayReason === undefined ? {} : { displayReason: request.displayReason },
        signal: lifetime,
      }), lifetime)
      if (disposed || state.closed || handle.isClosed || lifetime.aborted
        || !Object.is(captured, currentGeneration(state))
        || !handle.matchesSession(state.sessions.sessionOf(this))) {
        throw nativeError('NATIVE_INTERACTION_STALE', 'the approval answer is no longer current')
      }
      if (outcome !== 'allowed-once' && outcome !== 'rejected' && outcome !== 'cancelled' && outcome !== 'unavailable') {
        throw new TypeError('approval answer: invalid outcome')
      }
      return outcome
    } finally {
      pending -= 1
      changed()
    }
  }))

  return {
    get pendingCount(): number { return pending },
    get identityGaps(): number { return identityGaps },
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const off of owned.splice(0)) off()
      changed()
    },
  }
}

export async function attachNativeClient(options: NativeAttachOptions): Promise<NativeClient> {
  options.signal?.throwIfAborted()
  validateNodeAndPlatform()
  const dshAnchor = validateDshAnchor(options.dshAnchor)
  const packageRoot = realpathSync(installedPackageRootFromEntry(import.meta.url))
  const profile = requireNonEmpty(options.profile, 'profile')
  validateProfileName(profile)
  if (options.expectedScopeId !== undefined) requireNonEmpty(options.expectedScopeId, 'expectedScopeId')
  if (options.expectedInstanceId !== undefined) requireNonEmpty(options.expectedInstanceId, 'expectedInstanceId')
  options.signal?.throwIfAborted()

  const releaseRealm = reserveNativeClientRealm()
  let cleanupStarted = false
  let cleanupPromise: Promise<void> | undefined
  let context: Context | undefined
  let diag: Diag | undefined
  let loaderFiber: Fiber | undefined
  let installedTransport: InstalledLocalClientTransport | undefined
  let prerequisites: MountedRemoteClientDomainPrerequisites | undefined
  let mountedDomains: MountedRemoteClientDomains | undefined
  let interactions: NativeInteractionReceivers | undefined
  let gate: StartupGate | undefined
  let state: NativeClientState | undefined

  const cleanup = (reason: Error): Promise<void> => {
    if (cleanupStarted) return cleanupPromise ?? Promise.resolve()
    cleanupStarted = true
    cleanupPromise = completeNativeClientRealm(releaseRealm, async () => {
      const errors: unknown[] = []
      if (state !== undefined) {
        state.closed = true
        state.lifetime.abort(new Error('native-client: closed'))
        state.notifyStatus()
        state.notifyHandles()
        await Promise.allSettled([...state.operations])
        for (const handle of [...state.handles]) {
          try { await handle.close() } catch (error) { errors.push(error) }
        }
      }
      for (const release of state?.statusSubscriptions ?? []) {
        try { release() } catch (error) { errors.push(error) }
      }
      try { interactions?.dispose() } catch (error) { errors.push(error) }
      try { await installedTransport?.dispose() } catch (error) { errors.push(error) }
      if (installedTransport !== undefined && state !== undefined) {
        try { state.terminalStatus = installedTransport.status() } catch (error) { errors.push(error) }
      }
      try { await prerequisites?.dispose() } catch (error) { errors.push(error) }
      try { await mountedDomains?.dispose() } catch (error) { errors.push(error) }
      gate?.cancel(reason)
      try { await loaderFiber?.dispose() } catch (error) { errors.push(error) }
      try { await context?.fiber.dispose() } catch (error) { errors.push(error) }
      diag?.dispose()
      if (errors.length > 0) {
        if (state !== undefined) state.closeFailed = true
        for (const error of errors) mergeCause(reason, error)
        ;(reason as Error & { cleanupFailed?: boolean }).cleanupFailed = true
        throw reason
      }
    })
    return cleanupPromise
  }

  try {
    const hostModules = await loadOfficialClientHost(dshAnchor)
    options.signal?.throwIfAborted()
    const dshHome = hostModules.resolveDshHome()
    const profileDir = hostModules.resolveProfileDir(profile, dshHome)
    try {
      hostModules.readProfileManifest('native-client', profileDir)
    } catch {
      throw nativeError('NATIVE_CLIENT_PROFILE_NOT_INITIALIZED', 'the official profile is not initialized')
    }
    const scope = inspectInstalledProfileScope({
      dshHome,
      profileDir,
      packageRoot,
      dshVersion: readInstalledDshVersion(dshAnchor),
    })
    if (options.expectedScopeId !== undefined && scope.scopeId !== options.expectedScopeId) {
      throw nativeError('NATIVE_CLIENT_SCOPE_MISMATCH', 'the resolved profile scope does not match expectedScopeId')
    }
    const record = readLocalRecord(scope)
    if (record === undefined) throw nativeError('NATIVE_CLIENT_HOST_UNAVAILABLE', 'the target Host is not running')
    if (inspectHostProcess(record) !== 'alive') throw nativeError('NATIVE_CLIENT_HOST_STALE', 'the target Host process is not alive')
    if (options.expectedInstanceId !== undefined && record.instanceId !== options.expectedInstanceId) {
      throw nativeError('NATIVE_CLIENT_INSTANCE_MISMATCH', 'the target Host instance does not match expectedInstanceId')
    }
    assertClientHostCompatible(record, scope)
    const host = await authenticateLocalHost(record, scope, options.signal)
    assertRecordedHostKernelIdentityCurrent(host.identity)
    options.signal?.throwIfAborted()

    const loadedProfile = hostModules.loadProfileDirectory('native-client', profileDir, dshAnchor)
    options.signal?.throwIfAborted()
    const resolution = await hostModules.createRuntimeResolution({ installAnchor: dshAnchor, profile: loadedProfile })
    options.signal?.throwIfAborted()
    context = new hostModules.Context()
    diag = createDiag({ stderrLevel: 'off' })
    const nativeDiag = diag
    const packageFiber = context.plugin(hostModules.PluginPackages as never, { resolution } as never)
    await packageFiber
    options.signal?.throwIfAborted()
    const { mountRemoteClientDomainPrerequisites } = await import('./native-client-domains.ts')
    options.signal?.throwIfAborted()
    loaderFiber = context.plugin(hostModules.Loader as never, {
      baseUrl: pathToFileURL(join(profileDir, 'package.json')).href,
    } as never)
    await loaderFiber
    options.signal?.throwIfAborted()
    const loader = context.get('loader') as OfficialLoader | undefined
    if (loader === undefined) throw new Error('native-client: official Loader did not install')
    gate = createStartupGate()
    loader.builtins['pi-tui-interaction-startup-gate'] = gate.plugin
    await loader.create({ name: 'cordis:pi-tui-interaction-startup-gate' })
    options.signal?.throwIfAborted()
    if (!gate.pending) throw new Error('native-client: interaction startup gate failed before transport install')
    const localTransport = await import('./local-transport.ts')
    options.signal?.throwIfAborted()
    installedTransport = await localTransport.installLocalTransport(context, {
      dshAnchor,
      host,
      scope,
      diag,
      signal: options.signal,
      onFatal: error => {
        if (state !== undefined) {
          state.fatalError = error
          state.notifyStatus()
        }
      },
    })
    options.signal?.throwIfAborted()
    prerequisites = await mountRemoteClientDomainPrerequisites({ context, dshAnchor })
    options.signal?.throwIfAborted()
    const nativeTransport = installedTransport
    const generationSource: RemoteConnectionGenerationSource = {
      getSnapshot: () => nativeTransport.connection.generation.getSnapshot(),
      subscribe: listener => nativeTransport.connection.generation.subscribe(listener),
    }
    const identity = projectIdentity(host.identity)
    const handles = new Set<OwnedNativeSession>()
    const handlesBySession = new Map<string, Set<OwnedNativeSession>>()
    const handleListeners = new Set<() => void>()
    const statusListeners = new Set<(result: NativeReadResult<NativeClientStatus>) => void>()
    const statusSubscriptions: Array<() => void> = []
    const notifyHandles = (): void => { for (const listener of [...handleListeners]) listener() }
    const status = (): NativeReadResult<NativeClientStatus> => {
      if (state?.closed === true) {
        if (state.closeFailed || state.terminalStatus === undefined) return closedResult()
        const current = state.terminalStatus
        return {
          kind: 'ok',
          value: {
            transport: 'closed',
            activeWrappers: current.activeWrappers,
            liveSockets: current.liveSockets,
            pendingInteractions: 0,
            interactionIdentityGaps: interactions?.identityGaps ?? 0,
            identity,
          },
        }
      }
      if (state?.fatalError !== undefined) {
        return unavailableResult('NATIVE_CLIENT_FATAL', 'The authenticated Native Client transport failed.')
      }
      const current = nativeTransport.status()
      return {
        kind: 'ok',
        value: {
          transport: current.transport,
          ...current.generationId === undefined ? {} : { generationId: current.generationId },
          activeWrappers: current.activeWrappers,
          liveSockets: current.liveSockets,
          pendingInteractions: interactions?.pendingCount ?? 0,
          interactionIdentityGaps: interactions?.identityGaps ?? 0,
          identity,
        },
      }
    }
    const notifyStatus = (): void => {
      const result = status()
      for (const listener of [...statusListeners]) {
        try { listener(result) } catch (error) { nativeDiag.error('native-client: status listener failed', { error: safeErrorMessage(error) }) }
      }
    }
    const activeState: NativeClientState = {
      sessions: prerequisites.sessions,
      remote: prerequisites.remote,
      jobs: undefined,
      transport: nativeTransport,
      uploader: createRemoteFileReceiptUploader(nativeTransport.authenticatedFetch),
      generation: generationSource,
      initialGeneration: undefined,
      identity,
      diag: nativeDiag,
      handles,
      handlesBySession,
      handleListeners,
      statusListeners,
      statusSubscriptions,
      lifetime: new AbortController(),
      operations: new Set(),
      closed: false,
      closeFailed: false,
      fatalError: undefined,
      notifyStatus,
      notifyHandles,
    }
    state = activeState
    interactions = createNativeInteractionReceivers(activeState, options)
    const typert = context.get('typert') as unknown as { readonly contexts?: { getClient(id: string): unknown } } | undefined
    const agentResolver = typert?.contexts?.getClient('agent')
    if (!gate.pending || agentResolver === undefined) {
      throw new Error('native-client: Session Agent resolver was not ready before interaction gate release')
    }
    statusSubscriptions.push((nativeTransport.connection.state as unknown as { subscribe(listener: () => void): () => void }).subscribe(notifyStatus))
    statusSubscriptions.push(nativeTransport.connection.generation.subscribe(notifyStatus))
    gate.release()
    await localTransport.awaitLocalTransportReady(nativeTransport, { signal: options.signal })
    mountedDomains = await prerequisites.complete({ signal: options.signal })
    prerequisites = undefined
    activeState.jobs = mountedDomains.jobs
    activeState.carrierError = mountedDomains.workspaceStream.carrierError
    activeState.initialGeneration = mountedDomains.initialGeneration
    options.signal?.throwIfAborted()
    if (!isInitialGenerationCurrent(activeState)) {
      throw nativeError('NATIVE_GENERATION_STALE', 'the first authenticated Connection generation was replaced before the Native Client was published')
    }
    const client: NativeClient = {
      status,
      subscribeStatus: listener => {
        if (activeState.closed) {
          try { listener(status()) } catch (error) { nativeDiag.error('native-client: status listener failed', { error: safeErrorMessage(error) }) }
          return () => {}
        }
        statusListeners.add(listener)
        try { listener(status()) } catch (error) { nativeDiag.error('native-client: status listener failed', { error: safeErrorMessage(error) }) }
        let active = true
        return () => {
          if (!active) return
          active = false
          statusListeners.delete(listener)
        }
      },
      listSessions: options => trackClientOperation(activeState, (async () => {
        const admission = admitRootRead(activeState, options?.signal)
        if ('kind' in admission) return admission
        try {
          const outcome = await awaitRootRead(
            admission,
            () => activeState.remote.session.list({}, admission.signal),
          )
          return finalizeRootRead(activeState, admission, rootReadCandidate(outcome, value => value.items.map(sessionSummaryOf)))
        } finally {
          admission.release()
        }
      })()),
      searchSessions: (query, options) => trackClientOperation(activeState, readRootSessionSearch(activeState, query, options?.signal)),
      readSessionInfo: (sessionId, options) => trackClientOperation(activeState, readRootSessionInfo(activeState, sessionId, options?.signal)),
      readSessionState: (sessionId, options) => trackClientOperation(activeState, readRootSessionState(activeState, sessionId, options?.signal)),
      waitSession: (sessionId, options) => trackClientOperation(activeState, readRootSessionWait(activeState, sessionId, options)),
      listWorkspaces: () => trackClientOperation(activeState, readNativeWorkspaceBaseline({
        follow: signal => activeState.remote.workspace.follow(signal),
        generation: activeState.generation,
        lifetime: activeState.lifetime.signal,
        isClosed: () => activeState.closed,
      }, error => readFailure(error, false))),
      readSession: (sessionId, options) => trackClientOperation(activeState, readRootHistory(activeState, sessionId, options)),
      resolvePrompt: (sessionId, requestId, options) => trackClientOperation(
        activeState,
        resolveRootPrompt(activeState, sessionId, requestId, options),
      ),
      createWorkspace: path => trackClientOperation(activeState, (async () => {
        requireNonEmpty(path, 'path')
        if (!isAbsolute(path)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'workspace path must be absolute')
        if (activeState.closed) return closedResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        return await settleWrite(
          () => abortable(activeState.remote.workspace.create({ path }), activeState.lifetime.signal),
          'committed',
          value => ({
            workspace: {
              workspaceId: value.workspace.workspaceId,
              path: value.workspace.path,
              title: value.workspace.title,
            },
            created: value.created,
          }),
          classifyCreateWriteFailure,
        )
      })()),
      createSession: input => trackClientOperation(activeState, (async () => {
        if (activeState.closed) return closedResult()
        if (input?.workspaceId !== undefined) requireNonEmpty(input.workspaceId, 'workspaceId')
        if (input?.agentPreset !== undefined) requireNonEmpty(input.agentPreset, 'agentPreset')
        const requestedSessionId = input?.sessionId === undefined ? `session-${randomUUID()}` : requireNonEmpty(input.sessionId, 'sessionId')
        if (currentGeneration(activeState) === undefined) {
          return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        }
        try {
          const sessionId = await abortable(activeState.sessions.create({
            ...input?.workspaceId === undefined ? {} : { workspaceId: input.workspaceId as WorkspaceId },
            sessionId: requestedSessionId as SessionId,
            ...input?.agentPreset === undefined ? {} : { agentPreset: input.agentPreset },
          }), activeState.lifetime.signal)
          if (sessionId === '') return unknownResult({ code: 'NATIVE_INVALID_RESPONSE', message: 'The official Session create returned an empty identity.' }, { requestedSessionId })
          return { kind: 'committed', value: { sessionId } }
        } catch (error) {
          const officialError = sessionCreateRpcErrorOf(error)
          const published = publishedSessionIdOfCreateError(officialError)
          if (published !== undefined) {
            return {
              kind: 'published-with-error',
              sessionId: published,
              code: 'session/workspace-attach-failed',
              message: 'The Session was published but its workspace attachment failed.',
              requestedSessionId,
            }
          }
          const code = remoteFailureCode(officialError)
          // The official create entry runs its target-shape guard and Workspace
          // lookup before creating anything. Only those two facts (plus the
          // pinned pre-invocation Gateway set) prove that no Session was made;
          // every other domain code can follow a real publication.
          if (code !== undefined && (code === 'workspace/not-found' || GATEWAY_PRE_INVOCATION_CODES.has(code))) {
            return rejectedResult({ code, message: 'The official Session create refused the request.' })
          }
          return unknownResult(
            { code: code ?? 'NATIVE_SESSION_CREATE_UNKNOWN', message: 'The Session create outcome could not be determined.' },
            { requestedSessionId },
          )
        }
      })()),
      openSession: sessionId => trackClientOperation(activeState, (async () => {
        requireNonEmpty(sessionId, 'sessionId')
        if (activeState.closed) return closedResult()
        if (!isInitialGenerationCurrent(activeState)) return staleResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        const reference = activeState.sessions.retain(sessionId as SessionId, {
          source: 'controllerOperation',
          signal: activeState.lifetime.signal,
        })
        try {
          await abortable(reference.ready, activeState.lifetime.signal)
          const binding = reference.binding
          const snapshot = binding.session.getSnapshot()
          if (activeState.closed) {
            reference.release()
            return closedResult()
          }
          if (!Object.is(captured, currentGeneration(activeState)) || !isInitialGenerationCurrent(activeState)) {
            reference.release()
            return staleResult()
          }
          if (activeState.sessions.binding(sessionId as SessionId) !== binding) {
            reference.release()
            return { kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' }
          }
          if (snapshot.openState !== 'open') {
            reference.release()
            return unavailableResult('NATIVE_SESSION_OPEN_FAILED', 'The official Session history open did not complete.')
          }
          const historyAddress = snapshot.subagent === null
            ? ordinaryAddress(sessionId)
            : knownSubagentAddress(snapshot.subagent.address)
          const handle = new OwnedNativeSession(activeState, reference, binding, historyAddress)
          activeState.handles.add(handle)
          const siblings = activeState.handlesBySession.get(sessionId) ?? new Set<OwnedNativeSession>()
          siblings.add(handle)
          activeState.handlesBySession.set(sessionId, siblings)
          activeState.notifyHandles()
          if (activeState.closed || handle.isClosed
            || !Object.is(captured, currentGeneration(activeState))
            || !isInitialGenerationCurrent(activeState)
            || activeState.sessions.binding(sessionId as SessionId) !== binding) {
            await handle.close()
            return activeState.closed ? closedResult() : staleResult()
          }
          return { kind: 'ok', value: handle }
        } catch (error) {
          reference.release()
          if (activeState.closed) return closedResult()
          if (!isInitialGenerationCurrent(activeState)) return staleResult()
          return unknownResult(
            failureOf(error, 'NATIVE_SESSION_OPEN_UNKNOWN', 'The Session open outcome could not be determined.', false),
            { requestedSessionId: sessionId },
          )
        }
      })()),
      readConfiguration: (sessionId, options) => trackClientOperation(activeState, readRootConfiguration(activeState, sessionId, options?.signal)),
      readSessionPolicy: (sessionId, options) => trackClientOperation(activeState, readRootSessionPolicy(activeState, sessionId, options?.signal)),
      modelCatalog: () => trackClientOperation(activeState, (async () => {
        if (activeState.closed) return closedResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        const result = await settleRead(
          () => abortable(activeState.remote.session.modelCatalog(), activeState.lifetime.signal),
          captured,
          activeState.generation,
          modelCatalogOf,
        )
        if (activeState.closed) return closedResult()
        if (!Object.is(captured, currentGeneration(activeState))) return staleResult()
        return result
      })()),
      listPresets: () => trackClientOperation(activeState, (async () => {
        if (activeState.closed) return closedResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        const result = await settleRead(
          () => abortable(activeState.remote.agentPresets.list(), activeState.lifetime.signal),
          captured,
          activeState.generation,
          presetRosterOf,
        )
        if (activeState.closed) return closedResult()
        if (!Object.is(captured, currentGeneration(activeState))) return staleResult()
        return result
      })()),
      permissionCatalog: () => trackClientOperation(activeState, (async () => {
        if (activeState.closed) return closedResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        const result = await settleRead(
          () => abortable(activeState.remote.permissionPresets.catalog(), activeState.lifetime.signal),
          captured,
          activeState.generation,
          permissionCatalogOf,
        )
        if (activeState.closed) return closedResult()
        if (!Object.is(captured, currentGeneration(activeState))) return staleResult()
        return result
      })()),
      close: () => {
        if (activeState.closePromise !== undefined) return activeState.closePromise
        let settle!: () => void
        let fail!: (error: unknown) => void
        activeState.closePromise = new Promise<void>((resolve, reject) => {
          settle = resolve
          fail = reject
        })
        activeState.closed = true
        runOwned('native-client: Client close', async () => {
          await cleanup(new Error('native-client: closed'))
        }, {
          diag: activeState.diag,
          onResult: () => settle(),
          onError: error => fail(error),
        })
        activeState.notifyStatus()
        return activeState.closePromise
      },
    }
    return client
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    try {
      await cleanup(failure)
    } catch (cleanupError) {
      if (!cleanupStarted) releaseRealm()
      throw cleanupError
    }
    throw error
  }
}
