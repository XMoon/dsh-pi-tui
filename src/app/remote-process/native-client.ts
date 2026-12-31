import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, posix, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { IJobs } from '@deepseek-ai/dsh-api-job-controller/client'
import type { JobFollowFrame, JobListFrame } from '@deepseek-ai/dsh-api-job-controller/types'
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
  SessionWaitValue,
  SessionWireHeader,
  SkillEntry,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { CommandDescriptor, CommandExecution, CommandSubmitAttachment } from '@deepseek-ai/dsh-commands/types'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/types'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'

import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { MountedRemoteClientDomains, MountedRemoteClientDomainPrerequisites } from '../remote/client-runtime.ts'
import type { InstalledLocalClientTransport, LocalClientTransport } from './local-transport.ts'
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
import { readKernelProcess } from '../../runtime/native-process/identity.ts'
import {
  assertClientHostCompatible,
  assertRecordedHostKernelIdentityCurrent,
  authenticateLocalHost,
  inspectHostProcess,
  readLocalRecord,
} from './local-discovery.ts'
import {
  installedPackageFromEntry,
  inspectInstalledProfileScope,
  LocalScopeError,
} from './local-scope.ts'
import {
  canonicalRemoteBaseUrl,
  logoutRemoteCredential,
} from './remote-credential-store.ts'
import {
  authenticateRemoteClient,
  RemoteLoginCancelledError,
  type NativeRemoteAuthSession,
  type RemoteAuthSession,
  type RemoteRenewalController,
} from './remote-auth.ts'
import type {
  LocalRemoteHostIdentityV2,
  LocalRemoteHostPlatform,
} from './local-remote-host-route.ts'
import {
  createNativeContinuedQuestionReceiver,
  type NativeContinuedDeliveryReservation,
  type NativeContinuedQuestionReceiver,
} from './native-client-continued.ts'
import {
  createNativeLiveInteractions,
  createNativeLiveInteractionWire,
  officialQuestionAnswers,
  type NativeInteractionMode,
  type NativeInteractionRef,
  type NativeInteractionRespondResult,
  type NativeLiveApprovalDecision,
  type NativeLiveInteractionWire,
  type NativeLiveInteractions,
  type NativeLiveInteractionView,
  type NativeObservedInteractionsSnapshot,
  type NativeReadPendingInteractionsOptions,
  type NativeRespondInteractionOptions,
} from './native-client-interactions.ts'
import { abortable } from './native-client-operations.ts'
import { executeNativeForkSession } from './native-client-fork.ts'
import type { NativeForkResult, NativeForkSessionOptions } from './native-client-fork.ts'
import { executeNativeSessionSearch } from './native-client-search.ts'
import { promptResolutionOf } from './native-client-prompt.ts'
import { completeNativeClientRealm, reserveNativeClientRealm } from './native-client-realm.ts'
import {
  checkNativeWorkspaceEnvironmentResources,
  nativeSessionIdListOf,
  readNativeWorkspaceBaseline,
  updateNativeWorkspaceEnvironment,
  workspaceCreateResultOf,
} from './native-client-workspace.ts'
import {
  listRootFiles,
  type NativeFileDirectoryListing,
  type NativeFileListInput,
  type NativeFileListReadDeps,
} from './native-client-files.ts'
import {
  createRootSchedule,
  editRootSchedule,
  readRootSchedule,
  readRootScheduleCatalog,
  readRootScheduleDeliveryLimits,
  readRootScheduleHistory,
  readRootScheduleList,
  runRootSchedule,
  type NativeScheduleDeps,
  type NativeScheduleRemoteNamespace,
} from './native-client-schedule.ts'
import type {
  NativeScheduleCatalogEntry,
  NativeScheduleCreateInput,
  NativeScheduleCreateResult,
  NativeScheduleDeliveryLimits,
  NativeScheduleEditInput,
  NativeScheduleEditResult,
  NativeScheduleHistoryInput,
  NativeScheduleHistoryPage,
  NativeScheduleListInput,
  NativeScheduleListResult,
  NativeScheduleRunResult,
} from './native-client-schedule.ts'
import {
  listMcpServers as listNativeMcpServers,
  probeMcpServer as probeNativeMcpServer,
  restartMcpServer as restartNativeMcpServer,
  type NativeMcpProbeDeps,
  type NativeMcpProbeResult,
  type NativeMcpRestartResult,
  type NativeMcpServerView,
  type NativeMcpSource,
} from './native-client-mcp.ts'
import { projectSubagentModelSelection } from '../../runtime/subagent-settings.ts'
import { publishedSessionIdOfCreateError } from './session-create-facts.ts'
import {
  nativeContributionOpenFailure,
  nativePromptWriteFailure,
  nativeWriteFailure,
  executeNativeResumeQueue,
} from './native-client-write-result.ts'
import {
  NATIVE_PROJECTION_KEYS,
  inboxOf,
  localizedTextOf,
  nativeJsonValueOf,
  nativeSessionSnapshotOf,
  nullableStringOf,
  optionalString,
  planOf,
  projectNativeSessionWindow,
  projectionsCurrent,
  questionItemOf,
  recordOf,
  sessionEventOf,
  userQuestionsOf,
  type NativeProjectionSample,
  type NativeSessionWindowProjection,
} from './native-client-window.ts'
import {
  prepareNativeSubagentActivity,
  settleNativeSubagentActivity,
  type NativeSubagentActivityDeps,
  type PreparedNativeSubagentActivity,
} from './native-client-subagents.ts'
import {
  MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES,
  parseNativeContributionFrame,
  parseNativeScopedMcpServers,
  type NativeContributionFrame,
  type NativeContributionRefusalCode,
} from '../../runtime/remote/pi-tui-native-contributions-contract.ts'
import type { NativeScopedMcpServer } from '../../runtime/remote/pi-tui-native-contributions-types.ts'

export type { NativeScopedMcpEntry, NativeScopedMcpServer } from '../../runtime/remote/pi-tui-native-contributions-types.ts'
export type { NativeForkResult, NativeForkSessionOptions, NativeForkSessionValue } from './native-client-fork.ts'
export type {
  NativeFileDirectoryEntry,
  NativeFileDirectoryListing,
  NativeFileListInput,
} from './native-client-files.ts'
export type {
  NativeScheduleAtInput,
  NativeScheduleCatalogEntry,
  NativeScheduleCronInput,
  NativeScheduleCreateInput,
  NativeScheduleCreateResult,
  NativeScheduleDailyInput,
  NativeScheduleDeliveryLimits,
  NativeScheduleDeliveryReceipt,
  NativeScheduleDeliveryRecord,
  NativeScheduleDeliveryRetentionBounds,
  NativeScheduleEditInput,
  NativeScheduleEditResult,
  NativeScheduleHistoryInput,
  NativeScheduleHistoryPage,
  NativeScheduleListInput,
  NativeScheduleListResult,
  NativeScheduleLocalAtInput,
  NativeSchedulePatch,
  NativeScheduleRecord,
  NativeScheduleRunResult,
  NativeScheduleSessionCreateSpec,
  NativeScheduleTarget,
  NativeScheduleTargetRequest,
  NativeScheduleTiming,
  NativeScheduleWeeklyInput,
} from './native-client-schedule.ts'
export type {
  NativeMcpAuthorizationReason,
  NativeMcpCloseResult,
  NativeMcpProbeFailure,
  NativeMcpProbeResult,
  NativeMcpProbeSuccess,
  NativeMcpRestartResult,
  NativeMcpServerStatus,
  NativeMcpServerView,
} from './native-client-mcp.ts'
export type {
  NativeInteractionMode,
  NativeInteractionRef,
  NativeInteractionRespondResult,
  NativeLiveApprovalDecision,
  NativeObservedApproval,
  NativeObservedInteraction,
  NativeObservedInteractionsSnapshot,
  NativeObservedQuestion,
  NativeReadPendingInteractionsOptions,
  NativeRespondInteractionOptions,
} from './native-client-interactions.ts'

type SessionId = SessionReference['sessionId']
type WorkspaceId = NonNullable<NonNullable<Parameters<ISessions['create']>[0]>['workspaceId']>

export const NATIVE_CLIENT_API_VERSION = 2 as const

const NATIVE_PACKAGE_NAME = '@xmoon76/dsh-pi-tui'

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
  | NativeUnsupportedFailure
  | NativeUnavailableFailure
  | NativeStaleFailure
  | NativeClosedFailure
  | NativeUnknownRequestedFailure

/**
 * One explicit scoped-contribution request for ONE owned Session open.
 * Undefined/empty values request no contribution. The Host remains the
 * authority for the complete MCP declaration; the Client only captures the
 * public shape synchronously.
 */
export interface NativeOpenSessionOptions {
  /** One ordinary literal SystemPrompt append; preserves the exact bytes. */
  readonly systemPromptAppend?: string
  /** One exact-Agent scoped MCP server set (stdio or Streamable HTTP). */
  readonly mcpServers?: readonly NativeScopedMcpServer[]
}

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
  | (NativePromptFailure & { readonly requestId?: string })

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
  | NativePromptFailure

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
  | { readonly platform: 'win32'; readonly pid: number; readonly ownerSid: string; readonly creationFiletime: string }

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
  /**
   * Interaction delivery mode for this Native Client root. The default
   * `'callbacks'` mode keeps the existing onQuestion/onApproval receiver.
   * `'live-query'` mounts the query/respond receiver instead and is mutually
   * exclusive with onQuestion/onApproval.
   */
  readonly interactionMode?: NativeInteractionMode
  readonly onQuestion?: (request: NativeQuestionRequest) => Promise<NativeQuestionAnswer>
  readonly onApproval?: (request: NativeApprovalRequest) => Promise<NativeApprovalOutcome>
}

export interface NativeClientStatus {
  readonly transport: 'connecting' | 'connected' | 'disconnected' | 'closed'
  readonly generationId?: number
  readonly sessionAccess: 'current' | 'expired' | 'closed'
  readonly pendingInteractions: number
  readonly identity: NativeHostIdentity
}

/** The typed public identity of one authenticated Remote Host (no local kernel facts). */
export interface NativeRemoteHostIdentity {
  readonly kind: 'remote'
  readonly scopeId: string
  readonly instanceId: string
  readonly protocol: string
  readonly dshVersion: string
  readonly bundleVersion: string
  readonly buildId: string
  readonly hostPlatform: 'linux' | 'darwin' | 'win32'
}

/** Additive Remote attach options: the same headless root plus one canonical URL. */
export interface NativeRemoteAttachOptions extends NativeAttachOptions {
  readonly baseUrl: string
}

/** The Remote root status keeps every local status field and swaps only identity. */
export type NativeRemoteClientStatus = Omit<NativeClientStatus, 'identity'> & {
  readonly identity: NativeRemoteHostIdentity
}

/** The additive Remote root replaces only its typed status entry points. */
export type NativeRemoteClient = Omit<NativeClient, 'status' | 'subscribeStatus'> & {
  status(): NativeReadResult<NativeRemoteClientStatus>
  subscribeStatus(listener: (result: NativeReadResult<NativeRemoteClientStatus>) => void): () => void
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
  readonly origin?: 'subagent' | 'side' | 'rewind'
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
  | { readonly kind: 'baseline' }
  | { readonly kind: 'state' }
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
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** One bounded official Session content-search result. */
export type NativeSessionSearchArchived = 'exclude' | 'include' | 'only'
export type NativeSessionSearchProgressState = 'indexing' | 'settled' | 'failed'

export interface NativeSessionSearchOptions extends NativeReadOptions {
  /** Which archived Sessions to include; defaults to `'include'` for Native API 2 backward compatibility. */
  readonly archived?: NativeSessionSearchArchived
  /** Request the larger official bounded result window after an initial page. */
  readonly expanded?: boolean
  /** Previously returned Session ids to skip when fetching another bounded page. */
  readonly seen?: readonly string[]
  /** Follow an existing query without starting a new discovery sweep. */
  readonly continuation?: boolean
}

export interface NativeSessionSearchResult {
  readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
  readonly hasMore: boolean
  readonly available: boolean
  readonly complete: boolean
  readonly progressState?: NativeSessionSearchProgressState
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

/** The official projection values only while their read is current. */
export type NativeSessionProjections =
  | {
    readonly state: 'current'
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
  | { readonly state: 'unavailable'; readonly reason: 'idle' | 'loading' | 'migration-required' }
  | { readonly state: 'unavailable'; readonly reason: 'error'; readonly error: NativeFailure }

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
  readonly historyWasPartial: boolean
  readonly blank: boolean
  readonly lastAgentError: string | null
  readonly awaitingFirstTurn: boolean
  readonly projections: NativeSessionProjections
}

export interface NativeSessionView {
  readonly sessionId: string
  readonly snapshot: NativeSessionSnapshot
  readonly window: NativeSessionHistoryWindow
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
  /**
   * Synchronous observation of the official request id after the submission is
   * minted and before the business prompt is dispatched. Not an acceptance ACK.
   */
  readonly onRequestId?: (requestId: string) => void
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

/** One ordered command attachment: the existing image or file part shape only. */
export type NativeCommandAttachment = Exclude<NativePromptPart, { readonly type: 'text' }>

export interface NativeCommandInput {
  /** The complete slash-command line; the Client neither trims nor parses it. */
  readonly line: string
  readonly attachments?: readonly NativeCommandAttachment[]
  readonly signal?: AbortSignal
}

/**
 * The truthful settlement of one command invocation. `completed` carries the
 * official returned execution; `not-matched` proves the official owner resolved
 * no command; the failure arms mirror the actual pre-invocation refusal and
 * post-dispatch unknown boundaries. No `committed`/`accepted` wrapper exists.
 */
export type NativeCommandOutcome =
  | { readonly kind: 'not-matched' }
  | ({ readonly kind: 'completed' } & NativeCommandExecution)
  | NativeMutationFailure
  | NativeNotDispatchedFailure

/** The settlement arms a typed caller consumes; caller cancellation stays public-only. */
type NativeCommandExecutionResult = Exclude<NativeCommandOutcome, NativeNotDispatchedFailure>

/** One directory resource belonging to a Host Workspace environment. */
export interface NativeWorkspaceEnvironmentResource {
  readonly kind: 'dir'
  readonly path: string
}

/** One saved Host Workspace environment snapshot. */
export interface NativeWorkspaceEnvironment {
  readonly environmentId: string
  /** Complete resource list in Host order; the first entry is the main directory. */
  readonly resources: readonly NativeWorkspaceEnvironmentResource[]
}

/** One passive availability check over candidate Host environment resources. */
export interface NativeWorkspaceEnvironmentCheckResult {
  /** Unavailable resources in the order they were supplied. */
  readonly unavailable: readonly NativeWorkspaceEnvironmentResource[]
}

export interface NativeWorkspace {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  /** Official default environment id when supplied by the Host. */
  readonly environmentId?: string
}

export interface NativeWorkspaceSummary extends NativeWorkspace {
  readonly sessionIds: readonly string[]
  /** Additional directory paths beyond the main `path`, in Host order, when supplied by the Host baseline. */
  readonly additionalPaths?: readonly string[]
}

export interface NativeWorkspaceCreateResult {
  readonly workspace: NativeWorkspace
  readonly created: boolean
}

/** One official Workspace-registry baseline, including the global archive/pin sets. */
export interface NativeWorkspaceRoster {
  readonly items: readonly NativeWorkspaceSummary[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
}

/** The complete registry-global archive set returned by one archive/unarchive. */
export interface NativeSessionArchiveResult {
  readonly archivedSessionIds: readonly string[]
}

/** One exact child LLM route authorized by the official settings policy. */
export interface NativeSubagentAllowedModelRoute {
  readonly provider: string
  readonly model: string
}

/** One detached typed subagent model-selection value. */
export interface NativeSubagentModelSelection {
  readonly enabled: boolean
  readonly allowedModels: readonly NativeSubagentAllowedModelRoute[]
}

/**
 * Module-private brand of the original read capture. It is never exported as a
 * value: a caller can only obtain a capture from `readSubagentModelSettings`.
 */
const nativeSettingsExpectedBrand: unique symbol = Symbol('native-client.settings-expected')

/** Opaque writer provenance for one original Host settings read. */
export interface NativeSubagentModelSettingsExpected {
  readonly [nativeSettingsExpectedBrand]: true
}

/**
 * One current typed subagent model-selection read. `revision` is display and
 * diagnostic only; only `expected` proves the writer's original-read
 * provenance.
 */
export interface NativeSubagentModelSettings {
  readonly effective: NativeSubagentModelSelection
  readonly inherited: NativeSubagentModelSelection
  readonly writable: boolean
  readonly revision: number
  readonly expected: NativeSubagentModelSettingsExpected
}

/** One two-field CAS write that keeps its original read capture. */
export interface NativeSubagentModelSettingsInput extends NativeSubagentModelSelection {
  readonly expected: NativeSubagentModelSettingsExpected
}

/**
 * The settings write result keeps the official ACK, the fresh same-authority
 * confirmation and every unproven outcome distinct.
 */
export type NativeSubagentModelSettingsMutationResult =
  | { readonly kind: 'confirmed'; readonly value: NativeSubagentModelSettings }
  | ({ readonly kind: 'accepted-unverified' } & NativeFailure)
  | NativeMutationFailure

export interface NativeFileReadInput {
  /** Non-local execution host identifier; omit for the local filesystem. */
  readonly hostId?: string
  /** Absolute Host file path, or relative to `baseFile` when supplied. */
  readonly path: string
  /** Absolute Host base file; a relative `path` resolves from its directory. */
  readonly baseFile?: string
  readonly range?: { readonly offset?: number; readonly length?: number }
  readonly signal?: AbortSignal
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

/** One chunk of a job's retained output ring at its absolute UTF-8 byte offset. */
export interface NativeJobChunk {
  readonly at: number
  readonly text: string
  readonly channel?: 'stdout' | 'stderr' | 'log'
  readonly gapBefore?: true
}

/** One frame of the non-consuming single-generation job observation stream. */
export type NativeJobFollowFrame =
  | {
    readonly type: 'opened'
    readonly job: NativeJob & { readonly output: { readonly earliest: number; readonly total: number } }
    readonly from: number
  }
  | {
    readonly type: 'output'
    readonly chunks: readonly NativeJobChunk[]
    readonly next: number
    readonly lossy?: true
  }
  | {
    readonly type: 'status'
    readonly job: NativeJob & { readonly output: { readonly earliest: number; readonly total: number } }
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
  resumeQueue(): Promise<NativeAdmissionResult<undefined>>
  rename(title: string): Promise<NativeMutationResult<{ readonly title: string; readonly seq: number }>>
  selectModel(input: Omit<NativeModelSelection, 'reasoningEffort'> & { readonly reasoningEffort?: string }): Promise<NativeMutationResult<NativeModelSelection>>
  selectPreset(presetId: string): Promise<NativeMutationResult<string>>
  selectPermissionPreset(presetId: string): Promise<NativeConfigurationMutationResult<NativePermissionSelection>>
  selectPlanMode(active: boolean): Promise<NativeConfigurationMutationResult<NativePlanProjection>>
  commands(): Promise<NativeReadResult<readonly NativeCommandDescriptor[]>>
  skills(): Promise<NativeReadResult<readonly NativeSkillDescriptor[]>>
  command(input: NativeCommandInput): Promise<NativeCommandOutcome>
  observeSubagents(listener: (result: NativeReadResult<NativeSubagentSnapshot>) => void): () => void
  readPendingInteractions(
    options?: NativeReadPendingInteractionsOptions,
  ): Promise<NativeCancellableReadResult<NativeObservedInteractionsSnapshot>>
  answerQuestion(
    ref: NativeInteractionRef,
    answer: NativeQuestionAnswer,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult>
  respondApproval(
    ref: NativeInteractionRef,
    decision: NativeLiveApprovalDecision,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult>
  close(): Promise<void>
}

export interface NativeClient {
  status(): NativeReadResult<NativeClientStatus>
  subscribeStatus(listener: (result: NativeReadResult<NativeClientStatus>) => void): () => void
  listSessions(options?: NativeReadOptions): Promise<NativeCancellableReadResult<readonly NativeSessionSummary[]>>
  searchSessions(
    query: string,
    options?: NativeSessionSearchOptions,
  ): Promise<NativeCancellableReadResult<NativeSessionSearchResult>>
  readSessionInfo(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionInfo>>
  readSessionState(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionState>>
  waitSession(sessionId: string, options?: NativeWaitOptions): Promise<NativeCancellableReadResult<NativeSessionWaitResult>>
  listWorkspaces(): Promise<NativeReadResult<NativeWorkspaceRoster>>
  readSession(sessionId: string, options?: NativeRootHistoryOptions): Promise<NativeCancellableReadResult<NativeHistoryPage>>
  readFile(sessionId: string, input: NativeFileReadInput): Promise<NativeCancellableReadResult<NativeFileBytes>>
  listFiles(sessionId: string, input: NativeFileListInput): Promise<NativeCancellableReadResult<NativeFileDirectoryListing>>
  readScheduleDeliveryLimits(options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeScheduleDeliveryLimits>>
  scheduleCatalog(options?: NativeReadOptions): Promise<NativeCancellableReadResult<readonly NativeScheduleCatalogEntry[]>>
  listSchedules(input?: NativeScheduleListInput): Promise<NativeCancellableReadResult<NativeScheduleListResult>>
  readSchedule(scheduleId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeScheduleCatalogEntry>>
  readScheduleHistory(
    scheduleId: string,
    input: NativeScheduleHistoryInput,
  ): Promise<NativeCancellableReadResult<NativeScheduleHistoryPage>>
  createSchedule(input: NativeScheduleCreateInput): Promise<NativeScheduleCreateResult>
  editSchedule(scheduleId: string, input: NativeScheduleEditInput): Promise<NativeScheduleEditResult>
  runSchedule(scheduleId: string, options?: NativeReadOptions): Promise<NativeScheduleRunResult>
  listMcpServers(options?: NativeReadOptions): Promise<NativeCancellableReadResult<readonly NativeMcpServerView[]>>
  probeMcpServer(name: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeMcpProbeResult>>
  restartMcpServer(name: string, options?: NativeReadOptions): Promise<NativeMcpRestartResult>
  readAttachment(
    sessionId: string,
    attachment: NativeImageAttachmentRef,
    options?: { readonly signal?: AbortSignal },
  ): Promise<NativeCancellableReadResult<NativeStoredImage>>
  observeJobs(
    sessionId: string,
    listener: (result: NativeReadResult<readonly NativeJob[]>) => void,
  ): () => void
  followJob(
    sessionId: string,
    jobId: string,
    options?: { readonly from?: number; readonly signal?: AbortSignal },
  ): AsyncIterable<NativeCancellableReadResult<NativeJobFollowFrame>>
  stopJob(
    sessionId: string,
    jobId: string,
  ): Promise<NativeAdmissionResult<{ readonly outcome: 'requested' | 'already-finished' }>>
  resolvePrompt(
    sessionId: string,
    requestId: string,
    options?: NativePromptResolutionOptions,
  ): Promise<NativePromptResolutionResult>
  createWorkspace(path: string): Promise<NativeMutationResult<NativeWorkspaceCreateResult>>
  updateWorkspaceEnvironment(
    environmentId: string,
    resources: readonly NativeWorkspaceEnvironmentResource[],
  ): Promise<NativeMutationResult<NativeWorkspaceEnvironment>>
  checkWorkspaceEnvironmentResources(
    resources: readonly NativeWorkspaceEnvironmentResource[],
    options?: NativeReadOptions,
  ): Promise<NativeCancellableReadResult<NativeWorkspaceEnvironmentCheckResult>>
  createSession(input?: {
    readonly workspaceId?: string
    readonly cwd?: string
    readonly sessionId?: string
    readonly agentPreset?: string
  }): Promise<NativeCreateResult>
  forkSession(
    sourceSessionId: string,
    options?: NativeForkSessionOptions,
  ): Promise<NativeForkResult>
  setSessionArchived(sessionId: string, archived: boolean): Promise<NativeMutationResult<NativeSessionArchiveResult>>
  readSubagentModelSettings(options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSubagentModelSettings>>
  setSubagentModelSettings(input: NativeSubagentModelSettingsInput): Promise<NativeSubagentModelSettingsMutationResult>
  openSession(sessionId: string, options?: NativeOpenSessionOptions): Promise<NativeOpenResult>
  readConfiguration(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionConfiguration>>
  readSessionPolicy(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionPolicyRead>>
  modelCatalog(): Promise<NativeReadResult<NativeModelCatalog>>
  listPresets(): Promise<NativeReadResult<NativePresetRoster>>
  permissionCatalog(): Promise<NativeReadResult<NativePermissionCatalog>>
  close(): Promise<void>
}

type NativeRemote = MountedRemoteClientDomains['remote']
type Generation = object | undefined
type NativeIdentity = NativeHostIdentity | NativeRemoteHostIdentity
type NativeHostPlatform = LocalRemoteHostPlatform
type NativeClientStatusShape<I extends NativeIdentity> = Omit<NativeClientStatus, 'identity'> & {
  readonly identity: I
}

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
  dispose(): void
}

interface NativeClientState {
  readonly sessions: ISessions
  readonly remote: NativeRemote
  jobs: IJobs | undefined
  readonly mode: 'local' | 'remote'
  readonly hostPlatform: NativeHostPlatform
  interactionMode: NativeInteractionMode
  liveInteractions: NativeLiveInteractions | undefined
  readonly liveEventsWire?: NativeLiveInteractionWire
  readonly transport: LocalClientTransport
  readonly uploader: RemoteFileReceiptUploader
  readonly generation: RemoteConnectionGenerationSource
  initialGeneration: Generation
  carrierError?: new (message: string, options?: ErrorOptions) => Error
  readonly identity: NativeIdentity
  readonly diag: Diag
  readonly handles: Set<OwnedNativeSession>
  readonly handlesBySession: Map<string, Set<OwnedNativeSession>>
  readonly handleListeners: Set<() => void>
  readonly lifetime: AbortController
  readonly operations: Set<Promise<unknown>>
  /** Current root-owned long-lived resource stream releases, joined by root close. */
  readonly rootStreamReleases: Set<() => Promise<void>>
  closed: boolean
  closePromise?: Promise<void>
  /** Proven only by a fully successful Client-owned cleanup settlement. */
  closeCompleted: boolean
  fatalError: unknown
  notifyStatus(): void
  notifyHandles(): void
}

function nativeError(code: string, message: string, cause?: unknown): Error {
  return Object.assign(
    new Error(`native-client: ${message}`, cause === undefined ? undefined : { cause }),
    { code },
  )
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw nativeError('NATIVE_CLIENT_INVALID_INPUT', `${label} is required`)
  return value
}

/** A fixed command attachment descriptor captured before the first await. */
type CapturedCommandAttachment =
  | {
    readonly type: 'image'
    readonly mediaType: NativeImageAttachmentRef['mediaType']
    readonly name?: string
    readonly bytes: Uint8Array
  }
  | {
    readonly type: 'file'
    readonly name: string
    readonly bytes: Uint8Array
  }

/**
 * Validate the complete ordered attachment array and capture plain descriptors
 * synchronously, before any Host IO or await. Later staging reads only these
 * captured descriptors: replacing an input array slot or mutating a caller's
 * descriptor afterwards cannot change what was validated and submitted. The
 * bytes REFERENCE is retained without copying (callers must keep the referenced
 * bytes unmodified until the operation settles, as with prompt content).
 */
function captureCommandAttachments(
  attachments: readonly NativeCommandAttachment[] | undefined,
): readonly CapturedCommandAttachment[] {
  if (attachments === undefined) return []
  if (!Array.isArray(attachments)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'command attachments must be an array')
  const captured: CapturedCommandAttachment[] = []
  for (const part of attachments) {
    if (typeof part !== 'object' || part === null) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'command attachments must be objects')
    }
    switch (part.type) {
      case 'image': {
        const { bytes, mediaType, name } = part
        if (!(bytes instanceof Uint8Array)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment bytes must be Uint8Array')
        if (mediaType !== 'image/png' && mediaType !== 'image/jpeg'
          && mediaType !== 'image/webp' && mediaType !== 'image/gif') {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'image media type is invalid')
        }
        if (name !== undefined && typeof name !== 'string') {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'image name must be a string')
        }
        captured.push({ type: 'image', mediaType, bytes, ...name === undefined ? {} : { name } })
        break
      }
      case 'file': {
        const { bytes, name } = part
        if (!(bytes instanceof Uint8Array)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment bytes must be Uint8Array')
        requireNonEmpty(name, 'file name')
        captured.push({ type: 'file', name, bytes })
        break
      }
      default:
        throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'command attachments may contain only image or file parts')
    }
  }
  return captured
}

function validateProfileName(profile: string): void {
  if (profile === '' || profile.includes('/') || profile.includes('\\') || profile === '.'
    || profile === '..' || profile === 'node_modules') {
    throw nativeError('NATIVE_CLIENT_INVALID_PROFILE', 'profile is not a valid official profile name')
  }
}

function validateNodeAndPlatform(): void {
  if (process.platform !== 'linux' && process.platform !== 'darwin' && !(process.platform === 'win32' && process.arch === 'x64')) {
    throw nativeError('NATIVE_CLIENT_UNSUPPORTED_PLATFORM', 'Native Client supports Linux, macOS and Windows x64')
  }
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(process.versions.node)
  const major = match === null ? Number.NaN : Number(match[1])
  const minor = match === null ? Number.NaN : Number(match[2])
  if (match === null || major < 24 || (major === 24 && minor < 9)) {
    throw nativeError('NATIVE_CLIENT_UNSUPPORTED_NODE', 'Native Client requires Node 24.9 or later')
  }
}

function validateDshAnchor(value: string): {
  readonly anchor: string
  readonly version: string
  readonly manifest: Record<string, unknown>
} {
  requireNonEmpty(value, 'dshAnchor')
  if (!isAbsolute(value)) throw nativeError('NATIVE_CLIENT_INVALID_DSH_ANCHOR', 'dshAnchor must be an absolute package.json path')
  const anchor = realpathSync(value)
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(anchor, 'utf8'))
  } catch (error) {
    throw nativeError('NATIVE_CLIENT_INVALID_DSH_ANCHOR', 'dshAnchor is not a readable DSH package manifest', error)
  }
  const record = recordOf(manifest, 'dshAnchor manifest')
  const version = record.version
  if (record.name !== '@deepseek-ai/dsh' || typeof version !== 'string' || version === '') {
    throw nativeError('NATIVE_CLIENT_UNSUPPORTED_DSH', 'Native Client requires a valid @deepseek-ai/dsh installation')
  }
  return { anchor, version, manifest: record }
}

async function validateNativeClientDshCompatibility(
  ownManifest: Record<string, unknown>,
  dshAnchor: string,
  dshVersion: string,
  profile: string,
): Promise<void> {
  const requiredDsh = typeof (ownManifest.engines as { readonly dsh?: unknown } | undefined)?.dsh === 'string'
    ? (ownManifest.engines as { readonly dsh: string }).dsh
    : 'compatible runtime'
  const unsupported = (cause?: unknown): Error =>
    nativeError('NATIVE_CLIENT_UNSUPPORTED_DSH', `Native Client requires @deepseek-ai/dsh ${requiredDsh}`, cause)

  let appBoot: Record<string, unknown>
  let homePaths: Record<string, unknown>
  try {
    const requireFromDsh = createRequire(dshAnchor)
    appBoot = await import(pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-app-boot')).href) as Record<string, unknown>
    homePaths = await import(pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-home-paths')).href) as Record<string, unknown>
  } catch (error) {
    throw unsupported(error)
  }
  const evaluatePluginCompatibility = appBoot.evaluatePluginCompatibility as ((
    manifest: object,
    exemptions?: Readonly<Record<string, readonly string[]>>,
    runtimeVersion?: string,
  ) => { readonly exempted: boolean } | undefined) | undefined
  if (typeof evaluatePluginCompatibility !== 'function') throw unsupported()

  let exemptions: Readonly<Record<string, readonly string[]>> = {}
  const readProfileVersionExemptions = appBoot.readProfileVersionExemptions as ((profileDir: string) => Readonly<Record<string, readonly string[]>>) | undefined
  const resolveDshHome = homePaths?.resolveDshHome as (() => string) | undefined
  const resolveProfileDir = appBoot?.resolveProfileDir as ((name: string, home?: string) => string) | undefined
  if (typeof readProfileVersionExemptions === 'function'
    && typeof resolveDshHome === 'function'
    && typeof resolveProfileDir === 'function') {
    try {
      exemptions = readProfileVersionExemptions(resolveProfileDir(profile, resolveDshHome()))
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') throw unsupported(error)
      exemptions = {}
    }
  }

  let issue: { readonly exempted: boolean } | undefined
  try {
    issue = evaluatePluginCompatibility(ownManifest, exemptions, dshVersion)
  } catch (error) {
    throw unsupported(error)
  }
  if (issue !== undefined && issue.exempted !== true) throw unsupported()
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
  return Object.freeze({ ...shared, kernel: Object.freeze({ ...identity.hostKernelIdentity }) })
}

function projectRemoteIdentity(identity: LocalRemoteHostIdentityV2): NativeRemoteHostIdentity {
  return Object.freeze({
    kind: 'remote',
    scopeId: identity.scopeId,
    instanceId: identity.instanceId,
    protocol: identity.protocol,
    dshVersion: identity.dshVersion,
    bundleVersion: identity.bundleVersion,
    buildId: identity.buildId,
    hostPlatform: identity.hostPlatform,
  })
}

function isHostAbsolutePath(platform: NativeHostPlatform, value: string): boolean {
  return platform === 'win32' ? win32.isAbsolute(value) : posix.isAbsolute(value)
}

function isFullyQualifiedHostWorkspacePath(platform: NativeHostPlatform, value: string): boolean {
  if (platform !== 'win32') return posix.isAbsolute(value)
  const root = win32.parse(value).root
  return win32.isAbsolute(value) && root !== '\\' && root !== '/'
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
  return state.generation.getSnapshot()
}

function isInitialGenerationCurrent(state: NativeClientState): boolean {
  return state.initialGeneration !== undefined && Object.is(currentGeneration(state), state.initialGeneration)
}

function trackClientOperation<T>(state: NativeClientState, operation: Promise<T>): Promise<T> {
  state.operations.add(operation)
  observeSettled(operation, () => { state.operations.delete(operation) })
  return operation
}

/**
 * Register one current root-owned resource stream release. The entry is
 * removed only after a successful release, so a failed teardown stays visible
 * to the root close that must join it. The memoized release is the single
 * owner of the underlying transport object.
 */
function rootStreamRelease(state: NativeClientState, release: () => Promise<void>): () => Promise<void> {
  let settled: Promise<void> | undefined
  const entry = (): Promise<void> => {
    settled ??= release().then(
      () => { state.rootStreamReleases.delete(entry) },
      (error: unknown) => { throw error },
    )
    return settled
  }
  state.rootStreamReleases.add(entry)
  return entry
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
 * A create or generic command success proves the official receipt. Only the
 * pinned Gateway pre-invocation refusal set proves that the addressed operation
 * never ran; every business/domain code stays unknown because a create can
 * publish before a later step fails and an arbitrary command handler may have
 * begun before it refused.
 */
function classifyPreInvocationWriteFailure(error: unknown): RemoteWriteFailure {
  const failure = classifyRemoteWriteFailure(error)
  if (failure.kind !== 'rejected') return failure
  return GATEWAY_PRE_INVOCATION_CODES.has(failure.error.code)
    ? failure
    : { kind: 'indeterminate', error: failure.error }
}

/**
 * The Job kill owner proves a definite refusal only for its own not-found code
 * and the pinned pre-invocation Gateway set. Any other domain code may follow
 * a real registry mutation, so it stays indeterminate.
 */
function classifyJobStopFailure(error: unknown): RemoteWriteFailure {
  const failure = classifyRemoteWriteFailure(error)
  if (failure.kind === 'cancelled') return failure
  if (failure.error.code === 'gateway/bad-request') return { kind: 'rejected', error: failure.error }
  if (failure.kind !== 'rejected') return failure
  return failure.error.code === 'job/not-found' || GATEWAY_PRE_INVOCATION_CODES.has(failure.error.code)
    ? failure
    : { kind: 'indeterminate', error: failure.error }
}

function jobStopValueOf(value: unknown): { readonly outcome: 'requested' | 'already-finished' } {
  const record = recordOf(value, 'job kill receipt')
  if (record.outcome !== 'requested' && record.outcome !== 'already-finished') {
    throw new TypeError('job kill receipt: invalid outcome')
  }
  return { outcome: record.outcome }
}

function classifyConfigurationCommandFailure(error: unknown): RemoteWriteFailure {
  const failure = classifyRemoteWriteFailure(error)
  if (failure.kind !== 'rejected') return failure
  return failure.error.code === 'gateway/bad-request' || GATEWAY_PRE_INVOCATION_CODES.has(failure.error.code)
    ? failure
    : { kind: 'indeterminate', error: failure.error }
}

/**
 * A real archive reply proves a definite refusal only for the Registry's own
 * pre-effect archive codes and the pinned pre-invocation Gateway set. An
 * unarchive reply proves only the Gateway set because it performs no
 * existence check. Every other code may follow a durable activity mutation.
 */
function classifySessionArchiveFailure(error: unknown, archived: boolean): RemoteWriteFailure {
  const failure = classifyRemoteWriteFailure(error)
  if (failure.kind !== 'rejected') return failure
  const code = failure.error.code
  if (GATEWAY_PRE_INVOCATION_CODES.has(code)) return failure
  if (archived && (code === 'workspace/session-active' || code === 'session/not-found')) return failure
  return { kind: 'indeterminate', error: failure.error }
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

function questionItemsOf(value: readonly AskUserQuestionItem[]): readonly NativeQuestionItem[] {
  return value.map(questionItemOf)
}

/** A queued official `user-question-reply` already answers this call. */
function queuedQuestionReply(value: unknown, callId: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const source = (value as { readonly source?: unknown }).source
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return false
  const record = source as { readonly kind?: unknown; readonly callId?: unknown }
  return record.kind === 'user-question-reply' && record.callId === callId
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

/**
 * Resource reads are addressed by the real Session id, not a history address.
 * A known child therefore needs no direct-parent address, but an expired known
 * child is still terminal stale: it never falls back to an ordinary target.
 */
function rootResourceTarget(state: NativeClientState, sessionId: string): NativeReadFailure | undefined {
  const known = state.sessions.subagentAddress(sessionId as SessionId) !== undefined
    || state.sessions.list.getSnapshot().byId[sessionId as SessionId]?.origin === 'subagent'
  return known && !isInitialGenerationCurrent(state) ? staleResult() : undefined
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
      () => state.remote.session.events(historyRequest(target.address, options), admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, historyPageOf))
  } finally {
    admission.release()
  }
}

/** Validate and detach one caller image reference before the first await. */
function captureImageRef(value: NativeImageAttachmentRef): NativeImageAttachmentRef {
  if (typeof value.attachmentId !== 'string' || value.attachmentId === ''
    || !Number.isSafeInteger(value.bytes) || value.bytes < 0
    || !Number.isSafeInteger(value.width) || value.width < 0
    || !Number.isSafeInteger(value.height) || value.height < 0
    || (value.mediaType !== 'image/png' && value.mediaType !== 'image/jpeg'
      && value.mediaType !== 'image/webp' && value.mediaType !== 'image/gif')
    || (value.name !== undefined && typeof value.name !== 'string')) {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment reference is invalid')
  }
  const original = value.originalDimensions
  if (original !== undefined) {
    if (typeof original !== 'object' || original === null
      || !Number.isSafeInteger(original.width) || original.width < 0
      || !Number.isSafeInteger(original.height) || original.height < 0) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'attachment reference is invalid')
    }
  }
  return {
    attachmentId: value.attachmentId,
    mediaType: value.mediaType,
    bytes: value.bytes,
    width: value.width,
    height: value.height,
    ...value.name === undefined ? {} : { name: value.name },
    ...original === undefined ? {} : { originalDimensions: { width: original.width, height: original.height } },
  }
}

function fileBytesOf(value: {
  readonly absolutePath: string
  readonly version: string
  readonly bytes?: number
  readonly offset: number
  readonly data: Uint8Array
  readonly eof: boolean
}): NativeFileBytes {
  return {
    absolutePath: value.absolutePath,
    version: value.version,
    ...value.bytes === undefined ? {} : { bytes: value.bytes },
    offset: value.offset,
    data: value.data,
    eof: value.eof,
  }
}

/** One root file read over the official Host workspace byte service. */
async function readRootFile(
  state: NativeClientState,
  sessionId: string,
  input: NativeFileReadInput,
): Promise<NativeCancellableReadResult<NativeFileBytes>> {
  requireNonEmpty(sessionId, 'sessionId')
  requireNonEmpty(input.path, 'path')
  if (input.range !== undefined) {
    for (const value of [input.range.offset, input.range.length]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'file range is invalid')
      }
    }
  }
  const path = input.path
  const hostId = input.hostId
  const baseFile = input.baseFile
  const range = input.range === undefined ? undefined : {
    ...input.range.offset === undefined ? {} : { offset: input.range.offset },
    ...input.range.length === undefined ? {} : { length: input.range.length },
  }
  const admission = admitRootRead(state, input.signal)
  if ('kind' in admission) return admission
  const target = rootResourceTarget(state, sessionId)
  if (target !== undefined) {
    admission.release()
    return target
  }
  try {
    const outcome = await awaitRootRead(
      admission,
      () => state.remote.workspaceFiles.readBytes(sessionId as SessionId, {
        path,
        ...(hostId === undefined ? {} : { hostId }),
      }, {
        ...baseFile === undefined ? {} : { baseFile },
        ...range === undefined ? {} : { range },
      }, admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, fileBytesOf))
  } finally {
    admission.release()
  }
}

/** One root image read over the official Host attachment service. */
async function readRootAttachment(
  state: NativeClientState,
  sessionId: string,
  attachment: NativeImageAttachmentRef,
  options: { readonly signal?: AbortSignal } | undefined,
): Promise<NativeCancellableReadResult<NativeStoredImage>> {
  requireNonEmpty(sessionId, 'sessionId')
  const captured = captureImageRef(attachment)
  const officialAttachment: ImageAttachmentRef = {
    ...captured,
    attachmentId: captured.attachmentId as ImageAttachmentRef['attachmentId'],
  }
  const admission = admitRootRead(state, options?.signal)
  if ('kind' in admission) return admission
  const target = rootResourceTarget(state, sessionId)
  if (target !== undefined) {
    admission.release()
    return target
  }
  try {
    const outcome = await awaitRootRead(
      admission,
      () => abortable(state.remote.session.attachment({
        sessionId: sessionId as SessionId,
        attachment: officialAttachment,
      }), admission.signal),
    )
    return finalizeRootRead(state, admission, rootReadCandidate(outcome, value => {
      const ref = imageRefOf(value.attachment)
      if (ref === undefined || !sameImage(ref, captured) || typeof value.data !== 'string') {
        throw new TypeError('attachment readback mismatch')
      }
      const data = Uint8Array.from(atob(value.data), char => char.charCodeAt(0))
      if (data.byteLength !== ref.bytes) throw new TypeError('attachment byte length mismatch')
      return { attachment: ref, data }
    }))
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
          () => state.remote.session.events(historyRequest(ordinaryAddress(sessionId), {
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
  options?: NativeSessionSearchOptions,
): Promise<NativeCancellableReadResult<NativeSessionSearchResult>> {
  return await executeNativeSessionSearch(query, options, {
    readFailure,
    admitRootRead: signal => admitRootRead(state, signal),
    rootReadInterruption: admission => rootReadInterruption(state, admission),
    searchStream: (request, signal) => state.remote.session.searchStream(request, signal),
  })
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

/** The exact official profile entry id owned by the subagent model-selection Settings row. */
const NATIVE_SUBAGENT_MODEL_SETTINGS_NAMESPACE = 'subagent-model-selection-settings'

/** One original read capture's private writer provenance. */
interface NativeSettingsCapture {
  readonly owner: AbortSignal
  readonly generation: Generation
  readonly revision: number
  readonly writable: boolean
}

/**
 * The opaque original-read capture. Consumers only ever see the branded
 * structural interface; this class is module-private, cannot be constructed
 * outside this module and is validated by its private brand.
 *
 * The instance prototype is severed before freezing so a caller holding a
 * genuine capture cannot reach the class constructor or this module's
 * inspector through the ordinary prototype chain. Frozen non-extensible objects
 * cannot have a prototype restored afterwards.
 */
class NativeSettingsExpected implements NativeSubagentModelSettingsExpected {
  declare readonly [nativeSettingsExpectedBrand]: true
  readonly #owner: AbortSignal
  readonly #generation: Generation
  readonly #revision: number
  readonly #writable: boolean

  constructor(owner: AbortSignal, generation: Generation, revision: number, writable: boolean) {
    this.#owner = owner
    this.#generation = generation
    this.#revision = revision
    this.#writable = writable
    Object.setPrototypeOf(this, null)
    Object.freeze(this)
  }

  static inspect(value: unknown): NativeSettingsCapture | undefined {
    if (typeof value !== 'object' || value === null || !(#owner in value)) return undefined
    const capture = value as NativeSettingsExpected
    return { owner: capture.#owner, generation: capture.#generation, revision: capture.#revision, writable: capture.#writable }
  }
}

/**
 * Project one current official `settings.describe` response onto the typed
 * subagent model-selection namespace. Undefined means the namespace is absent;
 * every other unusable fact throws so the caller can answer invalid.
 */
function subagentModelSettingsOf(
  state: NativeClientState,
  generation: Generation,
  value: unknown,
): NativeSubagentModelSettings | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('settings describe: expected an object')
  }
  const describe = value as Record<string, unknown>
  if (typeof describe.writable !== 'boolean' || !Array.isArray(describe.namespaces)) {
    throw new TypeError('settings describe: invalid provider facts')
  }
  const matching = (describe.namespaces as unknown[]).filter(candidate =>
    typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
      && (candidate as Record<string, unknown>).ns === NATIVE_SUBAGENT_MODEL_SETTINGS_NAMESPACE)
  if (matching.length === 0) return undefined
  if (matching.length !== 1) throw new TypeError('settings describe: duplicate namespace')
  const descriptor = matching[0] as Record<string, unknown>
  const revision = descriptor.revision
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) {
    throw new TypeError('settings describe: invalid revision')
  }
  const projection = projectSubagentModelSelection(descriptor.value, descriptor.base)
  if (projection === undefined) throw new TypeError('settings describe: invalid subagent model-selection value')
  const writable = describe.writable
  return Object.freeze({
    effective: projection.effective,
    inherited: projection.inherited,
    writable,
    revision: revision as number,
    expected: new NativeSettingsExpected(state.lifetime.signal, generation, revision as number, writable),
  })
}

function subagentModelSettingsCandidate<T>(
  state: NativeClientState,
  admission: RootReadAdmission,
  outcome: RootRemoteOutcome<T>,
): RootReadValue<NativeSubagentModelSettings> {
  if (!('ok' in outcome)) return outcome
  if (!outcome.ok) return readFailure(outcome.error, true)
  try {
    const settings = subagentModelSettingsOf(state, admission.generation, outcome.value)
    return settings === undefined
      ? unavailableResult('NATIVE_SETTINGS_UNAVAILABLE', 'The official Settings do not expose the subagent model-selection namespace.')
      : { kind: 'ok', value: settings }
  } catch {
    return unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Settings response is unusable.')
  }
}

async function readRootSubagentModelSettings(
  state: NativeClientState,
  options: NativeReadOptions | undefined,
): Promise<NativeCancellableReadResult<NativeSubagentModelSettings>> {
  const admission = admitRootRead(state, options?.signal)
  if ('kind' in admission) return admission
  try {
    // The official describe has no business signal. `abortable` only stops the
    // local wait; the original Host promise still settles on its own.
    const outcome = await awaitRootRead(
      admission,
      () => abortable(state.remote.settings.describe(), admission.signal),
    )
    return finalizeRootRead(state, admission, subagentModelSettingsCandidate(state, admission, outcome))
  } finally {
    admission.release()
  }
}

function acceptedUnverified(failure: NativeFailure): NativeSubagentModelSettingsMutationResult {
  return { kind: 'accepted-unverified', code: failure.code, message: failure.message }
}

function rejectedSettingsFailure(code: string, message: string): NativeRejectedFailure {
  return rejectedResult({ code, message })
}

function sameSubagentModelRoutes(
  left: readonly NativeSubagentAllowedModelRoute[],
  right: readonly NativeSubagentAllowedModelRoute[],
): boolean {
  return left.length === right.length && left.every((route, index) =>
    route.provider === right[index]?.provider && route.model === right[index]?.model)
}

/**
 * One two-field CAS write against the original read capture. The Host owns the
 * atomic edit and the value validation; this adapter only rejects the business
 * input shape the official policy itself cannot consume.
 */
async function writeRootSubagentModelSettings(
  state: NativeClientState,
  input: NativeSubagentModelSettingsInput,
): Promise<NativeSubagentModelSettingsMutationResult> {
  if (typeof input !== 'object' || input === null) {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'settings input is required')
  }
  if (typeof input.enabled !== 'boolean') {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'enabled must be a boolean')
  }
  const enabled = input.enabled
  const expectedInput = input.expected
  if (!Array.isArray(input.allowedModels)) {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'allowedModels must be an array')
  }
  const allowedModels: NativeSubagentAllowedModelRoute[] = []
  const seen = new Set<string>()
  for (const route of input.allowedModels) {
    if (typeof route !== 'object' || route === null || Array.isArray(route)
      || typeof route.provider !== 'string' || route.provider.length === 0
      || typeof route.model !== 'string' || route.model.length === 0) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'allowedModels requires non-empty provider and model ids')
    }
    const key = `${route.provider}\0${route.model}`
    if (seen.has(key)) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'allowedModels repeats an exact route')
    seen.add(key)
    allowedModels.push(Object.freeze({ provider: route.provider, model: route.model }))
  }
  if (enabled && allowedModels.length === 0) {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'enabled subagent model selection requires at least one allowed model')
  }
  if (state.closed) return closedResult()
  const expected = NativeSettingsExpected.inspect(expectedInput)
  if (expected === undefined || !Object.is(expected.owner, state.lifetime.signal)) {
    return rejectedSettingsFailure(
      'NATIVE_SETTINGS_EXPECTED_FOREIGN',
      'The Settings capture does not belong to this Native Client root.',
    )
  }
  const generation = currentGeneration(state)
  if (generation === undefined || !Object.is(expected.generation, generation)) return staleResult()
  if (!expected.writable) {
    return rejectedSettingsFailure('NATIVE_SETTINGS_READ_ONLY', 'The official Settings provider is read-only.')
  }

  let result: RemoteResult<unknown>
  try {
    result = await abortable(
      state.remote.settings.mutate(NATIVE_SUBAGENT_MODEL_SETTINGS_NAMESPACE, [
        { op: 'set', path: ['enabled'], value: enabled },
        { op: 'set', path: ['allowedModels'], value: allowedModels.map(route => ({ provider: route.provider, model: route.model })) },
      ], expected.revision),
      state.lifetime.signal,
    )
  } catch (error) {
    return unknownResult(failureOf(error, 'NATIVE_OPERATION_OUTCOME_UNKNOWN', 'The settings mutation outcome could not be determined.', false))
  }
  if (!result.ok) {
    const failure = classifyRemoteWriteFailure(result.error)
    if (failure.kind === 'cancelled') return nativeWriteFailure(failure)
    const code = failure.error.code
    // Only the official stale-write conflict, the settings admission refusal
    // and the pinned pre-invocation Gateway set prove the write did not run.
    return failure.kind === 'rejected'
      && (code === 'settings/conflict' || code === 'gateway/bad-request' || GATEWAY_PRE_INVOCATION_CODES.has(code))
      ? rejectedResult(failure.error)
      : unknownResult(failure.error)
  }

  // The success ACK is a fixed historical fact. A closed root or a replaced
  // generation cannot be confirmed by a fresh read of a different generation.
  if (state.closed) return acceptedUnverified(closedResult())
  if (!Object.is(expected.generation, currentGeneration(state))) return acceptedUnverified(staleResult())
  const admission = admitRootRead(state)
  if ('kind' in admission) return acceptedUnverified(admission)
  if (!Object.is(admission.generation, expected.generation)) {
    admission.release()
    return acceptedUnverified(staleResult())
  }
  try {
    let freshOutcome: RootRemoteOutcome<unknown>
    try {
      freshOutcome = await abortable(state.remote.settings.describe(), admission.signal)
    } catch (error) {
      if (state.closed) return acceptedUnverified(closedResult())
      if (!Object.is(admission.generation, currentGeneration(state))) return acceptedUnverified(staleResult())
      return acceptedUnverified(readFailure(error, false))
    }
    if (!freshOutcome.ok) {
      if (state.closed) return acceptedUnverified(closedResult())
      if (!Object.is(admission.generation, currentGeneration(state))) return acceptedUnverified(staleResult())
      return acceptedUnverified(readFailure(freshOutcome.error, true))
    }
    let fresh: NativeSubagentModelSettings | undefined
    try {
      fresh = subagentModelSettingsOf(state, admission.generation, freshOutcome.value)
    } catch {
      fresh = undefined
    }
    if (fresh === undefined) {
      return acceptedUnverified({
        code: 'NATIVE_SETTINGS_READBACK_MISMATCH',
        message: 'The committed Settings could not be confirmed by a fresh same-authority readback.',
      })
    }
    // This MUST stay the last synchronous check before publishing `confirmed`.
    if (state.closed) return acceptedUnverified(closedResult())
    if (!Object.is(admission.generation, currentGeneration(state))) return acceptedUnverified(staleResult())
    if (fresh.effective.enabled !== enabled
      || !sameSubagentModelRoutes(fresh.effective.allowedModels, allowedModels)) {
      return acceptedUnverified({
        code: 'NATIVE_SETTINGS_READBACK_MISMATCH',
        message: 'The fresh Settings readback does not match the committed target.',
      })
    }
    return { kind: 'confirmed', value: fresh }
  } finally {
    admission.release()
  }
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
    snapshot.historyWasPartial,
    snapshot.blank,
    snapshot.lastAgentError,
    snapshot.awaitingFirstTurn,
  ]
}

/**
 * Compare the actual visible projection facts: the identity of the official
 * immutable values only while they are current, and the real load reason/error
 * otherwise. A cached value behind an unavailable read is not a publication.
 */
function projectionSampleChanged(
  openState: SessionSnapshot['openState'],
  previous: NativeProjectionSample | undefined,
  next: NativeProjectionSample,
): boolean {
  if (previous === undefined) return true
  const previousCurrent = projectionsCurrent(openState, previous.state)
  const nextCurrent = projectionsCurrent(openState, next.state)
  if (previousCurrent !== nextCurrent) return true
  if (!nextCurrent) return previous.state !== next.state || !Object.is(previous.error, next.error)
  return next.values.length !== previous.values.length
    || next.values.some((value, index) => !Object.is(value, previous.values[index]))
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
  if (typeof value !== 'object' || value === null
    || typeof value.commandId !== 'string' || value.commandId === ''
    || typeof value.result !== 'object' || value.result === null) {
    throw new TypeError('command execution: invalid shape')
  }
  if (value.result.kind === 'success') {
    if (value.result.text !== undefined && typeof value.result.text !== 'string') {
      throw new TypeError('command execution: invalid success text')
    }
    const sourceEventSeq = value.result.sourceEventSeq
    if (sourceEventSeq !== undefined && (!Number.isSafeInteger(sourceEventSeq) || sourceEventSeq < 0)) {
      throw new TypeError('command execution: invalid source event sequence')
    }
    return {
      commandId: value.commandId,
      result: {
        kind: 'success',
        ...value.result.text === undefined ? {} : { text: value.result.text },
        ...sourceEventSeq === undefined ? {} : { sourceEventSeq },
      },
    }
  }
  if (value.result.kind === 'error' && typeof value.result.text === 'string') {
    return { commandId: value.commandId, result: { kind: 'error', text: value.result.text } }
  }
  throw new TypeError('command execution: invalid result kind')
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

type NativeJobWithOutput = NativeJob & { readonly output: { readonly earliest: number; readonly total: number } }

function jobOutputOf(value: unknown): NativeJobWithOutput {
  const record = recordOf(value, 'job row')
  const output = recordOf(record.output, 'job output')
  if (!Number.isSafeInteger(output.earliest) || (output.earliest as number) < 0
    || !Number.isSafeInteger(output.total) || (output.total as number) < 0) {
    throw new TypeError('job output: invalid coordinates')
  }
  return {
    ...jobOf(value),
    output: { earliest: output.earliest as number, total: output.total as number },
  }
}

function jobChunkOf(value: unknown): NativeJobChunk {
  const chunk = recordOf(value, 'job chunk')
  if (!Number.isSafeInteger(chunk.at) || (chunk.at as number) < 0 || typeof chunk.text !== 'string'
    || (chunk.channel !== undefined && chunk.channel !== 'stdout' && chunk.channel !== 'stderr' && chunk.channel !== 'log')
    || (chunk.gapBefore !== undefined && chunk.gapBefore !== true)) {
    throw new TypeError('job chunk: invalid fields')
  }
  return {
    at: chunk.at as number,
    text: chunk.text,
    ...chunk.channel === undefined ? {} : { channel: chunk.channel },
    ...chunk.gapBefore === undefined ? {} : { gapBefore: true as const },
  }
}

function jobFollowFrameOf(value: JobFollowFrame): NativeJobFollowFrame {
  const frame = value as unknown as Record<string, unknown>
  if (frame.type === 'opened') {
    if (!Number.isSafeInteger(frame.from) || (frame.from as number) < 0) throw new TypeError('job follow opened: invalid from')
    return { type: 'opened', job: jobOutputOf(frame.job), from: frame.from as number }
  }
  if (frame.type === 'output') {
    if (!Array.isArray(frame.chunks) || !Number.isSafeInteger(frame.next) || (frame.next as number) < 0
      || (frame.lossy !== undefined && frame.lossy !== true)) {
      throw new TypeError('job follow output: invalid fields')
    }
    return {
      type: 'output',
      chunks: frame.chunks.map(jobChunkOf),
      next: frame.next as number,
      ...frame.lossy === true ? { lossy: true as const } : {},
    }
  }
  if (frame.type === 'status') return { type: 'status', job: jobOutputOf(frame.job) }
  throw new TypeError('job follow: invalid frame type')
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

type NativeJobFollowResult = NativeCancellableReadResult<NativeJobFollowFrame>
type NativeJobFollowFailure = Exclude<NativeJobFollowResult, { readonly kind: 'ok' }>
type JobWireId = Parameters<NativeRemote['job']['follow']>[0]['jobId']

/**
 * One lazy single-consumer job observation. The public iterable opens no
 * stream until its first `next()`; the generated handle's iterator is the ONE
 * wire consumer, and root close / caller abort / explicit return release that
 * handle directly instead of waiting for the consumer to resume its generator.
 */
class NativeJobFollow implements AsyncIterable<NativeJobFollowResult> {
  readonly #state: NativeClientState
  readonly #sessionId: string
  readonly #jobId: string
  readonly #from: number | undefined
  readonly #callerSignal: AbortSignal | undefined
  #consumed = false
  #explicitReturn = false
  #done = false
  #retired = false
  #started = false
  #opened = false
  #admission: RootReadAdmission | undefined
  #handle: ReturnType<NativeRemote['job']['follow']> | undefined
  #iterator: AsyncIterator<JobFollowFrame> | undefined
  #releaseEntry: (() => Promise<void>) | undefined
  #releasePromise: Promise<void> | undefined

  constructor(
    state: NativeClientState,
    sessionId: string,
    jobId: string,
    options: { readonly from?: number; readonly signal?: AbortSignal } | undefined,
  ) {
    this.#state = state
    this.#sessionId = sessionId
    this.#jobId = jobId
    this.#from = options?.from
    this.#callerSignal = options?.signal
  }

  [Symbol.asyncIterator](): AsyncIterator<NativeJobFollowResult> {
    if (this.#consumed) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'a job follow iterable supports exactly one consumer')
    }
    this.#consumed = true
    const generator = this.#run()
    return {
      next: () => generator.next(),
      return: async (value?: unknown) => {
        this.#explicitReturn = true
        this.#done = true
        const release = this.#release()
        try {
          await generator.return(value as never)
        } finally {
          await release
        }
        return { done: true, value: undefined }
      },
      throw: async (error?: unknown) => {
        this.#explicitReturn = true
        this.#done = true
        const release = this.#release()
        try {
          return await generator.throw(error)
        } finally {
          await release
        }
      },
    }
  }

  async *#run(): AsyncGenerator<NativeJobFollowResult> {
    const incomplete = (): NativeReadFailure =>
      unavailableResult('NATIVE_JOB_FOLLOW_INCOMPLETE', 'The job observation ended before a terminal status.')
    const invalid = (message: string): NativeReadFailure =>
      unavailableResult('NATIVE_INVALID_RESPONSE', message)
    try {
      for (;;) {
        if (this.#explicitReturn || this.#done) return
        let candidate: NativeJobFollowResult | undefined
        let failure: NativeJobFollowFailure | undefined
        let terminal = false
        if (!this.#started) {
          const started = this.#start()
          if (started !== undefined) {
            failure = started
            terminal = true
          }
        }
        if (!terminal) {
          if (this.#retired) {
            failure = this.#interruption() ?? incomplete()
            terminal = true
          } else {
            const iterator = this.#iterator
            if (iterator === undefined) {
              failure = this.#interruption() ?? incomplete()
              terminal = true
            } else {
              let next: IteratorResult<JobFollowFrame> | undefined
              try {
                next = await iterator.next()
              } catch (error) {
                if (this.#explicitReturn) {
                  this.#done = true
                  await this.#release()
                  return
                }
                failure = this.#interruption() ?? readFailure(error, false)
                terminal = true
              }
              if (!terminal) {
                const value = next!
                if (this.#explicitReturn) {
                  this.#done = true
                  await this.#release()
                  return
                }
                const interrupted = this.#interruption()
                if (interrupted !== undefined) {
                  failure = interrupted
                  terminal = true
                } else if (value.done === true) {
                  failure = incomplete()
                  terminal = true
                } else {
                  let frame: NativeJobFollowFrame | undefined
                  try {
                    frame = jobFollowFrameOf(value.value)
                  } catch {
                    frame = undefined
                  }
                  if (frame === undefined) {
                    failure = invalid('The official job observation returned an unusable frame.')
                    terminal = true
                  } else if (!this.#opened) {
                    if (frame.type !== 'opened' || frame.job.id !== this.#jobId) {
                      failure = invalid('The official job observation did not open the requested job.')
                      terminal = true
                    } else {
                      this.#opened = true
                      candidate = { kind: 'ok', value: frame }
                    }
                  } else if (frame.type === 'opened') {
                    failure = invalid('The official job observation emitted a second opening frame.')
                    terminal = true
                  } else if (frame.type === 'output') {
                    candidate = { kind: 'ok', value: frame }
                  } else if (frame.job.id !== this.#jobId
                    || (frame.job.status !== 'completed' && frame.job.status !== 'killed' && frame.job.status !== 'failed')) {
                    failure = invalid('The official job observation returned an invalid terminal projection.')
                    terminal = true
                  } else {
                    let eof: IteratorResult<JobFollowFrame> | undefined
                    try {
                      eof = await iterator.next()
                    } catch (error) {
                      failure = this.#interruption() ?? readFailure(error, false)
                      terminal = true
                    }
                    if (!terminal) {
                      if (eof!.done !== true) {
                        failure = invalid('The official job observation continued after its terminal status.')
                        terminal = true
                      } else {
                        candidate = { kind: 'ok', value: frame }
                        terminal = true
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (terminal) {
          this.#done = true
          await this.#release()
          if (this.#explicitReturn) return
          yield this.#interruption() ?? failure ?? candidate ?? incomplete()
          return
        }
        yield candidate!
      }
    } finally {
      await this.#release()
    }
  }

  #start(): NativeJobFollowFailure | undefined {
    this.#started = true
    const admission = admitRootRead(this.#state, this.#callerSignal)
    if ('kind' in admission) return admission
    this.#admission = admission
    const target = rootResourceTarget(this.#state, this.#sessionId)
    if (target !== undefined) {
      admission.release()
      this.#admission = undefined
      return target
    }
    this.#releaseEntry = rootStreamRelease(this.#state, () => this.#performRelease())
    let handle: ReturnType<NativeRemote['job']['follow']>
    try {
      handle = this.#state.remote.job.follow({
        sessionId: this.#sessionId as SessionId,
        jobId: this.#jobId as JobWireId,
        ...this.#from === undefined ? {} : { from: this.#from },
      }, admission.signal)
    } catch (error) {
      return this.#interruption() ?? readFailure(error, false)
    }
    this.#handle = handle
    this.#iterator = handle[Symbol.asyncIterator]()
    admission.signal.addEventListener('abort', this.#onAbort, { once: true })
    return undefined
  }

  readonly #onAbort = (): void => {
    if (this.#explicitReturn || this.#done) return
    const release = this.#release()
    runDetached('native-client: Job follow abort', () => release, { diag: this.#state.diag })
  }

  #interruption(): NativeReadFailure | undefined {
    return this.#admission === undefined
      ? (this.#state.closed ? closedResult() : undefined)
      : rootReadInterruption(this.#state, this.#admission)
  }

  #release(): Promise<void> {
    if (this.#releaseEntry !== undefined) return this.#releaseEntry()
    return this.#performRelease()
  }

  #performRelease(): Promise<void> {
    if (this.#releasePromise !== undefined) return this.#releasePromise
    this.#retired = true
    const admission = this.#admission
    const handle = this.#handle
    const iterator = this.#iterator
    this.#handle = undefined
    this.#iterator = undefined
    admission?.signal.removeEventListener('abort', this.#onAbort)
    admission?.release()
    this.#releasePromise = (async () => {
      handle?.dispose()
      if (iterator !== undefined) await iterator.return?.()
    })()
    return this.#releasePromise
  }
}

/**
 * One root Job roster observation over the official reconnecting `job.list`
 * logical stream. The whole-set rows replace the previous visible set; a
 * carrier gap publishes stale and lets the official stream recover, while a
 * known child whose first generation expired is terminal stale.
 */
function observeRootJobs(
  state: NativeClientState,
  sessionId: string,
  listener: (result: NativeReadResult<readonly NativeJob[]>) => void,
): () => void {
  requireNonEmpty(sessionId, 'sessionId')
  const notifying = (result: NativeReadResult<readonly NativeJob[]>): void => {
    try { listener(result) } catch (error) {
      state.diag.error('native-client: Job listener failed', { error: safeErrorMessage(error) })
    }
  }
  if (state.closed) {
    notifying(closedResult())
    return () => {}
  }
  const knownChild = state.sessions.subagentAddress(sessionId as SessionId) !== undefined
    || state.sessions.list.getSnapshot().byId[sessionId as SessionId]?.origin === 'subagent'
  const target = rootResourceTarget(state, sessionId)
  if (target !== undefined) {
    notifying(target)
    return () => {}
  }
  const carrierError = state.carrierError
  if (carrierError === undefined) {
    notifying(unavailableResult('NATIVE_JOBS_UNAVAILABLE', 'The official Job stream authority is unavailable.'))
    return () => {}
  }
  let released = false
  let terminalNotified = false
  let openedGeneration: Generation
  let observedGeneration: Generation = currentGeneration(state)
  let disposePromise: Promise<void> | undefined
  let offGeneration: (() => void) | undefined
  let releaseEntry: (() => Promise<void>) | undefined
  const retire = (): void => {
    if (released || releaseEntry === undefined) return
    runDetached('native-client: Job roster dispose', () => releaseEntry!(), {
      diag: state.diag,
      sessionId: () => sessionId,
    })
  }
  const publish = (result: NativeReadResult<readonly NativeJob[]>): void => {
    if (released || state.closed) return
    try {
      listener(result)
    } catch (error) {
      state.diag.error('native-client: Job listener failed', { error: safeErrorMessage(error) })
      retire()
    }
  }
  const terminal = (result: NativeReadFailure): void => {
    if (terminalNotified || state.closed) return
    terminalNotified = true
    retire()
    if (state.closed) return
    try {
      listener(result)
    } catch (error) {
      state.diag.error('native-client: Job listener failed', { error: safeErrorMessage(error) })
    }
  }
  const stream = state.remote.$stream<JobListFrame>({
    name: 'native-client: Job roster observation',
    open: signal => {
      if (released || state.closed) throw new Error('native-client: the Job roster observer is closed')
      if (state.mode !== 'remote') {
        openedGeneration = currentGeneration(state)
        if (openedGeneration === undefined) {
          throw new carrierError('native-client: the Job roster open is waiting for an authenticated generation')
        }
        return state.remote.job.list({ sessionId: sessionId as SessionId }, signal)
      }
      return (async function* (): AsyncGenerator<JobListFrame> {
        const waitGeneration = (): Promise<Generation> => {
          const current = currentGeneration(state)
          if (current !== undefined) return Promise.resolve(current)
          if (signal.aborted) return Promise.resolve(undefined)
          return new Promise<Generation>(resolve => {
            let settled = false
            let off: (() => void) | undefined
            const cleanup = (): void => {
              off?.()
              off = undefined
              signal.removeEventListener('abort', onAbort)
            }
            const finish = (generation: Generation): void => {
              if (settled) return
              settled = true
              cleanup()
              resolve(generation)
            }
            const onAbort = (): void => { finish(undefined) }
            off = state.generation.subscribe(() => {
              const next = currentGeneration(state)
              if (next !== undefined) finish(next)
            })
            signal.addEventListener('abort', onAbort, { once: true })
            if (signal.aborted) onAbort()
            else {
              const afterSubscribe = currentGeneration(state)
              if (afterSubscribe !== undefined) finish(afterSubscribe)
            }
          })
        }
        for (;;) {
          if (signal.aborted || state.closed || released) return
          const generation = await waitGeneration()
          if (signal.aborted || state.closed || released) return
          if (generation === undefined) continue
          if (!Object.is(generation, currentGeneration(state))) continue
          openedGeneration = generation
          const handle = state.remote.job.list({ sessionId: sessionId as SessionId }, signal)
          const iterator = handle[Symbol.asyncIterator]()
          try {
            for (;;) {
              const item = await iterator.next()
              if (item.done === true) return
              yield item.value
            }
          } finally {
            try { await iterator.return?.() } finally { handle.dispose() }
          }
          return
        }
      })()
    },
    ended: accepted => accepted
      ? new carrierError('native-client: the Job roster stream ended after an accepted frame')
      : new Error('native-client: the Job roster stream ended before its opening frame'),
    carrierFailed: () => { publish(staleResult()) },
  })
  offGeneration = state.generation.subscribe(() => {
    const generation = currentGeneration(state)
    if (Object.is(generation, observedGeneration)) return
    observedGeneration = generation
    if (released || state.closed) return
    if (knownChild) {
      terminal(staleResult())
      return
    }
    if (generation !== undefined) stream.restart()
    publish(staleResult())
  })
  releaseEntry = rootStreamRelease(state, () => {
    if (disposePromise !== undefined) return disposePromise
    released = true
    offGeneration?.()
    disposePromise = stream.dispose()
    return disposePromise
  })
  runDetached('native-client: Job roster observation', async () => {
    try {
      for await (const item of stream) {
        if (released || state.closed) return
        if (knownChild && !isInitialGenerationCurrent(state)) {
          terminal(staleResult())
          return
        }
        const current = currentGeneration(state)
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
          terminal(unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Job roster row is unusable.'))
          return
        }
        item.accept()
        publish({ kind: 'ok', value })
      }
      if (!released && !state.closed) {
        terminal(unavailableResult('NATIVE_JOBS_UNAVAILABLE', 'The official Job roster stream ended.'))
      }
    } catch (error) {
      if (released || state.closed) return
      terminal(unavailableResult(remoteFailureCode(error) ?? 'NATIVE_JOBS_UNAVAILABLE', 'The official Job roster stream is unavailable.'))
    }
  }, {
    diag: state.diag,
    sessionId: () => sessionId,
  })
  return () => { retire() }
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
    () => state.remote.session.events(request, signal),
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

/** The failure half of an open result. */
type NativeOpenFailure = Exclude<NativeOpenResult, { readonly kind: 'ok' }>

/** The handle-local terminal failure of a lost scoped contribution. */
function contributionLostResult(): NativeStaleFailure {
  return {
    kind: 'stale',
    code: 'NATIVE_CONTRIBUTION_LOST',
    message: 'The owned scoped contribution ended without an explicit close.',
  }
}

/** The exact captured public contribution request of ONE open. */
interface CapturedContributionOptions {
  readonly systemPromptAppend?: string
  readonly mcpServers?: readonly NativeScopedMcpServer[]
}

/**
 * Capture the complete public contribution request synchronously before the
 * first await: the caller's arrays/entries are copied, never retained, and the
 * literal append budget is enforced before retain or dispatch.
 */
function captureContributionOptions(options: NativeOpenSessionOptions | undefined): CapturedContributionOptions {
  if (options === undefined) return {}
  if (typeof options !== 'object' || options === null) {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'openSession options must be an object')
  }
  let systemPromptAppend: string | undefined
  if (options.systemPromptAppend !== undefined) {
    if (typeof options.systemPromptAppend !== 'string') {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'systemPromptAppend must be a string')
    }
    if (options.systemPromptAppend !== '') {
      if (Buffer.byteLength(options.systemPromptAppend, 'utf8') > MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES) {
        throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'systemPromptAppend exceeds the 1 MiB UTF-8 budget')
      }
      systemPromptAppend = options.systemPromptAppend
    }
  }
  let mcpServers: readonly NativeScopedMcpServer[] | undefined
  if (options.mcpServers !== undefined) {
    if (!Array.isArray(options.mcpServers)) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'mcpServers must be an array')
    }
    if (options.mcpServers.length > 0) {
      try {
        mcpServers = parseNativeScopedMcpServers(options.mcpServers)
      } catch (error) {
        throw nativeError(
          'NATIVE_CLIENT_INVALID_INPUT',
          error instanceof Error ? error.message : 'mcpServers contains an invalid server declaration',
        )
      }
    }
  }
  return {
    ...systemPromptAppend === undefined ? {} : { systemPromptAppend },
    ...mcpServers === undefined ? {} : { mcpServers },
  }
}

/** One acquired private hold: ready settlement, real terminal and local release. */
interface NativeContributionHold {
  readonly ready: Promise<void>
  readonly terminal: Promise<void>
  /** The real consume task has not terminated: the synchronous publication fact. */
  isLive(): boolean
  /** The real consume terminal, invoked synchronously at its exact end. */
  onTerminal(listener: () => void): () => void
  dispose(): Promise<void>
}

/** The acquired hold scope of ONE open; `revoke` is the local withdrawal intent. */
interface NativeContributionAcquisition {
  readonly holds: readonly NativeContributionHold[]
  revoke(): void
}

/** A classified acquisition failure carrying the exact open result. */
class NativeContributionAcquireError extends Error {
  readonly failure: NativeOpenFailure

  constructor(failure: NativeOpenFailure) {
    super(failure.message)
    this.name = 'NativeContributionAcquireError'
    this.failure = failure
  }
}

/** The fixed refusal failure arm for one Host refusal code. */
function contributionRefusalFailure(code: NativeContributionRefusalCode): NativeUnavailableFailure {
  return unavailableResult(code, 'The Host refused the requested scoped contribution.')
}

/** Classify one stream open failure without guessing support from a string. */
function classifyContributionOpenFailure(
  _state: NativeClientState,
  error: unknown,
  sessionId: string,
): NativeOpenFailure {
  return nativeContributionOpenFailure(remoteFailureCode(error), sessionId)
}

/**
 * Start ONE private hold stream and consume its SINGLE async iterator. The
 * generated handle primes its first pull in its constructor, so the returned
 * `dispose()` must be safe even when the caller revoked before any frame.
 */
function startNativeContributionHold(
  state: NativeClientState,
  sessionId: string,
  callerSignal: AbortSignal,
  open: (signal: AbortSignal) => import('@deepseek-ai/dsh-typert-protocol').RemoteStreamHandle<NativeContributionFrame, never>,
): NativeContributionHold {
  const cancel = new AbortController()
  const handle = open(AbortSignal.any([callerSignal, cancel.signal]))
  const ready = Promise.withResolvers<void>()
  const terminal = Promise.withResolvers<void>()
  const terminalListeners = new Set<() => void>()
  let opened = false
  let readySettled = false
  let live = true
  const consume = (async () => {
    try {
      for await (const item of handle) {
        const frame = parseNativeContributionFrame(item)
        if (opened) return
        if (frame.kind === 'refused') {
          if (!readySettled) {
            readySettled = true
            ready.reject(new NativeContributionAcquireError(contributionRefusalFailure(frame.code)))
          }
          return
        }
        opened = true
        readySettled = true
        ready.resolve()
      }
      if (!opened && !readySettled) {
        readySettled = true
        ready.reject(new NativeContributionAcquireError(unknownResult({
          code: 'NATIVE_CONTRIBUTION_UNKNOWN',
          message: 'The scoped contribution hold ended before it became ready.',
        }, { requestedSessionId: sessionId })))
      }
    } catch (error) {
      if (!readySettled) {
        readySettled = true
        ready.reject(new NativeContributionAcquireError(classifyContributionOpenFailure(state, error, sessionId)))
      }
    } finally {
      // This is the actual consume terminal: commit the local fact and notify
      // the owning acquisition/handle synchronously, before any promise
      // continuation can publish a half-live group.
      live = false
      terminal.resolve()
      for (const listener of [...terminalListeners]) {
        try {
          listener()
        } catch (error) {
          state.diag.error('native-client: scoped contribution terminal listener failed', {
            error: safeErrorMessage(error),
          })
        }
      }
      terminalListeners.clear()
    }
  })()
  return {
    ready: ready.promise,
    terminal: terminal.promise,
    isLive: () => live,
    onTerminal(listener) {
      if (!live) {
        listener()
        return () => {}
      }
      terminalListeners.add(listener)
      return () => { terminalListeners.delete(listener) }
    },
    async dispose() {
      // Abort the caller signal FIRST: the Host `cancellableStream` awaits the
      // generator's own `finally` (the exact S disposer / M retirement intent)
      // before it ends this downlink, so awaiting the real stream end is the
      // acknowledgement that this hold's Host responsibility was withdrawn.
      cancel.abort(new Error('native-client: the scoped contribution hold was disposed'))
      await consume
      await terminal.promise
      handle.dispose()
    },
  }
}

/** Release every acquired hold exactly once (local settlement only). */
async function disposeContributionHolds(holds: readonly NativeContributionHold[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const hold of holds) {
    try { await hold.dispose() } catch (error) { errors.push(error) }
  }
  return errors
}

/**
 * Acquire the requested contributions in the FIXED S -> M order. Each hold is
 * started only after the previous one became ready; any termination during
 * acquisition aborts the whole scope, disposes every already-created hold and
 * never publishes a half-acquired handle.
 */
async function acquireNativeContributions(
  state: NativeClientState,
  sessionId: string,
  options: CapturedContributionOptions,
  captured: Generation,
  binding: SessionBinding,
): Promise<NativeContributionAcquisition> {
  const holds: NativeContributionHold[] = []
  const scope = new AbortController()
  const offs: Array<() => void> = []
  let settled = false
  const cleanup = (): void => {
    for (const off of offs.splice(0)) off()
  }
  const abortScope = (reason: string): void => {
    if (!scope.signal.aborted) scope.abort(new Error(reason))
  }
  const check = (): void => {
    if (state.closed || !isInitialGenerationCurrent(state)) {
      abortScope('native-client: the root or its first generation is no longer current')
      return
    }
    if (!Object.is(captured, currentGeneration(state))) {
      abortScope('native-client: the Connection generation was replaced')
      return
    }
    if (state.sessions.binding(sessionId as SessionId) !== binding) {
      abortScope('native-client: the owned Session binding was replaced')
      return
    }
    if (!holds.every(hold => hold.isLive())) {
      abortScope('native-client: a held scoped contribution ended before publication')
    }
  }
  const onRootAbort = (): void => { abortScope('native-client: the Client root closed') }
  state.lifetime.signal.addEventListener('abort', onRootAbort, { once: true })
  offs.push(() => state.lifetime.signal.removeEventListener('abort', onRootAbort))
  offs.push(state.generation.subscribe(check))
  const watch = (hold: NativeContributionHold): void => {
    hold.onTerminal(() => {
      if (!settled) abortScope('native-client: a held scoped contribution ended')
    })
  }
  try {
    check()
    if (scope.signal.aborted) throw new NativeContributionAcquireError(state.closed ? closedResult() : staleResult())
    if (options.systemPromptAppend !== undefined) {
      const hold = startNativeContributionHold(state, sessionId, scope.signal, signal => state.remote.piTuiNativeContributions.holdSystemPrompt(
        sessionId,
        options.systemPromptAppend as string,
        signal,
      ))
      holds.push(hold)
      watch(hold)
      await hold.ready
      check()
      if (scope.signal.aborted) throw new NativeContributionAcquireError(staleResult())
    }
    if (options.mcpServers !== undefined) {
      const hold = startNativeContributionHold(state, sessionId, scope.signal, signal => state.remote.piTuiNativeContributions.holdMcp(
        sessionId,
        options.mcpServers as readonly NativeScopedMcpServer[],
        signal,
      ))
      holds.push(hold)
      watch(hold)
      await hold.ready
    }
    check()
    if (scope.signal.aborted) throw new NativeContributionAcquireError(state.closed ? closedResult() : staleResult())
    settled = true
    return {
      holds,
      revoke() {
        abortScope('native-client: the owned Session retired its scoped contribution')
        cleanup()
      },
    }
  } catch (error) {
    settled = true
    cleanup()
    await disposeContributionHolds(holds)
    if (error instanceof NativeContributionAcquireError) throw error
    if (state.closed) throw new NativeContributionAcquireError(closedResult())
    if (!Object.is(captured, currentGeneration(state)) || !isInitialGenerationCurrent(state)) {
      throw new NativeContributionAcquireError(staleResult())
    }
    throw new NativeContributionAcquireError(unknownResult({
      code: remoteFailureCode(error) ?? 'NATIVE_CONTRIBUTION_UNKNOWN',
      message: 'The scoped contribution outcome could not be determined.',
    }, { requestedSessionId: sessionId }))
  }
}

class OwnedNativeSession implements NativeSession {
  private readonly lifetime = new AbortController()
  private readonly subscriptions = new Set<() => void>()
  private readonly operations = new Set<Promise<unknown>>()
  private closed = false
  private closePromise: Promise<void> | undefined
  /** One latched handle-local contribution failure; never a second state machine. */
  private contributionLost: NativeStaleFailure | undefined
  /** The explicit local retirement intent (close OR contribution invalidation). */
  private contributionsRevoked = false

  private readonly state: NativeClientState
  private readonly sessionIdValue: string
  private readonly releaseReference: () => void
  private readonly binding: SessionBinding
  private readonly historyAddress: SessionAddress
  private readonly contributionScope: NativeContributionAcquisition | undefined

  constructor(
    state: NativeClientState,
    reference: SessionReference,
    binding: SessionBinding,
    historyAddress: SessionAddress,
    contributionScope?: NativeContributionAcquisition,
    releaseReference?: () => void,
  ) {
    this.state = state
    this.sessionIdValue = reference.sessionId
    this.releaseReference = releaseReference ?? (() => { reference.release() })
    this.binding = binding
    this.historyAddress = historyAddress
    this.contributionScope = contributionScope
    for (const hold of contributionScope?.holds ?? []) {
      // The hold's real consume end is a handle-local loss. The callback runs
      // synchronously from that terminal before any later publication or query
      // can observe this handle as current; it never awaits its own teardown.
      hold.onTerminal(() => { this.onContributionEnded() })
    }
  }

  get sessionId(): string { return this.sessionIdValue }
  get isClosed(): boolean { return this.closed }
  matchesSession(session: unknown): boolean { return this.binding.session === session }
  bindingIdentity(): object { return this.binding }
  isCurrentBinding(): boolean {
    return !this.closed && !this.state.closed && this.contributionLost === undefined
      && this.state.sessions.binding(this.sessionId as SessionId) === this.binding
  }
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
    if (this.contributionLost !== undefined) return this.contributionLost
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
    if (this.contributionLost !== undefined) return this.contributionLost
    return { signal: this.signal(signal), generation: currentGeneration(this.state) }
  }

  /**
   * The handle's opening address or the current official Session manager knows
   * this Session as a native child. No Host query or mode guess is involved.
   */
  private isKnownNativeChild(): boolean {
    return this.historyAddress.kind === 'subagent'
      || this.state.sessions.subagentAddress(this.sessionId as SessionId) !== undefined
  }

  private projection(key: string): unknown {
    return this.binding.session.projections.faceOf(key).getSnapshot()
  }

  private projectionFacts(): NativeProjectionSample {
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
      return {
        kind: 'ok',
        value: nativeSessionSnapshotOf(this.binding.session.getSnapshot(), this.projectionFacts()),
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
    let released = false
    let initialized = false
    let projection: NativeSessionWindowProjection | undefined
    let deliveredSessionFacts: readonly unknown[] | undefined
    let deliveredProjections: NativeProjectionSample | undefined
    const offs: Array<() => void> = []
    const release = (): void => {
      if (released) return
      released = true
      this.subscriptions.delete(release)
      for (const off of offs.splice(0)) off()
    }
    const terminal = (result: NativeReadFailure): void => {
      if (released) return
      release()
      try { listener(result) } catch (error) {
        this.state.diag.error('native-client: Session listener failed', { error: safeErrorMessage(error) })
      }
    }
    // Closed admission keeps closed-over-stale priority but still uses the one
    // terminal owner, so a throwing consumer callback stays observer-local and
    // nothing is registered on a closed handle.
    if (this.closed || this.state.closed) {
      terminal(this.closed ? closedSessionResult() : closedResult())
      return () => {}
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
        const snapshot = this.binding.session.getSnapshot()
        const sessionFacts = sessionSnapshotFacts(snapshot)
        const sample = this.projectionFacts()
        const sourceChanged = projection === undefined || !Object.is(source, projection.source)
        const factsChanged = !initialized
          || sessionFacts.length !== deliveredSessionFacts?.length
          || sessionFacts.some((value, index) => !Object.is(value, deliveredSessionFacts?.[index]))
          || projectionSampleChanged(snapshot.openState, deliveredProjections, sample)
        if (!sourceChanged && !factsChanged) return
        const nextProjection = projectNativeSessionWindow(source, projection)
        // Commit the delivered cut and sample before any consumer callback.
        projection = nextProjection
        deliveredSessionFacts = sessionFacts
        deliveredProjections = sample
        initialized = true
        result = {
          kind: 'ok',
          value: {
            sessionId: this.sessionId,
            snapshot: nativeSessionSnapshotOf(snapshot, sample),
            window: nextProjection.window,
          },
        }
      } catch {
        result = unavailableResult('NATIVE_INVALID_RESPONSE', 'The official Session window is unusable.')
      }
      // Any terminal publication releases the whole observation before the
      // consumer callback can reenter.
      if (result.kind !== 'ok') {
        if (released) return
        release()
      }
      try { listener(result) } catch (error) {
        this.state.diag.error('native-client: Session listener failed', { error: safeErrorMessage(error) })
        release()
      }
    }
    try {
      // A contribution invalidation aborts the handle lifetime; the observer
      // publishes its ONE terminal frame through the same notify/recheck owner.
      // A normal close has already latched `closed`, so this emits nothing.
      const onLifetimeAbort = (): void => { notify() }
      this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true })
      offs.push(() => this.lifetime.signal.removeEventListener('abort', onLifetimeAbort))
      offs.push(this.binding.session.subscribe(notify))
      for (const key of NATIVE_PROJECTION_KEYS) {
        offs.push(this.binding.session.projections.faceOf(key).subscribe(notify))
      }
      offs.push(this.state.sessions.list.subscribe(notify))
      offs.push(this.binding.eventSource.subscribe(notify))
      offs.push(this.state.generation.subscribe(notify))
    } catch (error) {
      for (const off of offs.splice(0).reverse()) off()
      throw error
    }
    this.subscriptions.add(release)
    notify()
    return release
  }

  async prompt(input: NativePromptInput): Promise<NativePromptResult> {
    if (!Array.isArray(input.content) || input.content.length === 0) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'prompt content must contain at least one part')
    }
    const mode = input.mode ?? 'queue'
    if (mode !== 'queue' && mode !== 'steer') throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'prompt mode is invalid')
    const onRequestId = input.onRequestId
    if (onRequestId !== undefined && typeof onRequestId !== 'function') {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'onRequestId must be a function')
    }
    const admission = this.admission(input.signal)
    if ('kind' in admission) return asPromptFailure(admission)
    const signal = admission.signal
    // Register the operation before the body runs: a synchronous callback may
    // close this handle (or the whole root), and that close must be able to
    // see and drain this operation. The microtask is ownership ordering, not a
    // business terminal signal.
    return await this.track(Promise.resolve().then(async (): Promise<NativePromptResult> => {
      const interruptedAtStart = this.recheck(admission.generation)
      if (interruptedAtStart !== undefined) return asPromptFailure(interruptedAtStart)
      if (signal.aborted) return asPromptFailure(notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.'))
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
        // A known native child has no official file delivery route. Refuse the
        // whole ordered input before any staging or business dispatch.
        if (this.isKnownNativeChild() && input.content.some(part => part.type === 'file')) {
          return asPromptFailure(unsupportedResult(
            'NATIVE_PROMPT_SUBAGENT_FILE_UNSUPPORTED',
            'Native prompt file attachments are not supported for a native child Session.',
          ))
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
        let callbackFailed = false
        try { onRequestId?.(submission.requestId) } catch { callbackFailed = true }
        const interruptedAfterCallback = this.recheck(admission.generation)
        if (interruptedAfterCallback !== undefined) {
          return { ...interruptedAfterCallback, requestId: submission.requestId }
        }
        if (signal.aborted) {
          return {
            ...notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.'),
            requestId: submission.requestId,
          }
        }
        if (callbackFailed) {
          return {
            ...notDispatchedResult('NATIVE_PROMPT_NOT_DISPATCHED', 'The prompt was not dispatched because onRequestId threw.'),
            requestId: submission.requestId,
          }
        }
        dispatched = true
        const result = await this.binding.session.prompt(content, mode, signal, submission.requestId)
        if (accepted) return { kind: 'accepted', requestId: submission.requestId }
        if (!result.ok) return nativePromptWriteFailure(classifyRemoteWriteFailure(result.error), submission.requestId)
        if (this.state.mode === 'remote' && result.value?.accepted === true) {
          return { kind: 'accepted', requestId: submission.requestId }
        }
        return {
          kind: 'unknown',
          code: 'NATIVE_ACCEPTANCE_UNCONFIRMED',
          message: 'The prompt reply arrived without official acceptance evidence.',
          requestId: submission.requestId,
        }
      } catch (error) {
        if (accepted) return { kind: 'accepted', requestId: submission.requestId }
        if (!dispatched) {
          return {
            ...notDispatchedResult('NATIVE_PROMPT_NOT_DISPATCHED', 'The prompt was not dispatched.'),
            requestId: submission.requestId,
          }
        }
        return {
          kind: 'unknown',
          ...failureOf(error, 'NATIVE_PROMPT_OUTCOME_UNKNOWN', 'The prompt outcome could not be determined.', false),
          requestId: submission.requestId,
        }
      } finally {
        if (!dispatched) submission.abandon()
      }
    }))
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

  async resumeQueue(): Promise<NativeAdmissionResult<undefined>> {
    const admission = this.admission()
    if ('kind' in admission) return admission
    const session = this.binding.session as {
      resumeQueue?: () => Promise<RemoteResult<{ readonly accepted?: unknown }>>
    }
    return await this.track(executeNativeResumeQueue({
      signal: admission.signal,
      ...(typeof session.resumeQueue === 'function' ? { resumeQueue: () => session.resumeQueue!() } : {}),
    }))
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

  /**
   * The ONE dispatch primitive: the generated Remote receiver is called once
   * with the typed ordered attachments. The last currentness check and the
   * actual call share this synchronous stack; no re-admit or yield intervenes.
   * A returned execution or no-match is the settled historical fact and is
   * never reclassified by a later generation change.
   */
  private async execute(
    line: string,
    attachments: readonly CommandSubmitAttachment[],
    admission: { readonly signal: AbortSignal; readonly generation: Generation },
    classify: (error: unknown) => RemoteWriteFailure = classifyPreInvocationWriteFailure,
  ): Promise<NativeCommandExecutionResult> {
    const interrupted = this.recheck(admission.generation)
    if (interrupted !== undefined) return interrupted
    let result: RemoteResult<CommandExecution | undefined>
    try {
      result = await this.state.remote.commands.execute(this.sessionId as SessionId, line, attachments, admission.signal)
    } catch (error) {
      return unknownResult(failureOf(error, 'NATIVE_COMMAND_OUTCOME_UNKNOWN', 'The command outcome could not be determined.', false))
    }
    if (!result.ok) return nativeWriteFailure(classify(result.error))
    if (result.value === undefined) return { kind: 'not-matched' }
    try {
      return { kind: 'completed', ...commandExecutionOf(result.value) }
    } catch {
      return unknownResult({ code: 'NATIVE_INVALID_RESPONSE', message: 'The official command returned an unusable execution.' })
    }
  }

  async command(input: NativeCommandInput): Promise<NativeCommandOutcome> {
    if (typeof input !== 'object' || input === null) {
      throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'command input is required')
    }
    const line = input.line
    requireNonEmpty(line, 'line')
    if (!line.startsWith('/')) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'command line must start with a slash')
    const attachments = captureCommandAttachments(input.attachments)
    const admission = this.admission(input.signal)
    if ('kind' in admission) return admission
    const signal = admission.signal
    // Register the operation before the body runs: a synchronous close during
    // staging must be able to see and drain this operation. The microtask is
    // ownership ordering, not a business terminal signal.
    return await this.track(Promise.resolve().then(async (): Promise<NativeCommandOutcome> => {
      const interruptedAtStart = this.recheck(admission.generation)
      if (interruptedAtStart !== undefined) return interruptedAtStart
      if (signal.aborted) return notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.')
      const inputAttachments = attachments
      // A known native child has no official command-file delivery route.
      // Refuse the whole ordered input before any staging or business dispatch.
      if (this.isKnownNativeChild() && inputAttachments.some(part => part.type === 'file')) {
        return unsupportedResult(
          'NATIVE_COMMAND_SUBAGENT_FILE_UNSUPPORTED',
          'Native command file attachments are not supported for a native child Session.',
        )
      }
      // Closed > stale > caller cancellation > the actual dispatch, rechecked
      // after every real await and immediately before the final dispatch.
      const preDispatchInterruption = (): NativeClosedFailure | NativeStaleFailure | NativeNotDispatchedFailure | undefined => {
        const interrupted = this.recheck(admission.generation)
        if (interrupted !== undefined) return interrupted
        if (signal.aborted) return notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.')
        return undefined
      }
      const ordered: CommandSubmitAttachment[] = []
      try {
        for (const part of inputAttachments) {
          if (part.type === 'image') {
            ordered.push({
              type: 'image',
              mediaType: part.mediaType,
              data: Buffer.from(part.bytes.buffer, part.bytes.byteOffset, part.bytes.byteLength).toString('base64'),
              ...part.name === undefined ? {} : { name: part.name },
            })
            continue
          }
          const beforeStaging = preDispatchInterruption()
          if (beforeStaging !== undefined) return beforeStaging
          const uploaded = await this.state.uploader.upload(this.sessionId, {
            name: part.name,
            byteLength: part.bytes.byteLength,
            source: {
              kind: 'client-stream',
              open: () => (async function* (): AsyncIterable<Uint8Array> { yield part.bytes })(),
            },
          }, signal)
          const afterStaging = preDispatchInterruption()
          if (afterStaging !== undefined) return afterStaging
          ordered.push({ type: 'file', receiptId: uploaded.receiptId })
        }
      } catch (error) {
        const interrupted = this.recheck(admission.generation)
        if (interrupted !== undefined) return interrupted
        if (signal.aborted) return notDispatchedResult('NATIVE_OPERATION_CANCELLED', 'The operation was cancelled before dispatch.')
        return notDispatchedResult(
          remoteFailureCode(error) ?? 'NATIVE_COMMAND_STAGING_FAILED',
          'The command was not dispatched; attachment staging did not return a usable receipt.',
        )
      }
      const beforeDispatch = preDispatchInterruption()
      if (beforeDispatch !== undefined) return beforeDispatch
      return await this.execute(line, ordered, admission)
    }))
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
      const execution = await this.execute(`/permission ${presetId}`, [], admission, classifyConfigurationCommandFailure)
      if (execution.kind === 'not-matched') {
        return unsupportedResult('NATIVE_PERMISSION_COMMAND_UNAVAILABLE', 'The official permission command is not registered.')
      }
      if (execution.kind !== 'completed') return execution
      const commandId = execution.commandId
      if (execution.result.kind === 'error') {
        return unknownResult({ code: 'NATIVE_PERMISSION_COMMAND_OUTCOME_UNKNOWN', message: execution.result.text }, { commandId })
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
      const execution = await this.execute(active ? '/plan' : '/plan off', [], admission, classifyConfigurationCommandFailure)
      if (execution.kind === 'not-matched') {
        return unsupportedResult('NATIVE_PLAN_COMMAND_UNAVAILABLE', 'The official plan command is not registered.')
      }
      if (execution.kind !== 'completed') return execution
      const commandId = execution.commandId
      if (execution.result.kind === 'error') {
        return unknownResult({ code: 'NATIVE_PLAN_COMMAND_OUTCOME_UNKNOWN', message: execution.result.text }, { commandId })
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
    const onLifetimeAbort = (): void => {
      if (released) return
      terminal(this.contributionLost ?? staleResult())
    }
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true })
    offs.push(() => this.lifetime.signal.removeEventListener('abort', onLifetimeAbort))
    offs.push(this.state.generation.subscribe(() => {
      if (released || this.closed || this.state.closed) return
      terminal(staleResult())
    }))
    this.subscriptions.add(release)
    read()
    return release
  }

  private liveInteractionView(): NativeLiveInteractionView {
    const self = this
    const state = this.state
    return {
      get sessionId() { return self.sessionId },
      get binding() { return self.binding },
      get scopeId() { return state.identity.scopeId },
      get instanceId() { return state.identity.instanceId },
      get interactionMode() { return state.interactionMode },
      get handleLifetime() { return self.lifetime.signal },
      get rootLifetime() { return state.lifetime.signal },
      get generation() { return state.generation },
      isHandleClosed() { return self.closed },
      isRootClosed() { return state.closed },
      staleFailure() {
        if (!isInitialGenerationCurrent(state)) return staleResult()
        if (state.sessions.binding(self.sessionId as SessionId) !== self.binding) {
          return { kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' }
        }
        if (self.contributionLost !== undefined) return self.contributionLost
        return undefined
      },
    }
  }

  private liveInteractions(): NativeLiveInteractions {
    const live = this.state.liveInteractions
    if (live === undefined) throw new Error('native-client: the live interaction manager is not installed')
    return live
  }

  readPendingInteractions(
    options?: NativeReadPendingInteractionsOptions,
  ): Promise<NativeCancellableReadResult<NativeObservedInteractionsSnapshot>> {
    return this.track(this.liveInteractions().readPendingInteractions(this.liveInteractionView(), options))
  }

  answerQuestion(
    ref: NativeInteractionRef,
    answer: NativeQuestionAnswer,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult> {
    return this.track(this.liveInteractions().answerQuestion(this.liveInteractionView(), ref, answer, options))
  }

  respondApproval(
    ref: NativeInteractionRef,
    decision: NativeLiveApprovalDecision,
    options?: NativeRespondInteractionOptions,
  ): Promise<NativeInteractionRespondResult> {
    return this.track(this.liveInteractions().respondApproval(this.liveInteractionView(), ref, decision, options))
  }

  close(): Promise<void> {
    return this.beginSettlement('closed')
  }

  /**
   * ONE handle-local contribution ended after ready without an explicit close:
   * latch the stale fact, publish it to the existing observers through their
   * normal terminal path, and run the SAME settlement as an explicit close.
   * The consuming task never awaits this settlement (that would join its own
   * teardown).
   */
  private onContributionEnded(): void {
    if (this.closed || this.state.closed || this.contributionLost !== undefined || this.contributionsRevoked) return
    observeSettled(this.beginSettlement('lost'), () => {})
  }

  private beginSettlement(kind: 'closed' | 'lost'): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    let settle!: () => void
    let fail!: (error: unknown) => void
    this.closePromise = new Promise<void>((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    if (kind === 'closed') this.closed = true
    else this.contributionLost = contributionLostResult()
    this.contributionsRevoked = true
    // The abort is the ONE synchronous invalidation owner: a contribution loss
    // publishes its single stale terminal to existing observers here, while a
    // normal close keeps them silent because `closed` was latched first.
    this.lifetime.abort(new Error(kind === 'closed'
      ? 'native-client: Session closed'
      : 'native-client: scoped contribution ended'))
    // Interaction waiters must re-run their eligibility immediately, before
    // the asynchronous local settlement joins hold consumers.
    this.state.notifyHandles()
    runOwned(kind === 'closed' ? 'native-client: Session close' : 'native-client: Session contribution settlement', async () => {
      await this.settleOwnedSession()
    }, {
      diag: this.state.diag,
      sessionId: () => this.sessionId,
      onResult: () => settle(),
      onError: error => fail(error),
    })
    return this.closePromise
  }

  /**
   * The ONE local settlement: release observers, join/dispose the actual hold
   * streams, drain this handle's operations, then release the exact reference
   * exactly once and remove the handle sets. It never waits for the Host MCP
   * terminal; that responsibility belongs to the Host-entry owner.
   */
  private async settleOwnedSession(): Promise<void> {
    const errors: unknown[] = []
    for (const release of [...this.subscriptions]) {
      try { release() } catch (error) { errors.push(error) }
    }
    this.subscriptions.clear()
    // Withdraw the hold scope FIRST (it aborts the private streams), then join
    // their real local consumption. Never waits for Host MCP retirement.
    this.contributionScope?.revoke()
    errors.push(...await disposeContributionHolds(this.contributionScope?.holds ?? []))
    await Promise.allSettled([...this.operations])
    try { this.releaseReference() } catch (error) { errors.push(error) }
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
  }
}

function createNativeInteractionReceivers(
  state: NativeClientState,
  options: NativeAttachOptions,
): NativeInteractionReceivers {
  let disposed = false
  let pending = 0
  const owned: Array<() => void> = []
  const changed = (): void => { if (!disposed) state.notifyStatus() }

  interface LiveQuestionRecord {
    readonly sessionId: string
    readonly binding: object
    readonly callId: string
    generation: Generation
  }

  interface LiveInvocation {
    readonly sessionId: string
    readonly session: unknown
    readonly binding: object
    readonly official: AbortSignal
    readonly questionRecord: LiveQuestionRecord | undefined
    captured: Generation
  }

  const liveQuestionRecords = new Set<LiveQuestionRecord>()
  const currentBindingHandle = (sessionId: string, binding: object): OwnedNativeSession | undefined =>
    [...(state.handlesBySession.get(sessionId) ?? [])]
      .find(handle => !handle.isClosed && handle.bindingIdentity() === binding && handle.isCurrentBinding())

  const hasLiveQuestion = (sessionId: string, binding: object, callId: string, generation: Generation): boolean =>
    [...liveQuestionRecords].some(record =>
      record.sessionId === sessionId
      && record.binding === binding
      && record.callId === callId
      && record.generation !== undefined
      && Object.is(record.generation, generation))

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
    const mappedAnswers = officialQuestionAnswers(answer)
    if (!continuedFencesValid(reservation) || lifetime.aborted) {
      throw nativeError('NATIVE_INTERACTION_STALE', 'the continued Question answer is no longer current')
    }
    const result = await state.remote.userQuestions.answer(reservation.sessionId as SessionId, callId as ToolCallId, {
      answers: mappedAnswers,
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
        if (hasLiveQuestion(reservation.sessionId, reservation.binding, callId, reservation.generation)
          || !continuedFencesValid(reservation)) return false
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

  const officialAbort = (signal: AbortSignal): unknown =>
    signal.reason ?? new Error('native-client: the official interaction delivery ended')

  const awaitOfficialAbort = (signal: AbortSignal): Promise<never> => {
    if (signal.aborted) return Promise.reject(officialAbort(signal))
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(officialAbort(signal)), { once: true })
    })
  }

  const findHandle = (invocation: LiveInvocation): OwnedNativeSession | undefined =>
    [...(state.handlesBySession.get(invocation.sessionId) ?? [])]
      .find(handle => !handle.isClosed && handle.matchesSession(invocation.session) && handle.isCurrentBinding())

  /**
   * The first authenticated generation is the one admission owner. Before it
   * is published, wait for one real generation notification and capture it
   * exactly once; never treat undefined as a wildcard. Once first admission is
   * known, any replacement or root loss is a permanent local invalidation for
   * this invocation, so only its official signal may end it.
   */
  const admissionOf = (invocation: LiveInvocation): 'admitted' | 'pending' | 'permanent' => {
    if (disposed || state.closed || state.lifetime.signal.aborted) return 'permanent'
    if (state.sessions.binding(invocation.sessionId as SessionId) !== invocation.binding) return 'permanent'
    const initial = state.initialGeneration
    const current = currentGeneration(state)
    if (invocation.captured === undefined) {
      if (initial !== undefined) {
        if (current === undefined) return 'pending'
        if (!Object.is(initial, current)) return 'permanent'
        invocation.captured = initial
      } else if (current !== undefined) {
        invocation.captured = current
      }
    }
    if (initial === undefined) return 'pending'
    if (invocation.captured === undefined) return 'pending'
    if (!Object.is(invocation.captured, initial)) return 'permanent'
    if (!Object.is(invocation.captured, current)) return 'permanent'
    if (invocation.questionRecord !== undefined) invocation.questionRecord.generation = invocation.captured
    return 'admitted'
  }

  const waitForWake = async (invocation: LiveInvocation): Promise<void> => {
    let resolveWake!: () => void
    let settled = false
    let offGeneration: (() => void) | undefined
    const cleanup = (): void => {
      state.handleListeners.delete(wake)
      offGeneration?.()
      state.lifetime.signal.removeEventListener('abort', wake)
      invocation.official.removeEventListener('abort', wake)
    }
    const wake = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolveWake()
    }
    const waiting = new Promise<void>(resolve => { resolveWake = resolve })
    state.handleListeners.add(wake)
    offGeneration = state.generation.subscribe(wake)
    if (settled) {
      offGeneration()
      offGeneration = undefined
    }
    state.lifetime.signal.addEventListener('abort', wake, { once: true })
    invocation.official.addEventListener('abort', wake, { once: true })
    // The caller checked before registration; registration itself cannot run
    // user code, but a synchronous generation subscription may have fired.
    if (invocation.official.aborted || state.closed || disposed || state.lifetime.signal.aborted) wake()
    await waiting
  }

  type AttemptOutcome =
    | { readonly kind: 'result'; readonly value: unknown }
    | { readonly kind: 'error'; readonly error: unknown }
    | { readonly kind: 'retry' }
    | { readonly kind: 'permanent' }

  const attemptClass = (invocation: LiveInvocation, handle: OwnedNativeSession): 'current' | 'retry' | 'permanent' => {
    if (invocation.official.aborted) throw officialAbort(invocation.official)
    const admission = admissionOf(invocation)
    if (admission === 'permanent') return 'permanent'
    if (admission === 'pending') return 'permanent'
    if (handle.isClosed || !handle.isCurrentBinding() || handle.lifetimeSignal().aborted) return 'retry'
    return 'current'
  }

  const runAttempt = async (
    invocation: LiveInvocation,
    handle: OwnedNativeSession,
    invoke: (signal: AbortSignal) => Promise<unknown>,
    convert: (value: unknown) => unknown,
  ): Promise<AttemptOutcome> => {
    const attempt = new AbortController()
    const callbackSignal = AbortSignal.any([
      invocation.official,
      handle.lifetimeSignal(),
      state.lifetime.signal,
      attempt.signal,
    ])
    let offGeneration: (() => void) | undefined
    const check = (): void => {
      if (attempt.signal.aborted) return
      if (invocation.official.aborted || disposed || state.closed || state.lifetime.signal.aborted
        || handle.isClosed || !handle.isCurrentBinding() || handle.lifetimeSignal().aborted
        || admissionOf(invocation) === 'permanent') {
        attempt.abort(new Error('native-client: interaction attempt is no longer eligible'))
      }
    }
    state.handleListeners.add(check)
    offGeneration = state.generation.subscribe(check)
    state.lifetime.signal.addEventListener('abort', check, { once: true })
    invocation.official.addEventListener('abort', check, { once: true })
    handle.lifetimeSignal().addEventListener('abort', check, { once: true })
    try {
      check()
      if (invocation.official.aborted) throw officialAbort(invocation.official)
      const className = attemptClass(invocation, handle)
      if (className === 'permanent') return { kind: 'permanent' }
      if (className === 'retry') return { kind: 'retry' }
      // Invoke synchronously after the final fence: no microtask gap may let
      // a queued close enter the consumer with an already-aborted attempt.
      const callback = (() => {
        try { return Promise.resolve(invoke(callbackSignal)) } catch (error) { return Promise.reject(error) }
      })()
      const value = await abortable(callback, callbackSignal)
      const post = attemptClass(invocation, handle)
      if (post === 'permanent') return { kind: 'permanent' }
      if (post === 'retry') return { kind: 'retry' }
      const converted = convert(value)
      const final = attemptClass(invocation, handle)
      if (final === 'permanent') return { kind: 'permanent' }
      if (final === 'retry') return { kind: 'retry' }
      return { kind: 'result', value: converted }
    } catch (error) {
      if (invocation.official.aborted) throw officialAbort(invocation.official)
      const classified = attemptClass(invocation, handle)
      if (classified === 'permanent') return { kind: 'permanent' }
      if (classified === 'retry') return { kind: 'retry' }
      return { kind: 'error', error }
    } finally {
      // A successful/genuine-error attempt is not a revoke. Do not synthesize
      // an abort here: the public callback signal's abort listeners are live
      // consumer code, and the official invocation is still current.
      state.handleListeners.delete(check)
      offGeneration?.()
      state.lifetime.signal.removeEventListener('abort', check)
      invocation.official.removeEventListener('abort', check)
      handle.lifetimeSignal().removeEventListener('abort', check)
    }
  }

  const serveLive = async <T>(
    invocation: LiveInvocation,
    invoke: (signal: AbortSignal) => Promise<unknown>,
    convert: (value: unknown) => T,
  ): Promise<T> => {
    for (;;) {
      if (invocation.official.aborted) throw officialAbort(invocation.official)
      const admission = admissionOf(invocation)
      if (admission === 'permanent') return await awaitOfficialAbort(invocation.official)
      if (admission === 'pending') {
        await waitForWake(invocation)
        continue
      }
      const handle = findHandle(invocation)
      if (handle === undefined) {
        await waitForWake(invocation)
        continue
      }
      const outcome = await runAttempt(invocation, handle, invoke, convert)
      if (outcome.kind === 'result' || outcome.kind === 'error') {
        // The invocation owner's final synchronous publication fence. The
        // attempt cleanup has completed; only a still-current exact handle may
        // publish either outcome. Success and genuine current error share this
        // classification; only official abort/permanent invalidation defers.
        const publication = attemptClass(invocation, handle)
        if (publication === 'permanent') return await awaitOfficialAbort(invocation.official)
        if (publication === 'retry') continue
        state.liveEventsWire?.finalizeApplicationDelivery(invocation.official)
        if (outcome.kind === 'error') throw outcome.error
        return outcome.value as T
      }
      if (outcome.kind === 'permanent') return await awaitOfficialAbort(invocation.official)
    }
  }

  owned.push(state.remote.$on('user-questions/request', async function (this: Context, request, next) {
    const sessionId = state.sessions.scopeOf(this)
    if (sessionId === undefined || options.onQuestion === undefined) return await next()
    const session = state.sessions.sessionOf(this)
    const binding = state.sessions.binding(sessionId as SessionId)
    if (session === undefined || binding === undefined || binding.session !== session) return await next()
    const official = request.signal
    if (official === undefined) throw new Error('native-client: official Question delivery signal is missing')
    const planIntent = Array.isArray(request.questions)
      ? request.questions.find(question => question.intent?.kind === 'plan-review')?.intent
      : undefined
    const planCallId = planIntent?.kind === 'plan-review' ? planIntent.callId : undefined
    const callId = request.wait?.callId ?? planCallId
    const keyed = typeof callId === 'string'
    const record: LiveQuestionRecord | undefined = keyed
      ? { sessionId, binding, callId, generation: undefined }
      : undefined
    if (record !== undefined) liveQuestionRecords.add(record)
    const invocation: LiveInvocation = {
      sessionId,
      session,
      binding,
      official,
      questionRecord: record,
      captured: currentGeneration(state),
    }
    state.liveEventsWire?.markApplicationDelivery(official)
    pending += 1
    changed()
    try {
      return await serveLive(invocation, signal => options.onQuestion!({
        sessionId,
        ...(keyed ? { callId } : {}),
        timed: request.wait?.timed === true,
        questions: questionItemsOf(request.questions),
        signal,
      }), value => ({ answers: officialQuestionAnswers(value as NativeQuestionAnswer) }))
    } finally {
      if (record !== undefined) liveQuestionRecords.delete(record)
      pending -= 1
      changed()
      continued?.reconcile()
    }
  }))

  owned.push(state.remote.$on('approval/request', async function (this: Context, request, next) {
    const sessionId = state.sessions.scopeOf(this)
    if (sessionId === undefined || options.onApproval === undefined) return await next()
    const session = state.sessions.sessionOf(this)
    const binding = state.sessions.binding(sessionId as SessionId)
    if (session === undefined || binding === undefined || binding.session !== session) return await next()
    const official = request.signal
    if (official === undefined) throw new Error('native-client: official Approval delivery signal is missing')
    const callId = request.callId
    const keyed = typeof callId === 'string'
    const invocation: LiveInvocation = {
      sessionId,
      session,
      binding,
      official,
      questionRecord: undefined,
      captured: currentGeneration(state),
    }
    state.liveEventsWire?.markApplicationDelivery(official)
    pending += 1
    changed()
    try {
      return await serveLive(invocation, signal => options.onApproval!({
        sessionId,
        ...(keyed ? { callId } : {}),
        toolName: request.toolName,
        ...request.reason === undefined ? {} : { reason: request.reason },
        ...request.displayReason === undefined ? {} : { displayReason: request.displayReason },
        signal,
      }), value => {
        if (value !== 'allowed-once' && value !== 'rejected' && value !== 'cancelled' && value !== 'unavailable') {
          throw new TypeError('approval answer: invalid outcome')
        }
        return value
      })
    } finally {
      pending -= 1
      changed()
    }
  }))

  return {
    get pendingCount(): number {
      if (state.mode !== 'remote') return pending
      if (state.closed || state.fatalError !== undefined || !isInitialGenerationCurrent(state)) return 0
      return pending
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const off of owned.splice(0)) off()
      state.notifyHandles()
      changed()
    },
  }
}

function validateNativeInteractionOptions(options: NativeAttachOptions): NativeInteractionMode {
  const interactionMode: NativeInteractionMode = options.interactionMode ?? 'callbacks'
  if (interactionMode !== 'callbacks' && interactionMode !== 'live-query') {
    throw nativeError('NATIVE_CLIENT_INVALID_INPUT', "interactionMode must be 'callbacks' or 'live-query'")
  }
  if (interactionMode === 'live-query' && (options.onQuestion !== undefined || options.onApproval !== undefined)) {
    throw nativeError(
      'NATIVE_CLIENT_INVALID_INPUT',
      "interactionMode 'live-query' cannot be combined with onQuestion or onApproval",
    )
  }
  return interactionMode
}

interface NativeTransportInstallInput {
  readonly context: Context
  readonly diag: Diag
  readonly liveEventsWire: NativeLiveInteractionWire
  readonly rootLifetime: AbortSignal
  readonly startupSignal: AbortSignal | undefined
  readonly onFatal: (error: unknown) => void
}

interface NativeTransportInstallation {
  readonly installed: InstalledLocalClientTransport
}

interface NativeCompositionInput<I extends NativeIdentity> {
  readonly options: NativeAttachOptions
  readonly mode: 'local' | 'remote'
  readonly dshAnchor: string
  readonly dshVersion: string
  readonly profileDir: string
  readonly hostModules: OfficialClientHostModules
  readonly loadedProfile: unknown
  readonly identity: I
  readonly hostPlatform: NativeHostPlatform
  readonly interactionMode: NativeInteractionMode
  readonly releaseRealm: () => void
  readonly installTransport: (input: NativeTransportInstallInput) => Promise<NativeTransportInstallation>
  readonly remoteAuth?: NativeRemoteAuthSession
}

interface NativeClientCompositionResult<I extends NativeIdentity> {
  readonly operations: Omit<NativeClient, 'status' | 'subscribeStatus'>
  readonly status: () => NativeReadResult<NativeClientStatusShape<I>>
  readonly subscribeStatus: (
    listener: (result: NativeReadResult<NativeClientStatusShape<I>>) => void,
  ) => () => void
}

async function attachNativeClientComposition<I extends NativeIdentity>(
  input: NativeCompositionInput<I>,
): Promise<NativeClientCompositionResult<I>> {
  const {
    options,
    mode,
    dshAnchor,
    profileDir,
    hostModules,
    loadedProfile,
    identity,
    hostPlatform,
    interactionMode,
    releaseRealm,
    installTransport,
    remoteAuth,
  } = input
  let cleanupStarted = false
  let cleanupPromise: Promise<void> | undefined
  let context: Context | undefined
  let diag: Diag | undefined
  let loaderFiber: Fiber | undefined
  let installedTransport: InstalledLocalClientTransport | undefined
  let prerequisites: MountedRemoteClientDomainPrerequisites | undefined
  let mountedDomains: MountedRemoteClientDomains | undefined
  let interactions: NativeInteractionReceivers | undefined
  let liveEventsWire: NativeLiveInteractionWire | undefined
  let gate: StartupGate | undefined
  let state: NativeClientState | undefined
  let renewal: RemoteRenewalController | undefined
  let published = false
  let remoteFatalError: unknown
  let remoteFatalReported = false
  let unlinkCallerSignal: (() => void) | undefined
  let beginClose: (reason: Error) => Promise<void> = () => Promise.resolve()
  const rootLifetime = new AbortController()
  const startupAbort = new AbortController()
  const statusListeners = new Set<(result: NativeReadResult<NativeClientStatusShape<I>>) => void>()
  const statusSubscriptions: Array<() => void> = []

  if (mode === 'remote' && options.signal !== undefined) {
    const callerSignal = options.signal
    const abortStartup = (): void => { startupAbort.abort(callerSignal.reason) }
    if (callerSignal.aborted) abortStartup()
    else {
      callerSignal.addEventListener('abort', abortStartup, { once: true })
      unlinkCallerSignal = () => { callerSignal.removeEventListener('abort', abortStartup) }
    }
  }
  const lifecycleSignal = mode === 'remote' ? startupAbort.signal : options.signal
  const throwIfAborted = (): void => {
    if (mode === 'remote') {
      if (remoteFatalError !== undefined) throw remoteFatalError
      startupAbort.signal.throwIfAborted()
    } else {
      options.signal?.throwIfAborted()
    }
  }

  const reportRemoteFatal = (error: unknown): void => {
    if (mode !== 'remote' || remoteFatalReported) return
    remoteFatalReported = true
    remoteFatalError = error
    const failure = error instanceof Error ? error : new Error(String(error))
    if (state !== undefined) {
      state.fatalError = error
      state.closed = true
      rootLifetime.abort(failure)
      state.notifyStatus()
      state.notifyHandles()
    } else {
      rootLifetime.abort(failure)
    }
    startupAbort.abort(failure)
    if (published && state !== undefined) {
      const activeState = state
      runDetached('native-client: remote fatal cleanup', async () => {
        await Promise.resolve()
        await beginClose(failure)
      }, { diag: activeState.diag })
    }
  }

  const onTransportFatal = (error: unknown): void => {
    if (mode === 'remote') {
      reportRemoteFatal(error)
      return
    }
    if (state !== undefined) {
      state.fatalError = error
      state.notifyStatus()
    }
  }

  const cleanup = (reason: Error): Promise<void> => {
    if (cleanupStarted) return cleanupPromise ?? Promise.resolve()
    cleanupStarted = true
    cleanupPromise = completeNativeClientRealm(releaseRealm, async () => {
      const errors: unknown[] = []
      unlinkCallerSignal?.()
      unlinkCallerSignal = undefined
      const fatalTerminal = mode === 'remote' && state?.fatalError !== undefined
      if (state !== undefined) {
        state.closed = true
        const listeners = [...statusListeners]
        statusListeners.clear()
        for (const release of statusSubscriptions.splice(0)) {
          try { release() } catch (error) { errors.push(error) }
        }
        if (!fatalTerminal) {
          const terminal = closedResult()
          for (const listener of listeners) {
            try { listener(terminal as NativeReadResult<NativeClientStatusShape<I>>) } catch (error) {
              state.diag.error('native-client: status listener failed', { error: safeErrorMessage(error) })
            }
          }
        }
        state.lifetime.abort(new Error('native-client: closed'))
        state.notifyHandles()
        for (const release of [...state.rootStreamReleases]) {
          try { await release() } catch (error) { errors.push(error) }
        }
        await Promise.allSettled([...state.operations])
        for (const handle of [...state.handles]) {
          try { await handle.close() } catch (error) { errors.push(error) }
        }
      } else {
        rootLifetime.abort(new Error('native-client: closed'))
      }
      try { interactions?.dispose() } catch (error) { errors.push(error) }
      try { state?.liveInteractions?.dispose() } catch (error) { errors.push(error) }
      try { liveEventsWire?.dispose() } catch (error) { errors.push(error) }
      if (mode === 'remote') {
        if (renewal !== undefined) {
          const current = renewal
          renewal = undefined
          try { await current.dispose() } catch (error) { errors.push(error) }
        }
        if (remoteAuth !== undefined) {
          try { await remoteAuth.dispose() } catch (error) { errors.push(error) }
        }
      }
      try { await installedTransport?.dispose() } catch (error) { errors.push(error) }
      try { await prerequisites?.dispose() } catch (error) { errors.push(error) }
      try { await mountedDomains?.dispose() } catch (error) { errors.push(error) }
      gate?.cancel(reason)
      try { await loaderFiber?.dispose() } catch (error) { errors.push(error) }
      try { await context?.fiber.dispose() } catch (error) { errors.push(error) }
      diag?.dispose()
      if (errors.length > 0) {
        for (const error of errors) mergeCause(reason, error)
        ;(reason as Error & { cleanupFailed?: boolean }).cleanupFailed = true
        throw reason
      }
    })
    return cleanupPromise
  }

  try {
    throwIfAborted()
    const resolution = await hostModules.createRuntimeResolution({ installAnchor: dshAnchor, profile: loadedProfile })
    throwIfAborted()
    context = new hostModules.Context()
    diag = createDiag({ stderrLevel: 'off' })
    const nativeDiag = diag
    const packageFiber = context.plugin(hostModules.PluginPackages as never, { resolution } as never)
    await packageFiber
    throwIfAborted()
    const { mountRemoteClientDomainPrerequisites } = await import('./native-client-domains.ts')
    throwIfAborted()
    loaderFiber = context.plugin(hostModules.Loader as never, {
      baseUrl: pathToFileURL(join(profileDir, 'package.json')).href,
    } as never)
    await loaderFiber
    throwIfAborted()
    const loader = context.get('loader') as OfficialLoader | undefined
    if (loader === undefined) throw new Error('native-client: official Loader did not install')
    gate = createStartupGate()
    loader.builtins['pi-tui-interaction-startup-gate'] = gate.plugin
    await loader.create({ name: 'cordis:pi-tui-interaction-startup-gate' })
    throwIfAborted()
    if (!gate.pending) throw new Error('native-client: interaction startup gate failed before transport install')
    liveEventsWire = createNativeLiveInteractionWire(nativeDiag, {
      collectWaterfall: interactionMode === 'live-query',
    })
    const transportInstall = await installTransport({
      context,
      diag: nativeDiag,
      liveEventsWire,
      rootLifetime: rootLifetime.signal,
      startupSignal: lifecycleSignal,
      onFatal: onTransportFatal,
    })
    installedTransport = transportInstall.installed
    throwIfAborted()
    prerequisites = await mountRemoteClientDomainPrerequisites({ context, dshAnchor })
    throwIfAborted()
    const nativeTransport = installedTransport
    let generationSource: RemoteConnectionGenerationSource
    if (mode === 'remote') {
      const audited = nativeTransport.auditedGeneration
      if (audited === undefined) {
        throw new Error('native-client: the Remote transport did not expose its audited generation source')
      }
      generationSource = audited
    } else {
      generationSource = {
        getSnapshot: () => nativeTransport.connection.generation.getSnapshot(),
        subscribe: listener => nativeTransport.connection.generation.subscribe(listener),
      }
    }
    const handles = new Set<OwnedNativeSession>()
    const handlesBySession = new Map<string, Set<OwnedNativeSession>>()
    const handleListeners = new Set<() => void>()
    const notifyHandles = (): void => { for (const listener of [...handleListeners]) listener() }
    const status = (): NativeReadResult<NativeClientStatusShape<I>> => {
      if (mode === 'remote' && state?.fatalError !== undefined) {
        return unavailableResult('NATIVE_CLIENT_FATAL', 'The authenticated Native Client transport failed.')
      }
      if (state?.closed === true) {
        if (!state.closeCompleted) return closedResult()
        return {
          kind: 'ok',
          value: { transport: 'closed', sessionAccess: 'closed', pendingInteractions: 0, identity },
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
          sessionAccess: state !== undefined && isInitialGenerationCurrent(state) ? 'current' : 'expired',
          pendingInteractions: interactions?.pendingCount ?? 0,
          identity,
        },
      }
    }
    const notifyStatus = (): void => {
      for (const listener of [...statusListeners]) {
        if (!statusListeners.has(listener)) continue
        if (state?.closed === true && !(mode === 'remote' && state.fatalError !== undefined)) continue
        const result = status()
        try { listener(result) } catch (error) { nativeDiag.error('native-client: status listener failed', { error: safeErrorMessage(error) }) }
      }
    }
    const activeState: NativeClientState = {
      sessions: prerequisites.sessions,
      remote: prerequisites.remote,
      jobs: undefined,
      mode,
      hostPlatform,
      interactionMode,
      liveInteractions: undefined,
      transport: nativeTransport,
      uploader: createRemoteFileReceiptUploader(nativeTransport.authenticatedFetch),
      generation: generationSource,
      initialGeneration: undefined,
      identity,
      diag: nativeDiag,
      handles,
      handlesBySession,
      handleListeners,
      lifetime: rootLifetime,
      operations: new Set(),
      rootStreamReleases: new Set(),
      closed: false,
      closeCompleted: false,
      fatalError: undefined,
      notifyStatus,
      notifyHandles,
      ...(mode === 'remote' || interactionMode === 'live-query' ? { liveEventsWire } : {}),
    }
    state = activeState
    if (mode === 'remote') {
      if (remoteAuth === undefined) throw new Error('native-client: remote authentication session is missing')
      liveEventsWire.configureHandoffGuard({
        baseUrl: remoteAuth.baseUrl,
        rawGeneration: nativeTransport.connection.generation,
        auditedGeneration: generationSource,
        isRootClosed: () => activeState.closed,
        isRootFatal: () => activeState.fatalError !== undefined,
      })
    }
    beginClose = (reason: Error): Promise<void> => {
      if (activeState.closePromise !== undefined) return activeState.closePromise
      let settle!: () => void
      let fail!: (error: unknown) => void
      const promise = new Promise<void>((resolve, reject) => {
        settle = resolve
        fail = reject
      })
      activeState.closePromise = promise
      activeState.closed = true
      runOwned('native-client: Client close', async () => {
        await cleanup(reason)
      }, {
        diag: activeState.diag,
        onResult: () => {
          activeState.closeCompleted = true
          settle()
        },
        onError: error => fail(error),
      })
      promise.catch(() => {})
      return promise
    }
    const liveInteractions = createNativeLiveInteractions({
      scopeId: activeState.identity.scopeId,
      instanceId: activeState.identity.instanceId,
      diag: nativeDiag,
      sessions: {
        scopeOf: owner => activeState.sessions.scopeOf(owner as Context),
        sessionOf: owner => activeState.sessions.sessionOf(owner as Context),
        binding: sessionId => activeState.sessions.binding(sessionId as SessionId),
      },
      ...(mode === 'remote'
        ? {
            auditedAdmission: {
              rawGeneration: nativeTransport.connection.generation,
              generation: activeState.generation,
              initialGeneration: () => activeState.initialGeneration,
              isClosed: () => activeState.closed,
              isFatal: () => activeState.fatalError !== undefined,
              wire: liveEventsWire,
            },
          }
        : {}),
      notifyStatus: activeState.notifyStatus,
      on: (event, listener) => activeState.remote.$on(event as never, listener as never) as () => void,
      wire: liveEventsWire,
    })
    activeState.liveInteractions = liveInteractions
    if (interactionMode === 'live-query') {
      liveInteractions.installReceivers()
      interactions = liveInteractions
    } else {
      interactions = createNativeInteractionReceivers(activeState, options)
    }
    const typert = context.get('typert') as unknown as { readonly contexts?: { getClient(id: string): unknown } } | undefined
    const agentResolver = typert?.contexts?.getClient('agent')
    if (!gate.pending || agentResolver === undefined) {
      throw new Error('native-client: Session Agent resolver was not ready before interaction gate release')
    }
    statusSubscriptions.push((nativeTransport.connection.state as unknown as { subscribe(listener: () => void): () => void }).subscribe(notifyStatus))
    statusSubscriptions.push(generationSource.subscribe(notifyStatus))
    gate.release()
    const localTransport = await import('./local-transport.ts')
    if (mode === 'remote') {
      const transportReady = localTransport.awaitLocalTransportReady(nativeTransport, {
        ...(lifecycleSignal === undefined ? {} : { signal: lifecycleSignal }),
      })
      const domainsReady = prerequisites.complete({
        ...(lifecycleSignal === undefined ? {} : { signal: lifecycleSignal }),
      })
      let firstFailure: unknown
      let failureSeen = false
      const recordFailure = (error: unknown): never => {
        if (!failureSeen) {
          failureSeen = true
          firstFailure = error
        }
        startupAbort.abort(error)
        throw error
      }
      const [transportResult, domainsResult] = await Promise.allSettled([
        transportReady.catch(error => recordFailure(error)),
        domainsReady.catch(error => recordFailure(error)),
      ])
      if (domainsResult.status === 'fulfilled') {
        mountedDomains = domainsResult.value
        prerequisites = undefined
      }
      if (remoteFatalError !== undefined) throw remoteFatalError
      if (failureSeen) throw firstFailure
      if (transportResult.status === 'rejected') throw transportResult.reason
      if (domainsResult.status === 'rejected') throw domainsResult.reason
      if (mountedDomains === undefined) throw new Error('native-client: Remote Domain completion did not settle')
    } else {
      await localTransport.awaitLocalTransportReady(nativeTransport, {
        ...(lifecycleSignal === undefined ? {} : { signal: lifecycleSignal }),
      })
      mountedDomains = await prerequisites.complete({
        ...(lifecycleSignal === undefined ? {} : { signal: lifecycleSignal }),
      })
      prerequisites = undefined
    }
    activeState.jobs = mountedDomains.jobs
    activeState.carrierError = mountedDomains.workspaceStream.carrierError
    activeState.initialGeneration = mountedDomains.initialGeneration
    throwIfAborted()
    if (mode === 'remote') {
      if (remoteFatalError !== undefined) throw remoteFatalError
      const initial = activeState.initialGeneration
      if (initial === undefined
        || !Object.is(currentGeneration(activeState), initial)
        || !Object.is(nativeTransport.connection.generation.getSnapshot(), initial)) {
        throw nativeError('NATIVE_GENERATION_STALE', 'the first authenticated Connection generation was replaced before the Native Client was published')
      }
    } else if (!isInitialGenerationCurrent(activeState)) {
      throw nativeError('NATIVE_GENERATION_STALE', 'the first authenticated Connection generation was replaced before the Native Client was published')
    }
    if (mode === 'remote') {
      if (remoteAuth === undefined) throw new Error('native-client: remote authentication session is missing')
      const remoteAccess = (mountedDomains.remote as unknown as {
        readonly piTuiRemoteAccess?: {
          getLoginUrl(request?: { readonly baseUrl?: string }): Promise<RemoteResult<{ readonly url: string }>>
        }
      }).piTuiRemoteAccess
      renewal = remoteAuth.startRenewal({
        getLoginUrl: remoteAccess === undefined
          ? async () => { throw new Error('the Host does not provide the piTuiRemoteAccess namespace') }
          : request => remoteAccess.getLoginUrl(request),
        generation: activeState.generation,
        onAuthFailure: error => { reportRemoteFatal(error) },
        diag: nativeDiag,
        signal: activeState.lifetime.signal,
      })
      if (remoteFatalError !== undefined) throw remoteFatalError
      throwIfAborted()
      if (!Object.is(currentGeneration(activeState), activeState.initialGeneration)
        || !Object.is(nativeTransport.connection.generation.getSnapshot(), activeState.initialGeneration)) {
        throw nativeError('NATIVE_GENERATION_STALE', 'the first authenticated Connection generation was replaced before the Native Client was published')
      }
    }
    activeState.notifyHandles()
    published = true
    const nativeFileListRead: NativeFileListReadDeps = {
      admitRootRead: signal => admitRootRead(activeState, signal),
      rootResourceTarget: sessionId => rootResourceTarget(activeState, sessionId),
      awaitRootRead,
      rootReadCandidate,
      finalizeRootRead: (admission, candidate) => finalizeRootRead(activeState, admission, candidate),
      hasList: () => typeof activeState.remote.workspaceFiles?.list === 'function',
      list: (sessionId, location, signal) =>
        activeState.remote.workspaceFiles.list(sessionId as SessionId, location, signal),
    }
    const nativeSchedule: NativeScheduleDeps = {
      admitRootRead: signal => admitRootRead(activeState, signal),
      awaitRootRead,
      rootReadCandidate,
      finalizeRootRead: (admission, candidate) => finalizeRootRead(activeState, admission, candidate),
      get closed() { return activeState.closed },
      lifetime: activeState.lifetime,
      generation: activeState.generation,
      schedule: activeState.remote.schedule as unknown as NativeScheduleRemoteNamespace | undefined,
    }
    const nativeMcpSource: NativeMcpSource = {
      mcpManager: activeState.remote.mcpManager,
      generation: activeState.generation,
      lifetime: activeState.lifetime.signal,
      isClosed: () => activeState.closed,
    }
    const nativeMcpProbeRead: NativeMcpProbeDeps = {
      admitRootRead: signal => admitRootRead(activeState, signal),
      hasProbe: () => typeof nativeMcpSource.mcpManager?.probe === 'function',
      probe: (name, signal) => nativeMcpSource.mcpManager!.probe!(name, signal),
      awaitRootRead,
      rootReadCandidate,
      finalizeRootRead: (admission, candidate) => finalizeRootRead(activeState, admission, candidate),
    }
    const subscribeStatus = (
      listener: (result: NativeReadResult<NativeClientStatusShape<I>>) => void,
    ): (() => void) => {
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
    }
    const operations: Omit<NativeClient, 'status' | 'subscribeStatus'> = {
      listSessions: readOptions => trackClientOperation(activeState, (async () => {
        const admission = admitRootRead(activeState, readOptions?.signal)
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
      searchSessions: (query, readOptions) => trackClientOperation(activeState, readRootSessionSearch(activeState, query, readOptions)),
      readSessionInfo: (sessionId, readOptions) => trackClientOperation(activeState, readRootSessionInfo(activeState, sessionId, readOptions?.signal)),
      readSessionState: (sessionId, readOptions) => trackClientOperation(activeState, readRootSessionState(activeState, sessionId, readOptions?.signal)),
      waitSession: (sessionId, readOptions) => trackClientOperation(activeState, readRootSessionWait(activeState, sessionId, readOptions)),
      listWorkspaces: () => trackClientOperation(activeState, readNativeWorkspaceBaseline({
        follow: signal => activeState.remote.workspace.follow(signal),
        generation: activeState.generation,
        lifetime: activeState.lifetime.signal,
        isClosed: () => activeState.closed,
      }, error => readFailure(error, false))),
      readSession: (sessionId, readOptions) => trackClientOperation(activeState, readRootHistory(activeState, sessionId, readOptions)),
      readFile: (sessionId, input) => trackClientOperation(activeState, readRootFile(activeState, sessionId, input)),
      listFiles: (sessionId, input) => trackClientOperation(activeState, listRootFiles(sessionId, input, nativeFileListRead)),
      readScheduleDeliveryLimits: readOptions => trackClientOperation(
        activeState,
        readRootScheduleDeliveryLimits(nativeSchedule, readOptions),
      ),
      scheduleCatalog: readOptions => trackClientOperation(activeState, readRootScheduleCatalog(nativeSchedule, readOptions)),
      listSchedules: scheduleInput => trackClientOperation(activeState, readRootScheduleList(nativeSchedule, scheduleInput)),
      readSchedule: (scheduleId, readOptions) => trackClientOperation(
        activeState,
        readRootSchedule(nativeSchedule, scheduleId, readOptions),
      ),
      readScheduleHistory: (scheduleId, scheduleInput) => trackClientOperation(
        activeState,
        readRootScheduleHistory(nativeSchedule, scheduleId, scheduleInput),
      ),
      createSchedule: scheduleInput => trackClientOperation(activeState, createRootSchedule(nativeSchedule, scheduleInput)),
      editSchedule: (scheduleId, scheduleInput) => trackClientOperation(
        activeState,
        editRootSchedule(nativeSchedule, scheduleId, scheduleInput),
      ),
      runSchedule: (scheduleId, readOptions) => trackClientOperation(
        activeState,
        runRootSchedule(nativeSchedule, scheduleId, readOptions),
      ),
      listMcpServers: readOptions => trackClientOperation(activeState, listNativeMcpServers(nativeMcpSource, readOptions)),
      probeMcpServer: (name, readOptions) => trackClientOperation(
        activeState,
        probeNativeMcpServer(name, readOptions, nativeMcpProbeRead),
      ),
      restartMcpServer: (name, readOptions) => trackClientOperation(
        activeState,
        restartNativeMcpServer(name, readOptions, nativeMcpSource),
      ),
      readAttachment: (sessionId, attachment, readOptions) => trackClientOperation(
        activeState,
        readRootAttachment(activeState, sessionId, attachment, readOptions),
      ),
      observeJobs: (sessionId, listener) => observeRootJobs(activeState, sessionId, listener),
      followJob: (sessionId, jobId, followOptions) => {
        requireNonEmpty(sessionId, 'sessionId')
        requireNonEmpty(jobId, 'jobId')
        if (followOptions?.from !== undefined && (!Number.isSafeInteger(followOptions.from) || followOptions.from < 0)) {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'job follow offset is invalid')
        }
        return new NativeJobFollow(activeState, sessionId, jobId, followOptions)
      },
      stopJob: (sessionId, jobId) => trackClientOperation(activeState, (async () => {
        requireNonEmpty(sessionId, 'sessionId')
        requireNonEmpty(jobId, 'jobId')
        if (activeState.closed) return closedResult()
        if (currentGeneration(activeState) === undefined) {
          return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        }
        const target = rootResourceTarget(activeState, sessionId)
        if (target !== undefined) return target
        return await settleWrite(
          () => abortable(activeState.remote.job.kill({
            sessionId: sessionId as SessionId,
            jobId: jobId as JobWireId,
          }), activeState.lifetime.signal),
          'accepted',
          jobStopValueOf,
          classifyJobStopFailure,
        )
      })()),
      resolvePrompt: (sessionId, requestId, resolveOptions) => trackClientOperation(
        activeState,
        resolveRootPrompt(activeState, sessionId, requestId, resolveOptions),
      ),
      createWorkspace: path => trackClientOperation(activeState, (async () => {
        requireNonEmpty(path, 'path')
        if (activeState.mode === 'remote') {
          if (!isFullyQualifiedHostWorkspacePath(activeState.hostPlatform, path)) {
            throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'workspace path must be a fully qualified Host path')
          }
        } else if (!isAbsolute(path)) {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'workspace path must be absolute')
        }
        if (activeState.closed) return closedResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        return await settleWrite(
          () => abortable(activeState.remote.workspace.create({ path }), activeState.lifetime.signal),
          'committed',
          workspaceCreateResultOf,
          classifyPreInvocationWriteFailure,
        )
      })()),
      updateWorkspaceEnvironment: (environmentId, resources) => trackClientOperation(activeState, (() => {
        const workspace = activeState.remote.workspace as unknown as {
          readonly updateEnvironment?: (request: {
            readonly environmentId: string
            readonly resources: readonly NativeWorkspaceEnvironmentResource[]
          }) => Promise<RemoteResult<{ readonly environment: unknown }>>
        }
        return updateNativeWorkspaceEnvironment(environmentId, resources, {
          get closed() { return activeState.closed },
          lifetime: activeState.lifetime,
          generation: activeState.generation,
          isValidWorkspacePath: path => activeState.mode === 'remote'
            ? isFullyQualifiedHostWorkspacePath(activeState.hostPlatform, path)
            : isAbsolute(path),
          ...(typeof workspace.updateEnvironment === 'function'
            ? { updateEnvironment: request => workspace.updateEnvironment!(request) }
            : {}),
        })
      })()),
      checkWorkspaceEnvironmentResources: (resources, readOptions) => trackClientOperation(activeState, (() => {
        const workspace = activeState.remote.workspace as unknown as {
          readonly checkResources?: (request: {
            readonly resources: readonly NativeWorkspaceEnvironmentResource[]
          }) => Promise<RemoteResult<unknown>>
        }
        return checkNativeWorkspaceEnvironmentResources(resources, readOptions, {
          admitRootRead: signal => admitRootRead(activeState, signal),
          awaitRootRead,
          rootReadCandidate,
          finalizeRootRead: (admission, candidate) => finalizeRootRead(activeState, admission, candidate),
          hasCheckResources: () => typeof workspace.checkResources === 'function',
          checkResources: request => workspace.checkResources!(request),
        })
      })()),
      createSession: sessionInput => trackClientOperation(activeState, (async () => {
        if (activeState.closed) return closedResult()
        const workspaceId = sessionInput?.workspaceId
        const cwd = sessionInput?.cwd
        if (workspaceId !== undefined && cwd !== undefined) {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'createSession accepts workspaceId or cwd, not both')
        }
        if (workspaceId !== undefined) requireNonEmpty(workspaceId, 'workspaceId')
        if (cwd !== undefined) {
          const valid = typeof cwd === 'string' && cwd !== '' && !cwd.includes('\0')
            && (activeState.mode === 'remote'
              ? isHostAbsolutePath(activeState.hostPlatform, cwd)
              : isAbsolute(cwd))
          if (!valid) throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'cwd must be an absolute Host path')
        }
        if (sessionInput?.agentPreset !== undefined) requireNonEmpty(sessionInput.agentPreset, 'agentPreset')
        const requestedSessionId = sessionInput?.sessionId === undefined ? `session-${randomUUID()}` : requireNonEmpty(sessionInput.sessionId, 'sessionId')
        if (currentGeneration(activeState) === undefined) {
          return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        }
        try {
          const sessionId = await abortable(activeState.sessions.create({
            ...workspaceId === undefined ? {} : { workspaceId: workspaceId as WorkspaceId },
            ...cwd === undefined ? {} : { cwd },
            sessionId: requestedSessionId as SessionId,
            ...sessionInput?.agentPreset === undefined ? {} : { agentPreset: sessionInput.agentPreset },
          }), activeState.lifetime.signal)
          if (sessionId === '') return unknownResult({ code: 'NATIVE_INVALID_RESPONSE', message: 'The official Session create returned an empty identity.' }, { requestedSessionId })
          return { kind: 'committed', value: { sessionId } }
        } catch (error) {
          const officialError = sessionCreateRpcErrorOf(error)
          const publishedId = publishedSessionIdOfCreateError(officialError)
          if (publishedId !== undefined) {
            return {
              kind: 'published-with-error',
              sessionId: publishedId,
              code: 'session/workspace-attach-failed',
              message: 'The Session was published but its workspace attachment failed.',
              requestedSessionId,
            }
          }
          const code = remoteFailureCode(officialError)
          if (code !== undefined && (code === 'workspace/not-found' || GATEWAY_PRE_INVOCATION_CODES.has(code))) {
            return rejectedResult({ code, message: 'The official Session create refused the request.' })
          }
          return unknownResult(
            { code: code ?? 'NATIVE_SESSION_CREATE_UNKNOWN', message: 'The Session create outcome could not be determined.' },
            { requestedSessionId },
          )
        }
      })()),
      forkSession: (sourceSessionId, forkOptions) => trackClientOperation(activeState, executeNativeForkSession(activeState, sourceSessionId, forkOptions)),
      setSessionArchived: (sessionId, archived) => trackClientOperation(activeState, (async () => {
        requireNonEmpty(sessionId, 'sessionId')
        if (typeof archived !== 'boolean') {
          throw nativeError('NATIVE_CLIENT_INVALID_INPUT', 'archived must be a boolean')
        }
        if (activeState.closed) return closedResult()
        if (currentGeneration(activeState) === undefined) {
          return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        }
        return await settleWrite(
          () => abortable(archived
            ? activeState.remote.workspace.archiveSession({ sessionId: sessionId as SessionId })
            : activeState.remote.workspace.unarchiveSession({ sessionId: sessionId as SessionId }),
          activeState.lifetime.signal),
          'committed',
          value => ({ archivedSessionIds: nativeSessionIdListOf(value.archivedSessionIds, 'Session archive result') }),
          error => classifySessionArchiveFailure(error, archived),
        )
      })()),
      openSession: (sessionId, openOptions) => trackClientOperation(activeState, (async () => {
        requireNonEmpty(sessionId, 'sessionId')
        const contributions = captureContributionOptions(openOptions)
        if (activeState.closed) return closedResult()
        if (!isInitialGenerationCurrent(activeState)) return staleResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        const rawSource = activeState.transport.connection.generation
        const rawAtRetain = activeState.mode === 'remote' ? rawSource.getSnapshot() : undefined
        if (activeState.mode === 'remote' && rawAtRetain === undefined) {
          return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        }
        const reference = activeState.sessions.retain(sessionId as SessionId, {
          source: 'controllerOperation',
          signal: activeState.lifetime.signal,
        })
        let acquisition: NativeContributionAcquisition | undefined
        let referenceTransferred = false
        let referenceReleased = false
        let referenceRetired = false
        let rawUnsubscribe: (() => void) | undefined
        let releaseFailure: unknown
        const releaseReferenceOnce = (): void => {
          if (referenceReleased) return
          referenceReleased = true
          const off = rawUnsubscribe
          rawUnsubscribe = undefined
          off?.()
          reference.release()
        }
        const retireReference = (): void => {
          if (referenceRetired || referenceReleased) return
          referenceRetired = true
          try { releaseReferenceOnce() } catch (error) { releaseFailure ??= error }
        }
        const releaseOwnedReference = (): void => {
          try { releaseReferenceOnce() } catch (error) { releaseFailure ??= error }
          if (releaseFailure !== undefined) {
            const error = releaseFailure
            releaseFailure = undefined
            throw error
          }
        }
        try {
          if (activeState.mode === 'remote') {
            const checkRaw = (): void => {
              if (referenceRetired) return
              const rawNow = rawSource.getSnapshot()
              if (rawNow === undefined || !Object.is(rawNow, rawAtRetain)) retireReference()
            }
            rawUnsubscribe = rawSource.subscribe(checkRaw)
            checkRaw()
            if (referenceRetired) return staleResult()
          }
          const binding = await abortable(reference.ready, activeState.lifetime.signal)
          if (referenceRetired) return staleResult()
          if (activeState.closed) return closedResult()
          if (activeState.mode === 'remote') {
            const rawNow = rawSource.getSnapshot()
            if (rawNow === undefined || !Object.is(rawNow, rawAtRetain)) return staleResult()
          }
          if (!Object.is(captured, currentGeneration(activeState)) || !isInitialGenerationCurrent(activeState)) {
            return staleResult()
          }
          if (activeState.sessions.binding(sessionId as SessionId) !== binding) {
            return { kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' }
          }
          const snapshot = binding.session.getSnapshot()
          if (snapshot.openState !== 'open') {
            return unavailableResult('NATIVE_SESSION_OPEN_FAILED', 'The official Session history open did not complete.')
          }
          const historyAddress = snapshot.subagent === null
            ? ordinaryAddress(sessionId)
            : knownSubagentAddress(snapshot.subagent.address)
          if (contributions.systemPromptAppend !== undefined || contributions.mcpServers !== undefined) {
            acquisition = await acquireNativeContributions(activeState, sessionId, contributions, captured, binding)
          }
          if (referenceRetired || activeState.closed || !Object.is(captured, currentGeneration(activeState))
            || !isInitialGenerationCurrent(activeState)
            || activeState.sessions.binding(sessionId as SessionId) !== binding) {
            if (acquisition !== undefined) {
              acquisition.revoke()
              await disposeContributionHolds(acquisition.holds)
              acquisition = undefined
            }
            if (activeState.closed) return closedResult()
            return referenceRetired || !Object.is(captured, currentGeneration(activeState))
              || !isInitialGenerationCurrent(activeState)
              ? staleResult()
              : { kind: 'stale', code: 'NATIVE_BINDING_STALE', message: 'The owned Session binding is no longer current.' }
          }
          const handle = new OwnedNativeSession(
            activeState,
            reference,
            binding,
            historyAddress,
            acquisition,
            releaseOwnedReference,
          )
          referenceTransferred = true
          activeState.handles.add(handle)
          const siblings = activeState.handlesBySession.get(sessionId) ?? new Set<OwnedNativeSession>()
          siblings.add(handle)
          activeState.handlesBySession.set(sessionId, siblings)
          activeState.notifyHandles()
          acquisition = undefined
          if (activeState.closed || handle.isClosed || !handle.isCurrentBinding()
            || !Object.is(captured, currentGeneration(activeState))
            || !isInitialGenerationCurrent(activeState)
            || activeState.sessions.binding(sessionId as SessionId) !== binding) {
            await handle.close()
            return activeState.closed ? closedResult() : staleResult()
          }
          return { kind: 'ok', value: handle }
        } catch (error) {
          if (acquisition !== undefined) {
            acquisition.revoke()
            await disposeContributionHolds(acquisition.holds)
          }
          if (activeState.closed) return closedResult()
          if (referenceRetired || !isInitialGenerationCurrent(activeState)) return staleResult()
          if (error instanceof NativeContributionAcquireError) return error.failure
          return unknownResult(
            failureOf(error, 'NATIVE_SESSION_OPEN_UNKNOWN', 'The Session open outcome could not be determined.', false),
            { requestedSessionId: sessionId },
          )
        } finally {
          if (!referenceTransferred) releaseOwnedReference()
        }
      })()),
      readConfiguration: (sessionId, readOptions) => trackClientOperation(activeState, readRootConfiguration(activeState, sessionId, readOptions?.signal)),
      readSessionPolicy: (sessionId, readOptions) => trackClientOperation(activeState, readRootSessionPolicy(activeState, sessionId, readOptions?.signal)),
      readSubagentModelSettings: readOptions => trackClientOperation(
        activeState,
        readRootSubagentModelSettings(activeState, readOptions),
      ),
      setSubagentModelSettings: settingsInput => trackClientOperation(
        activeState,
        writeRootSubagentModelSettings(activeState, settingsInput),
      ),
      modelCatalog: () => trackClientOperation(activeState, (async () => {
        if (activeState.closed) return closedResult()
        const captured = currentGeneration(activeState)
        if (captured === undefined) return unavailableResult('NATIVE_DISCONNECTED', 'No authenticated Host generation is current.')
        const result = await settleRead(
          () => abortable(activeState.remote.models.catalog(), activeState.lifetime.signal),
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
      close: () => beginClose(new Error('native-client: closed')),
    }
    return { operations, status, subscribeStatus }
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

export async function attachNativeClient(options: NativeAttachOptions): Promise<NativeClient> {
  options.signal?.throwIfAborted()
  const interactionMode = validateNativeInteractionOptions(options)
  validateNodeAndPlatform()
  const { anchor: dshAnchor, version: dshVersion } = validateDshAnchor(options.dshAnchor)
  const readKernel = (pid: number) => readKernelProcess(pid, dshAnchor)
  const { packageRoot, manifest: ownManifest } = installedPackageFromEntry(import.meta.url)
  const profile = requireNonEmpty(options.profile, 'profile')
  validateProfileName(profile)
  await validateNativeClientDshCompatibility(ownManifest, dshAnchor, dshVersion, profile)
  if (options.expectedScopeId !== undefined) requireNonEmpty(options.expectedScopeId, 'expectedScopeId')
  if (options.expectedInstanceId !== undefined) requireNonEmpty(options.expectedInstanceId, 'expectedInstanceId')
  options.signal?.throwIfAborted()
  const releaseRealm = reserveNativeClientRealm()
  let compositionInput: NativeCompositionInput<NativeHostIdentity>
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
      dshVersion,
      ...(typeof ownManifest.version === 'string' && ownManifest.version !== '' ? { bundleVersion: ownManifest.version } : {}),
    }, dshAnchor)
    if (options.expectedScopeId !== undefined && scope.scopeId !== options.expectedScopeId) {
      throw nativeError('NATIVE_CLIENT_SCOPE_MISMATCH', 'the resolved profile scope does not match expectedScopeId')
    }
    const record = readLocalRecord(scope, dshAnchor)
    if (record === undefined) throw nativeError('NATIVE_CLIENT_HOST_UNAVAILABLE', 'the target Host is not running')
    if (inspectHostProcess(record, undefined, readKernel) !== 'alive') throw nativeError('NATIVE_CLIENT_HOST_STALE', 'the target Host process is not alive')
    if (options.expectedInstanceId !== undefined && record.instanceId !== options.expectedInstanceId) {
      throw nativeError('NATIVE_CLIENT_INSTANCE_MISMATCH', 'the target Host instance does not match expectedInstanceId')
    }
    assertClientHostCompatible(record, scope)
    const host = await authenticateLocalHost(record, scope, options.signal, dshAnchor)
    assertRecordedHostKernelIdentityCurrent(host.identity, readKernel)
    options.signal?.throwIfAborted()
    const loadedProfile = hostModules.loadProfileDirectory('native-client', profileDir, dshAnchor)
    options.signal?.throwIfAborted()
    const hostPlatform: NativeHostPlatform = process.platform === 'win32'
      ? 'win32'
      : process.platform === 'darwin'
        ? 'darwin'
        : 'linux'
    compositionInput = {
      options,
      mode: 'local',
      dshAnchor,
      dshVersion,
      profileDir,
      hostModules,
      loadedProfile,
      identity: projectIdentity(host.identity),
      hostPlatform,
      interactionMode,
      releaseRealm,
      installTransport: async installInput => {
        const localTransport = await import('./local-transport.ts')
        const installed = await localTransport.installLocalTransport(installInput.context, {
          dshAnchor,
          host,
          scope,
          diag: installInput.diag,
          ...(installInput.startupSignal === undefined ? {} : { signal: installInput.startupSignal }),
          ...(interactionMode === 'live-query' ? { liveEventsObserver: installInput.liveEventsWire } : {}),
          onFatal: installInput.onFatal,
        })
        return { installed }
      },
    }
  } catch (error) {
    releaseRealm()
    throw error
  }
  const result = await attachNativeClientComposition(compositionInput)
  return {
    ...result.operations,
    status: result.status,
    subscribeStatus: result.subscribeStatus,
  }
}

export async function attachRemoteNativeClient(options: NativeRemoteAttachOptions): Promise<NativeRemoteClient> {
  options.signal?.throwIfAborted()
  const interactionMode = validateNativeInteractionOptions(options)
  validateNodeAndPlatform()
  const { anchor: dshAnchor, version: dshVersion } = validateDshAnchor(options.dshAnchor)
  const { manifest: ownManifest } = installedPackageFromEntry(import.meta.url)
  const profile = requireNonEmpty(options.profile, 'profile')
  validateProfileName(profile)
  await validateNativeClientDshCompatibility(ownManifest, dshAnchor, dshVersion, profile)
  if (options.expectedScopeId !== undefined) requireNonEmpty(options.expectedScopeId, 'expectedScopeId')
  if (options.expectedInstanceId !== undefined) requireNonEmpty(options.expectedInstanceId, 'expectedInstanceId')
  const baseUrl = canonicalRemoteBaseUrl(options.baseUrl)
  options.signal?.throwIfAborted()
  const releaseRealm = reserveNativeClientRealm()
  let compositionInput: NativeCompositionInput<NativeRemoteHostIdentity>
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
    const auth = await authenticateRemoteClient({
      policy: 'native-attach',
      dshAnchor,
      dshVersion,
      dshHome,
      baseUrl,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (options.expectedScopeId !== undefined && auth.identity.scopeId !== options.expectedScopeId) {
      throw new LocalScopeError('HOST_IDENTITY_MISMATCH', 'the authenticated Host scope does not match expectedScopeId')
    }
    if (options.expectedInstanceId !== undefined && auth.identity.instanceId !== options.expectedInstanceId) {
      throw new LocalScopeError('HOST_IDENTITY_MISMATCH', 'the authenticated Host instance does not match expectedInstanceId')
    }
    options.signal?.throwIfAborted()
    const loadedProfile = hostModules.loadProfileDirectory('native-client', profileDir, dshAnchor)
    options.signal?.throwIfAborted()
    compositionInput = {
      options,
      mode: 'remote',
      dshAnchor,
      dshVersion,
      profileDir,
      hostModules,
      loadedProfile,
      identity: projectRemoteIdentity(auth.identity),
      hostPlatform: auth.identity.hostPlatform,
      interactionMode,
      releaseRealm,
      remoteAuth: auth,
      installTransport: async installInput => {
        const localTransport = await import('./local-transport.ts')
        const installed = await localTransport.installLocalTransport(installInput.context, {
          mode: 'remote',
          baseUrl: auth.baseUrl,
          cookieSource: auth.cookieSource,
          dshVersion,
          expectedIdentity: auth.identity,
          admission: 'audited',
          rootLifetime: installInput.rootLifetime,
          dshAnchor,
          diag: installInput.diag,
          signal: installInput.startupSignal,
          liveEventsObserver: installInput.liveEventsWire,
          onFatal: installInput.onFatal,
        })
        return { installed }
      },
    }
  } catch (error) {
    releaseRealm()
    throw error
  }
  const result = await attachNativeClientComposition(compositionInput)
  return {
    ...result.operations,
    status: result.status,
    subscribeStatus: result.subscribeStatus,
  }
}

export async function loginNativeRemote(options: {
  readonly dshAnchor: string
  readonly profile: string
  readonly baseUrl: string
  readonly signal?: AbortSignal
  readonly relogin?: boolean
}): Promise<{ readonly kind: 'persisted' | 'already-authenticated'; readonly identity: NativeRemoteHostIdentity }> {
  const signalAborted = (): boolean => options.signal?.aborted === true
  if (signalAborted()) throw new RemoteLoginCancelledError()
  validateNodeAndPlatform()
  const { anchor: dshAnchor, version: dshVersion } = validateDshAnchor(options.dshAnchor)
  const { manifest: ownManifest } = installedPackageFromEntry(import.meta.url)
  const profile = requireNonEmpty(options.profile, 'profile')
  validateProfileName(profile)
  await validateNativeClientDshCompatibility(ownManifest, dshAnchor, dshVersion, profile)
  const baseUrl = canonicalRemoteBaseUrl(options.baseUrl)
  if (signalAborted()) throw new RemoteLoginCancelledError()
  const hostModules = await loadOfficialClientHost(dshAnchor)
  if (signalAborted()) throw new RemoteLoginCancelledError()
  const dshHome = hostModules.resolveDshHome()
  const profileDir = hostModules.resolveProfileDir(profile, dshHome)
  try {
    hostModules.readProfileManifest('native-client', profileDir)
  } catch {
    throw nativeError('NATIVE_CLIENT_PROFILE_NOT_INITIALIZED', 'the official profile is not initialized')
  }
  const auth = await authenticateRemoteClient({
    policy: 'native-login',
    dshAnchor,
    dshVersion,
    dshHome,
    baseUrl,
    ...(options.relogin === true ? { relogin: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  return {
    kind: auth.loginOutcome,
    identity: projectRemoteIdentity(auth.identity),
  }
}

export async function logoutNativeRemote(options: {
  readonly dshAnchor: string
  readonly profile: string
  readonly baseUrl: string
  readonly signal?: AbortSignal
}): Promise<'removed' | 'absent'> {
  const { anchor: dshAnchor } = validateDshAnchor(options.dshAnchor)
  const profile = requireNonEmpty(options.profile, 'profile')
  validateProfileName(profile)
  const baseUrl = canonicalRemoteBaseUrl(options.baseUrl)
  return await logoutRemoteCredential({
    dshAnchor,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }, baseUrl)
}
