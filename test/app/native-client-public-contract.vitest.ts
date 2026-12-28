/**
 * Public headless entry contract for NAF-1.
 *
 * The package subpath is the compatibility surface: a consumer must be able to
 * import the typed factory from `@xmoon76/dsh-pi-tui/native-client` without
 * reaching the TUI, a second Store closure or a Host-owned service object.
 * Runtime business evidence belongs to the installed integration candidate.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, describe } from 'vitest'
import ts from 'typescript'
import type {
  NativeAdmissionResult,
  NativeAttachOptions,
  NativeApprovalOutcome,
  NativeCancellableReadResult,
  NativeClient,
  NativeClientStatus,
  NativeCommandAttachment,
  NativeCommandExecution,
  NativeCommandInput,
  NativeCommandOutcome,
  NativeCommandResult,
  NativeCreateResult,
  NativeFileBytes,
  NativeFileDirectoryEntry,
  NativeFileDirectoryListing,
  NativeFileListInput,
  NativeFileReadInput,
  NativeForkResult,
  NativeForkSessionOptions,
  NativeForkSessionValue,
  NativeHostIdentity,
  NativeImageAttachmentRef,
  NativeInteractionMode,
  NativeInteractionRef,
  NativeInteractionRespondResult,
  NativeJob,
  NativeLiveApprovalDecision,
  NativeObservedApproval,
  NativeObservedInteraction,
  NativeObservedInteractionsSnapshot,
  NativeObservedQuestion,
  NativeReadPendingInteractionsOptions,
  NativeRespondInteractionOptions,
  NativeJobChunk,
  NativeJobFollowFrame,
  NativeJsonValue,
  NativeMcpAuthorizationReason,
  NativeMcpCloseResult,
  NativeMcpProbeFailure,
  NativeMcpProbeResult,
  NativeMcpProbeSuccess,
  NativeMcpRestartResult,
  NativeMcpServerStatus,
  NativeMcpServerView,
  NativeModelCatalog,
  NativeMutationResult,
  NativeNotDispatchedFailure,
  NativeOpenResult,
  NativeOpenSessionOptions,
  NativeScopedMcpEntry,
  NativeScopedMcpServer,
  NativePendingSubmission,
  NativePermissionCatalog,
  NativePresetRoster,
  NativePromptInput,
  NativePromptResolution,
  NativePromptResolutionOptions,
  NativePromptResolutionResult,
  NativePromptResult,
  NativeQuestionAnswer,
  NativeQuestionItem,
  NativeQuestionRequest,
  NativeReadFailure,
  NativeReadOptions,
  NativeReadResult,
  NativeRemoteAttachOptions,
  NativeRemoteClient,
  NativeRemoteClientStatus,
  NativeRemoteHostIdentity,
  NativeRootHistoryOptions,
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
  NativeSession,
  NativeSessionChange,
  NativeSessionConfiguration,
  NativeSessionEvent,
  NativeSessionEventEntry,
  NativeSessionHistoryWindow,
  NativeSessionInfo,
  NativeSessionProjections,
  NativeSessionArchiveResult,
  NativeSessionSnapshot,
  NativeSessionView,
  NativeSessionPolicyRead,
  NativeSubagentAllowedModelRoute,
  NativeSubagentModelSelection,
  NativeSubagentModelSettings,
  NativeSubagentModelSettingsExpected,
  NativeSubagentModelSettingsInput,
  NativeSubagentModelSettingsMutationResult,
  NativeSessionQueuedItem,
  NativeSessionSearchArchived,
  NativeSessionSearchOptions,
  NativeSessionSearchProgressState,
  NativeSessionSearchResult,
  NativeSessionState,
  NativeSessionSummary,
  NativeSessionWaitResult,
  NativeSkillDescriptor,
  NativeStoredImage,
  NativeUnknownFailure,
  NativeWaitOptions,
  NativeWorkspace,
  NativeWorkspaceEnvironment,
  NativeWorkspaceEnvironmentCheckResult,
  NativeWorkspaceEnvironmentResource,
  NativeWorkspaceRoster,
  NativeWorkspaceSummary,
} from '../../src/app/remote-process/native-client.ts'
import {
  attachNativeClient,
  attachRemoteNativeClient,
  loginNativeRemote,
  logoutNativeRemote,
  NATIVE_CLIENT_API_VERSION,
} from '../../src/app/remote-process/native-client.ts'
import { createNativeContinuedQuestionReceiver } from '../../src/app/remote-process/native-client-continued.ts'
import { abortable } from '../../src/app/remote-process/native-client-operations.ts'
import { completeNativeClientRealm, reserveNativeClientRealm } from '../../src/app/remote-process/native-client-realm.ts'
import { readNativeWorkspaceBaseline } from '../../src/app/remote-process/native-client-workspace.ts'
import {
  nativeContributionOpenFailure,
  nativePromptWriteFailure,
  nativeWriteFailure,
} from '../../src/app/remote-process/native-client-write-result.ts'
import { publishedSessionIdOfCreateError } from '../../src/app/remote-process/session-create-facts.ts'
import { classifyRemoteWriteFailure } from '../../src/runtime/remote/write-failure.ts'

const packageRoot = join(import.meta.dirname, '..', '..')

type AssertAssignable<A, B> = A extends B ? true : never
type AssertEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
type UnknownOf<T> = Extract<T, { readonly kind: 'unknown' }>

const _attachOptionsShape: AssertAssignable<NativeAttachOptions, {
  readonly dshAnchor: string
  readonly profile: string
  readonly expectedScopeId?: string
  readonly expectedInstanceId?: string
  readonly signal?: AbortSignal
}> = true
const _packageRootRemoved: AssertEqual<'packageRoot' extends keyof NativeAttachOptions ? true : false, false> = true
const _remoteIdentityShape: AssertEqual<NativeRemoteHostIdentity, {
  readonly kind: 'remote'
  readonly scopeId: string
  readonly instanceId: string
  readonly protocol: string
  readonly dshVersion: string
  readonly bundleVersion: string
  readonly buildId: string
  readonly hostPlatform: 'linux' | 'darwin' | 'win32'
}> = true
const _remoteAttachShape: AssertAssignable<NativeRemoteAttachOptions, NativeAttachOptions & {
  readonly baseUrl: string
}> = true
const _remoteAttachHasOnlyOneAddedField: AssertEqual<
  Exclude<keyof NativeRemoteAttachOptions, keyof NativeAttachOptions>,
  'baseUrl'
> = true
const _remoteStatusShape: AssertEqual<
  NativeRemoteClientStatus,
  Omit<NativeClientStatus, 'identity'> & { readonly identity: NativeRemoteHostIdentity }
> = true
const _remoteClientShape: AssertAssignable<NativeRemoteClient, Omit<NativeClient, 'status' | 'subscribeStatus'> & {
  status(): NativeReadResult<NativeRemoteClientStatus>
  subscribeStatus(listener: (result: NativeReadResult<NativeRemoteClientStatus>) => void): () => void
}> = true
const _loginRemoteSignature: AssertAssignable<typeof loginNativeRemote, (options: {
  readonly dshAnchor: string
  readonly profile: string
  readonly baseUrl: string
  readonly signal?: AbortSignal
  readonly relogin?: boolean
}) => Promise<{ readonly kind: 'persisted' | 'already-authenticated'; readonly identity: NativeRemoteHostIdentity }>> = true
const _logoutRemoteSignature: AssertAssignable<typeof logoutNativeRemote, (options: {
  readonly dshAnchor: string
  readonly profile: string
  readonly baseUrl: string
  readonly signal?: AbortSignal
}) => Promise<'removed' | 'absent'>> = true
const _attachRemoteSignature: AssertAssignable<typeof attachRemoteNativeClient, (
  options: NativeRemoteAttachOptions,
) => Promise<NativeRemoteClient>> = true
const _clientShape: AssertAssignable<NativeClient, {
  status(): NativeReadResult<NativeClientStatus>
  subscribeStatus(listener: (result: NativeReadResult<NativeClientStatus>) => void): () => void
  listSessions(options?: NativeReadOptions): Promise<NativeCancellableReadResult<readonly NativeSessionSummary[]>>
  searchSessions(query: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionSearchResult>>
  readSessionInfo(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionInfo>>
  readSessionState(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionState>>
  waitSession(sessionId: string, options?: NativeWaitOptions): Promise<NativeCancellableReadResult<NativeSessionWaitResult>>
  listWorkspaces(): Promise<NativeReadResult<NativeWorkspaceRoster>>
  readSession(sessionId: string, options?: NativeRootHistoryOptions): Promise<NativeCancellableReadResult<unknown>>
  readFile(sessionId: string, input: NativeFileReadInput): Promise<NativeCancellableReadResult<NativeFileBytes>>
  listFiles(sessionId: string, input: NativeFileListInput): Promise<NativeCancellableReadResult<NativeFileDirectoryListing>>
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
  createWorkspace(path: string): Promise<NativeMutationResult<unknown>>
  createSession(input?: {
    readonly workspaceId?: string
    readonly cwd?: string
    readonly sessionId?: string
    readonly agentPreset?: string
  }): Promise<NativeCreateResult>
  setSessionArchived(sessionId: string, archived: boolean): Promise<NativeMutationResult<NativeSessionArchiveResult>>
  readSubagentModelSettings(options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSubagentModelSettings>>
  setSubagentModelSettings(input: NativeSubagentModelSettingsInput): Promise<NativeSubagentModelSettingsMutationResult>
  openSession(sessionId: string): Promise<NativeOpenResult>
  readConfiguration(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionConfiguration>>
  readSessionPolicy(sessionId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeSessionPolicyRead>>
  modelCatalog(): Promise<NativeReadResult<NativeModelCatalog>>
  listPresets(): Promise<NativeReadResult<NativePresetRoster>>
  permissionCatalog(): Promise<NativeReadResult<NativePermissionCatalog>>
  close(): Promise<void>
}> = true
const _sessionShape: AssertAssignable<NativeSession, {
  snapshot(): NativeReadResult<unknown>
  history(): Promise<NativeReadResult<unknown>>
  subscribe(listener: (result: NativeReadResult<unknown>) => void): () => void
  prompt(input: NativePromptInput): Promise<NativePromptResult>
  cancel(): Promise<NativeAdmissionResult<undefined>>
  updateQueue(itemId: string, action: { readonly kind: 'remove' }): Promise<NativeAdmissionResult<undefined>>
  rename(title: string): Promise<NativeMutationResult<{ readonly title: string; readonly seq: number }>>
  selectModel(input: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }): Promise<NativeMutationResult<unknown>>
  selectPreset(presetId: string): Promise<NativeMutationResult<string>>
  selectPermissionPreset(presetId: string): Promise<NativeMutationResult<unknown>>
  selectPlanMode(active: boolean): Promise<NativeMutationResult<unknown>>
  commands(): Promise<NativeReadResult<unknown>>
  command(input: NativeCommandInput): Promise<NativeCommandOutcome>
  skills(): Promise<NativeReadResult<readonly NativeSkillDescriptor[]>>
  observeSubagents(listener: (result: NativeReadResult<unknown>) => void): () => void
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
}> = true
const _interactionModeShape: AssertEqual<
  NativeAttachOptions['interactionMode'],
  'callbacks' | 'live-query' | undefined
> = true
const _interactionRefShape: AssertEqual<NativeInteractionRef, {
  readonly scopeId: string
  readonly instanceId: string
  readonly sessionId: string
  readonly kind: 'question' | 'approval'
  readonly eventId: string
  readonly callId?: string
}> = true
const _interactionRefHasNoPrivateWireIdentity: AssertEqual<
  Extract<'clientId' | 'cookie' | 'Cookie' | 'agent' | 'agentId', keyof NativeInteractionRef>,
  never
> = true
const _observedQuestionShape: AssertAssignable<NativeObservedQuestion, {
  readonly ref: NativeInteractionRef & { readonly kind: 'question' }
  readonly timed?: boolean
  readonly questions: readonly NativeQuestionItem[]
}> = true
const _observedApprovalShape: AssertAssignable<NativeObservedApproval, {
  readonly ref: NativeInteractionRef & { readonly kind: 'approval' }
  readonly toolName: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
}> = true
const _observedSnapshotCompleteness: AssertEqual<
  NativeObservedInteractionsSnapshot['completeness'],
  'observed-only'
> = true
const _observedInteractions: AssertEqual<NativeObservedInteraction, NativeObservedQuestion | NativeObservedApproval> = true
const _liveApprovalDecision: AssertEqual<NativeLiveApprovalDecision, 'allowed-once' | 'rejected'> = true
const _respondResultKinds: AssertEqual<
  NativeInteractionRespondResult['kind'],
  | 'acknowledged-unconfirmed'
  | 'not-observed'
  | 'revoked'
  | 'not-dispatched'
  | 'rejected'
  | 'unsupported'
  | 'unavailable'
  | 'stale'
  | 'closed'
  | 'unknown'
> = true
const _respondHasNoWinnerClaim: AssertEqual<
  Extract<NativeInteractionRespondResult, { readonly kind: 'accepted' | 'won' }>,
  never
> = true
const _skillDescriptorShape: AssertAssignable<NativeSkillDescriptor, {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly modelInvocable: boolean
}> = true
const _workspaceSummaryShape: AssertAssignable<NativeWorkspaceSummary, {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}> = true
const _workspaceRosterShape: AssertAssignable<NativeWorkspaceRoster, {
  readonly items: readonly NativeWorkspaceSummary[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
}> = true
const _workspaceRosterIsNotBareArray:
  AssertEqual<NativeWorkspaceRoster extends readonly unknown[] ? true : false, false> = true
const _workspaceShape: AssertEqual<NativeWorkspace, {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly environmentId?: string
}> = true
const _workspaceEnvironmentResourceShape: AssertEqual<NativeWorkspaceEnvironmentResource, {
  readonly kind: 'dir'
  readonly path: string
}> = true
const _workspaceEnvironmentShape: AssertEqual<NativeWorkspaceEnvironment, {
  readonly environmentId: string
  readonly resources: readonly NativeWorkspaceEnvironmentResource[]
}> = true
const _workspaceEnvironmentCheckShape: AssertEqual<NativeWorkspaceEnvironmentCheckResult, {
  readonly unavailable: readonly NativeWorkspaceEnvironmentResource[]
}> = true
const _workspaceSummaryEnvironmentShape: AssertEqual<
  Pick<NativeWorkspaceSummary, 'environmentId' | 'additionalPaths'>,
  { readonly environmentId?: string; readonly additionalPaths?: readonly string[] }
> = true
const _updateWorkspaceEnvironmentMethod: AssertEqual<
  NativeClient['updateWorkspaceEnvironment'],
  (
    environmentId: string,
    resources: readonly NativeWorkspaceEnvironmentResource[],
  ) => Promise<NativeMutationResult<NativeWorkspaceEnvironment>>
> = true
const _checkWorkspaceEnvironmentResourcesMethod: AssertEqual<
  NativeClient['checkWorkspaceEnvironmentResources'],
  (
    resources: readonly NativeWorkspaceEnvironmentResource[],
    options?: NativeReadOptions,
  ) => Promise<NativeCancellableReadResult<NativeWorkspaceEnvironmentCheckResult>>
> = true
const _workspaceEnvironmentUpdateUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeClient['updateWorkspaceEnvironment']>>> ? true : false,
  false
> = true
const _archiveResultShape: AssertAssignable<NativeSessionArchiveResult, {
  readonly archivedSessionIds: readonly string[]
}> = true
const _subagentSelectionShape: AssertAssignable<NativeSubagentModelSelection, {
  readonly enabled: boolean
  readonly allowedModels: readonly NativeSubagentAllowedModelRoute[]
}> = true
const _subagentSettingsShape: AssertAssignable<NativeSubagentModelSettings, {
  readonly effective: NativeSubagentModelSelection
  readonly inherited: NativeSubagentModelSelection
  readonly writable: boolean
  readonly revision: number
  readonly expected: NativeSubagentModelSettingsExpected
}> = true
const _settingsExpectedIsOpaque: AssertEqual<NativeSubagentModelSettingsExpected extends number ? true : false, false> = true
const _settingsExpectedIsNotNullable:
  AssertEqual<null extends NativeSubagentModelSettingsExpected ? true : false, false> = true
const _settingsInputShape: AssertAssignable<NativeSubagentModelSettingsInput, {
  readonly expected: NativeSubagentModelSettingsExpected
  readonly enabled: boolean
  readonly allowedModels: readonly NativeSubagentAllowedModelRoute[]
}> = true
const _settingsExpectedRequiredOnWrite:
  AssertEqual<{ readonly enabled: boolean; readonly allowedModels: readonly NativeSubagentAllowedModelRoute[] } extends NativeSubagentModelSettingsInput ? true : false, false> = true
const _settingsNumericRevisionIsNotACapture: AssertEqual<{
  readonly enabled: boolean
  readonly allowedModels: readonly NativeSubagentAllowedModelRoute[]
  readonly expected: number
} extends NativeSubagentModelSettingsInput ? true : false, false> = true
const _settingsMutationKinds: AssertEqual<NativeSubagentModelSettingsMutationResult['kind'],
  'confirmed' | 'accepted-unverified' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'> = true
const _settingsConfirmedCarriesFreshSettings: AssertAssignable<
  Extract<NativeSubagentModelSettingsMutationResult, { readonly kind: 'confirmed' }>,
  { readonly value: NativeSubagentModelSettings }
> = true
const _settingsConfirmedHasNoFailureCode: AssertEqual<
  'code' extends keyof Extract<NativeSubagentModelSettingsMutationResult, { readonly kind: 'confirmed' }> ? true : false,
  false
> = true
const _settingsAcceptedUnverifiedHasNoValue: AssertEqual<
  'value' extends keyof Extract<NativeSubagentModelSettingsMutationResult, { readonly kind: 'accepted-unverified' }> ? true : false,
  false
> = true
const _settingsAcceptedUnverifiedCarriesFailure: AssertAssignable<
  Extract<NativeSubagentModelSettingsMutationResult, { readonly kind: 'accepted-unverified' }>,
  { readonly code: string; readonly message: string }
> = true
const _readKinds: AssertEqual<NativeReadResult<string>['kind'],
  'ok' | 'rejected' | 'unsupported' | 'unavailable' | 'stale' | 'closed'> = true
const _mutationKinds: AssertEqual<NativeMutationResult<string>['kind'],
  'committed' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'> = true
const _admissionKinds: AssertEqual<NativeAdmissionResult<undefined>['kind'],
  'accepted' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'> = true
const _readHasNoWriteKinds:
  AssertEqual<Extract<NativeReadResult<string>, { readonly kind: 'accepted' | 'committed' | 'unknown' }>, never> = true
const _mutationHasNoOk: AssertEqual<Extract<NativeMutationResult<string>, { readonly kind: 'ok' }>, never> = true
const _admissionHasNoCommitted:
  AssertEqual<Extract<NativeAdmissionResult<undefined>, { readonly kind: 'ok' | 'committed' }>, never> = true
const _commandInputShape: AssertAssignable<NativeCommandInput, {
  readonly line: string
  readonly attachments?: readonly NativeCommandAttachment[]
  readonly signal?: AbortSignal
}> = true
const _commandAttachmentHasNoText:
  AssertEqual<Extract<NativeCommandAttachment, { readonly type: 'text' }>, never> = true
const _commandOutcomeKinds: AssertEqual<NativeCommandOutcome['kind'],
  'not-matched' | 'completed' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed' | 'not-dispatched'> = true
const _commandOutcomeHasNoCommittedOrAcceptedWrapper: AssertEqual<
  Extract<NativeCommandOutcome, { readonly kind: 'committed' | 'accepted' | 'ok' }>,
  never
> = true
const _commandCompletedCarriesActualExecution: AssertEqual<
  Extract<NativeCommandOutcome, { readonly kind: 'completed' }>,
  { readonly kind: 'completed' } & NativeCommandExecution
> = true
const _commandExecutionShape: AssertAssignable<NativeCommandExecution, {
  readonly commandId: string
  readonly result: NativeCommandResult
}> = true
const _commandResultKinds: AssertEqual<NativeCommandResult['kind'], 'success' | 'error'> = true
const _commandNotMatchedHasNoCommandId: AssertEqual<
  'commandId' extends keyof Extract<NativeCommandOutcome, { readonly kind: 'not-matched' }> ? true : false,
  false
> = true
const _commandUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<NativeCommandOutcome> ? true : false,
  false
> = true
const _commandOldStringSignatureRetired: AssertEqual<
  NativeSession['command'] extends (line: string) => Promise<unknown> ? true : false,
  false
> = true
const _createPartialIdRequired: AssertAssignable<
  Extract<NativeCreateResult, { readonly kind: 'published-with-error' }>,
  { readonly sessionId: string; readonly code: string; readonly message: string }
> = true
const _baseUnknownHasNoCorrelation: AssertEqual<
  Extract<'requestedSessionId' | 'commandId', keyof NativeUnknownFailure>,
  never
> = true
const _createUnknownRequiresRequestedId: AssertEqual<
  { readonly kind: 'unknown'; readonly code: string; readonly message: string } extends NativeCreateResult ? true : false,
  false
> = true
/** The opt-in request is additive: the public options are closed readonly DTOs. */
const _openOptionsShape: AssertAssignable<NativeOpenSessionOptions, {
  readonly systemPromptAppend?: string
  readonly mcpServers?: readonly NativeScopedMcpServer[]
}> = true
const _scopedMcpServerShape: AssertAssignable<NativeScopedMcpServer, {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: readonly NativeScopedMcpEntry[]
} | {
  readonly name: string
  readonly type: 'http'
  readonly url: string
  readonly headers: readonly NativeScopedMcpEntry[]
}> = true
const _openAcceptsOptions: AssertAssignable<
  NativeClient['openSession'],
  (sessionId: string, options?: NativeOpenSessionOptions) => Promise<NativeOpenResult>
> = true
const _openUnsupportedArm: AssertAssignable<
  { readonly kind: 'unsupported'; readonly code: string; readonly message: string },
  NativeOpenResult
> = true
const _openUnknownRequiresRequestedId: AssertEqual<
  { readonly kind: 'unknown'; readonly code: string; readonly message: string } extends NativeOpenResult ? true : false,
  false
> = true
const _createUnknownRequestedShape: AssertAssignable<
  { readonly kind: 'unknown'; readonly code: string; readonly message: string; readonly requestedSessionId: string },
  NativeCreateResult
> = true
const _forkSessionOptionsShape: AssertEqual<NativeForkSessionOptions, {
  readonly atSeq?: number
  readonly signal?: AbortSignal
}> = true
const _forkSessionValueShape: AssertEqual<NativeForkSessionValue, { readonly sessionId: string }> = true
const _forkResultKinds: AssertEqual<NativeForkResult['kind'],
  'committed' | 'published-with-error' | 'not-dispatched' | 'rejected' | 'unsupported' | 'unavailable' | 'closed' | 'unknown'> = true
const _forkResultHasNoStale: AssertEqual<Extract<NativeForkResult, { readonly kind: 'stale' }>, never> = true
const _forkCommittedShape: AssertAssignable<
  Extract<NativeForkResult, { readonly kind: 'committed' }>,
  { readonly value: NativeForkSessionValue }
> = true
const _forkPublishedShape: AssertAssignable<
  Extract<NativeForkResult, { readonly kind: 'published-with-error' }>,
  { readonly sessionId: string; readonly workspaceId?: string; readonly code: string; readonly message: string }
> = true
const _forkPublishedWorkspaceOptional: AssertEqual<
  {} extends Pick<Extract<NativeForkResult, { readonly kind: 'published-with-error' }>, 'workspaceId'> ? true : false,
  true
> = true
const _forkPublishedWorkspaceType: AssertEqual<
  Extract<NativeForkResult, { readonly kind: 'published-with-error' }>['workspaceId'],
  string | undefined
> = true
const _forkUnknownHasNoRequestedSessionId: AssertEqual<
  Extract<'requestedSessionId', keyof UnknownOf<NativeForkResult>>,
  never
> = true
const _forkMethodShape: AssertEqual<
  NativeClient['forkSession'],
  (sourceSessionId: string, options?: NativeForkSessionOptions) => Promise<NativeForkResult>
> = true
const _openUnknownRequestedShape: AssertAssignable<
  { readonly kind: 'unknown'; readonly code: string; readonly message: string; readonly requestedSessionId: string },
  NativeOpenResult
> = true
const _mutationUnknownHasNoRequestedId: AssertEqual<
  Extract<'requestedSessionId', keyof UnknownOf<NativeMutationResult<unknown>>>,
  never
> = true
const _mutationUnknownHasNoCommandId: AssertEqual<
  Extract<'commandId', keyof UnknownOf<NativeMutationResult<unknown>>>,
  never
> = true
const _permissionUnknownExposesCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['selectPermissionPreset']>>> ? true : false,
  true
> = true
const _permissionUnknownCommandIdType: AssertEqual<
  UnknownOf<Awaited<ReturnType<NativeSession['selectPermissionPreset']>>>['commandId'],
  string | undefined
> = true
const _planUnknownExposesCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['selectPlanMode']>>> ? true : false,
  true
> = true
const _planUnknownCommandIdType: AssertEqual<
  UnknownOf<Awaited<ReturnType<NativeSession['selectPlanMode']>>>['commandId'],
  string | undefined
> = true
const _renameUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['rename']>>> ? true : false,
  false
> = true
const _modelUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['selectModel']>>> ? true : false,
  false
> = true
const _presetUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['selectPreset']>>> ? true : false,
  false
> = true
const _workspaceUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeClient['createWorkspace']>>> ? true : false,
  false
> = true
const _cancelUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['cancel']>>> ? true : false,
  false
> = true
const _queueUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['updateQueue']>>> ? true : false,
  false
> = true
const _catalogEntryRemoved: AssertEqual<'catalog' extends keyof NativeClient ? true : false, false> = true
const _sessionConfigurationRemoved: AssertEqual<'configuration' extends keyof NativeSession ? true : false, false> = true
const _configurationHasNoPolicy: AssertEqual<'policy' extends keyof NativeSessionConfiguration ? true : false, false> = true
const _policyIsReadyOnly: AssertEqual<NativeSessionPolicyRead['kind'], 'ready'> = true
const _cancellableReadKinds: AssertEqual<NativeCancellableReadResult<string>['kind'],
  'ok' | 'rejected' | 'unsupported' | 'unavailable' | 'stale' | 'closed' | 'not-dispatched'> = true
const _plainReadHasNoNotDispatched:
  AssertEqual<Extract<NativeReadResult<string>, { readonly kind: 'not-dispatched' }>, never> = true
const _readOptionsShape: AssertAssignable<NativeReadOptions, { readonly signal?: AbortSignal }> = true
const _waitOptionsShape: AssertAssignable<NativeWaitOptions, {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly afterSeq?: number
  readonly maxMessages?: number
}> = true
const _rootHistoryOptionsShape: AssertAssignable<NativeRootHistoryOptions, {
  readonly beforeSeq?: number
  readonly throughSeq?: number
  readonly maxMessages?: number
  readonly signal?: AbortSignal
}> = true
const _summaryHasAgentAvailable: AssertAssignable<NativeSessionSummary, { readonly agentAvailable: boolean }> = true
const _sessionInfoShape: AssertAssignable<NativeSessionInfo, {
  readonly sessionId: string
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSessionId?: string
  readonly isSeeded: boolean
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}> = true
const _searchShape: AssertEqual<NativeSessionSearchResult, {
  readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
  readonly hasMore: boolean
  readonly available: boolean
  readonly complete: boolean
  readonly progressState?: NativeSessionSearchProgressState
}> = true
const _searchOptionsShape: AssertEqual<NativeSessionSearchOptions, {
  readonly signal?: AbortSignal
  readonly archived?: NativeSessionSearchArchived
  readonly expanded?: boolean
  readonly seen?: readonly string[]
  readonly continuation?: boolean
}> = true
const _searchArchivedShape: AssertEqual<NativeSessionSearchArchived, 'exclude' | 'include' | 'only'> = true
const _searchProgressShape: AssertEqual<NativeSessionSearchProgressState, 'indexing' | 'settled' | 'failed'> = true
const _searchSessionsMethod: AssertEqual<
  NativeClient['searchSessions'],
  (
    query: string,
    options?: NativeSessionSearchOptions,
  ) => Promise<NativeCancellableReadResult<NativeSessionSearchResult>>
> = true
const _resumeQueueMethod: AssertEqual<
  NativeSession['resumeQueue'],
  () => Promise<NativeAdmissionResult<undefined>>
> = true
const _remoteClientInheritsAdditions: AssertEqual<
  Pick<NativeRemoteClient, 'searchSessions' | 'updateWorkspaceEnvironment' | 'checkWorkspaceEnvironmentResources'>,
  Pick<NativeClient, 'searchSessions' | 'updateWorkspaceEnvironment' | 'checkWorkspaceEnvironmentResources'>
> = true
const _resumeQueueUnknownHasNoCommandId: AssertEqual<
  'commandId' extends keyof UnknownOf<Awaited<ReturnType<NativeSession['resumeQueue']>>> ? true : false,
  false
> = true
const _queuedItemShape: AssertAssignable<NativeSessionQueuedItem, {
  readonly id: string
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: string
  readonly content: readonly NativeJsonValue[]
}> = true
const _sessionStateShape: AssertAssignable<NativeSessionState, {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly NativeSessionQueuedItem[] | null
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[]
}> = true
const _waitResultShape: AssertAssignable<NativeSessionWaitResult, {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: NativeSessionState
  readonly output: { readonly records: readonly NativeSessionEventEntry[]; readonly truncated: boolean }
}> = true
const _configurationShape: AssertAssignable<NativeSessionConfiguration, {
  readonly modelSelection?: { readonly lastUsed: unknown; readonly next: unknown }
  readonly currentModel?: unknown
  readonly agentPreset?: string | null
  readonly title?: string | null
  readonly permissions?: { readonly currentValue: string }
  readonly plan?: { readonly active: boolean; readonly pending: boolean }
}> = true
const _promptResolutionOptionsShape: AssertAssignable<NativePromptResolutionOptions, {
  readonly maxMessages?: number
  readonly pageLimit?: number
  readonly signal?: AbortSignal
}> = true
const _promptResolutionAcceptedCorrelation: AssertAssignable<
  Extract<NativePromptResolutionResult, { readonly kind: 'accepted' }>,
  { readonly requestId: string; readonly value: NativePromptResolution }
> = true
const _promptResolutionUnknownCorrelation: AssertAssignable<
  Extract<NativePromptResolutionResult, { readonly kind: 'unknown' }>,
  { readonly requestId: string; readonly code: string; readonly message: string }
> = true
const _sessionResolvePromptRemoved: AssertEqual<'resolvePrompt' extends keyof NativeSession ? true : false, false> = true
const _promptResolutionResultShape: AssertAssignable<NativePromptResolutionResult, {
  readonly kind: 'accepted' | 'unknown' | 'not-dispatched' | 'rejected' | 'unsupported' | 'unavailable' | 'stale' | 'closed'
  readonly requestId?: string
}> = true
const _questionShape: AssertAssignable<NativeQuestionItem, {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}> = true
const _questionHasNoPrompt: AssertEqual<'prompt' extends keyof NativeQuestionItem ? true : false, false> = true
const _questionAnswerShape: AssertAssignable<NativeQuestionAnswer, {
  readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[]
}> = true
const _questionAnswerHasNoText: AssertEqual<'text' extends keyof NativeQuestionAnswer['answers'][number] ? true : false, false> = true
const _questionRequestShape: AssertAssignable<NativeQuestionRequest, {
  readonly sessionId: string
  readonly callId?: string
  readonly timed?: boolean
  readonly questions: readonly NativeQuestionItem[]
  readonly signal?: AbortSignal
}> = true
const _approvalOutcomes: AssertEqual<NativeApprovalOutcome, 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> = true
const _promptBytes: AssertAssignable<NativePromptInput['content'][number], {
  readonly type: 'text'; readonly text: string
} | {
  readonly type: 'image'; readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly bytes: Uint8Array; readonly name?: string
} | {
  readonly type: 'file'; readonly name: string; readonly bytes: Uint8Array
}> = true
const _promptInputOnRequestId: AssertEqual<NonNullable<NativePromptInput['onRequestId']>, (requestId: string) => void> = true
const _promptInputOnRequestIdOptional: AssertEqual<undefined extends NativePromptInput['onRequestId'] ? true : false, true> = true
const _promptInputWithoutCallback: AssertAssignable<{
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
}, NativePromptInput> = true
const _promptAcceptedRequestIdRequired: AssertEqual<
  Extract<NativePromptResult, { readonly kind: 'accepted' }>['requestId'],
  string
> = true
const _promptUnknownRequestIdRequired: AssertEqual<
  Extract<NativePromptResult, { readonly kind: 'unknown' }>['requestId'],
  string
> = true
const _promptRejectedRequestIdOptional: AssertEqual<
  Extract<NativePromptResult, { readonly kind: 'rejected' }>['requestId'],
  string | undefined
> = true
const _promptNotDispatchedRequestIdOptional: AssertEqual<
  Extract<NativePromptResult, { readonly kind: 'not-dispatched' }>['requestId'],
  string | undefined
> = true
const _promptResolutionFailureHasNoRequestId: AssertEqual<
  'requestId' extends keyof Extract<NativePromptResolutionResult, { readonly kind: 'not-dispatched' }> ? true : false,
  false
> = true
const _pendingImagePreviewOptional: AssertEqual<{} extends Pick<Extract<NativePendingSubmission['attachments'][number], { readonly type: 'image' }>['value'], 'previewUrl'> ? true : false, true> = true
const _eventDataTyped: AssertAssignable<NativeSessionEvent['data'], NativeJsonValue> = true
const _identityKernel: AssertAssignable<NativeHostIdentity['kernel'], {
  readonly platform: 'linux'; readonly hostStarttime: string
} | {
  readonly platform: 'darwin'; readonly pid: number; readonly bootUUID: string; readonly uniqueId: string
}> = true

const _changeKinds: AssertEqual<NativeSessionChange['kind'], 'baseline' | 'state' | 'append' | 'settle-assistant'> = true
const _baselineHasNoEntries: AssertEqual<'entries' extends keyof Extract<NativeSessionChange, { readonly kind: 'baseline' }> ? true : false, false> = true
const _stateHasNoEntries: AssertEqual<'entries' extends keyof Extract<NativeSessionChange, { readonly kind: 'state' }> ? true : false, false> = true
const _appendCarriesEntries: AssertAssignable<Extract<NativeSessionChange, { readonly kind: 'append' }>, {
  readonly entries: readonly NativeSessionEventEntry[]
}> = true
const _settleOptionalEntry: AssertAssignable<Extract<NativeSessionChange, { readonly kind: 'settle-assistant' }>, {
  readonly attemptId: string
  readonly entry?: NativeSessionEventEntry
}> = true
const _settleRequiresAttempt: AssertEqual<{ readonly kind: 'settle-assistant'; readonly entry?: NativeSessionEventEntry } extends NativeSessionChange ? true : false, false> = true
const _windowShape: AssertAssignable<NativeSessionHistoryWindow, {
  readonly entries: readonly NativeSessionEventEntry[]
  readonly hasMore: boolean
  readonly revision: number
  readonly change: NativeSessionChange
}> = true
const _viewHasNoReconcile: AssertEqual<'reconcileRequired' extends keyof NativeSessionView ? true : false, false> = true
const _viewShape: AssertAssignable<NativeSessionView, {
  readonly sessionId: string
  readonly snapshot: NativeSessionSnapshot
  readonly window: NativeSessionHistoryWindow
}> = true
const _snapshotRetained: AssertAssignable<NativeSessionSnapshot, {
  readonly sessionId: string
  readonly pendingSubmissions: readonly NativePendingSubmission[]
  readonly running: boolean
  readonly removed: boolean
  readonly openState: 'cold' | 'loading' | 'open' | 'error'
  readonly openError: { readonly code: string; readonly message: string } | null
  readonly historyWasPartial: boolean
  readonly blank: boolean
  readonly lastAgentError: string | null
  readonly awaitingFirstTurn: boolean
  readonly projections: NativeSessionProjections
}> = true
const _snapshotRetiredKeys: AssertEqual<Extract<
  'hasMore' | 'loadingOlder' | 'historyLoadStatus' | 'promptError' | 'promptAttempted',
  keyof NativeSessionSnapshot
>, never> = true
const _projectionsKinds: AssertEqual<NativeSessionProjections['state'], 'current' | 'unavailable'> = true
const _projectionsCurrentValues: AssertAssignable<Extract<NativeSessionProjections, { readonly state: 'current' }>, {
  readonly title?: string | null
  readonly plan?: { readonly active: boolean; readonly pending: boolean }
  readonly tokenUsage?: {
    readonly uncachedInputTokens: number
    readonly outputTokens: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
  }
  readonly contextPressure?: {
    readonly pressureTokens?: number
    readonly projectedTokens?: number
    readonly contextWindow?: number
  }
  readonly inbox?: {
    readonly 'next-turn': readonly NativeJsonValue[]
    readonly 'next-step': readonly NativeJsonValue[]
  }
}> = true
const _projectionsUnavailableReasons: AssertEqual<
  Extract<NativeSessionProjections, { readonly state: 'unavailable' }>['reason'],
  'idle' | 'loading' | 'migration-required' | 'error'
> = true
const _projectionsErrorCarriesFailure: AssertAssignable<
  Extract<NativeSessionProjections, { readonly state: 'unavailable'; readonly reason: 'error' }>,
  { readonly error: { readonly code: string; readonly message: string } }
> = true
const _projectionsCurrentHasNoReason: AssertEqual<
  'reason' extends keyof Extract<NativeSessionProjections, { readonly state: 'current' }> ? true : false,
  false
> = true
const _statusShape: AssertAssignable<NativeClientStatus, {
  readonly transport: 'connecting' | 'connected' | 'disconnected' | 'closed'
  readonly generationId?: number
  readonly sessionAccess: 'current' | 'expired' | 'closed'
  readonly pendingInteractions: number
  readonly identity: NativeHostIdentity
}> = true
const _statusRetiredKeys: AssertEqual<Extract<
  'activeWrappers' | 'liveSockets' | 'interactionIdentityGaps',
  keyof NativeClientStatus
>, never> = true
const _sessionOwnedResourcesRetired: AssertEqual<
  Extract<'readFile' | 'readAttachment' | 'observeJobs', keyof NativeSession>,
  never
> = true
const _fileReadInputShape: AssertAssignable<NativeFileReadInput, {
  readonly hostId?: string
  readonly path: string
  readonly baseFile?: string
  readonly range?: { readonly offset?: number; readonly length?: number }
  readonly signal?: AbortSignal
}> = true
const _fileReadInputKeys: AssertEqual<keyof NativeFileReadInput, 'hostId' | 'path' | 'baseFile' | 'range' | 'signal'> = true
const _fileBytesShape: AssertAssignable<NativeFileBytes, {
  readonly absolutePath: string
  readonly version: string
  readonly bytes?: number
  readonly offset: number
  readonly data: Uint8Array
  readonly eof: boolean
}> = true
const _fileListInputShape: AssertAssignable<NativeFileListInput, {
  readonly hostId?: string
  readonly path: string
  readonly signal?: AbortSignal
}> = true
const _fileListInputKeys: AssertEqual<keyof NativeFileListInput, 'hostId' | 'path' | 'signal'> = true
const _fileDirectoryEntryShape: AssertAssignable<NativeFileDirectoryEntry, {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
}> = true
const _fileDirectoryEntryType: AssertEqual<NativeFileDirectoryEntry['type'], 'file' | 'directory' | 'other'> = true
const _fileDirectoryListingShape: AssertAssignable<NativeFileDirectoryListing, {
  readonly path: string
  readonly entries: readonly NativeFileDirectoryEntry[]
  readonly truncated: boolean
}> = true
const _listFilesSignature: AssertEqual<
  NativeClient['listFiles'],
  (sessionId: string, input: NativeFileListInput) => Promise<NativeCancellableReadResult<NativeFileDirectoryListing>>
> = true
type ExpectedNativeScheduleTiming =
  | { readonly kind: 'after'; readonly after_seconds: number }
  | { readonly kind: 'at'; readonly at: NativeScheduleAtInput }
  | { readonly kind: 'every'; readonly every_seconds: number }
  | { readonly kind: 'daily'; readonly daily: NativeScheduleDailyInput }
  | { readonly kind: 'weekly'; readonly weekly: NativeScheduleWeeklyInput }
  | { readonly kind: 'cron'; readonly cron: NativeScheduleCronInput }
  | { readonly kind: 'rrule'; readonly rrule: string }
type ExpectedNativeScheduleRecord =
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'after'; readonly afterSeconds: number }
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'at' }
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'every'; readonly everySeconds: number }
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'daily'; readonly time: string; readonly timeZone: string }
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'weekly'; readonly time: string; readonly timeZone: string; readonly weekdays: readonly number[] }
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'cron'; readonly expression: string; readonly timeZone: string }
  | { readonly id: string; readonly title: string; readonly prompt: string; readonly scheduledAt: string; readonly kind: 'rrule'; readonly rrule: string }
type ExpectedNativeScheduleTargetRequest =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'new_once'; readonly create?: NativeScheduleSessionCreateSpec }
  | { readonly kind: 'new'; readonly create?: NativeScheduleSessionCreateSpec }
type ExpectedNativeScheduleTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'new_once'; readonly sessionId: string; readonly create: NativeScheduleSessionCreateSpec }
  | { readonly kind: 'new'; readonly create: NativeScheduleSessionCreateSpec }
const _scheduleDeliveryLimitsShape: AssertEqual<
  NativeScheduleDeliveryLimits,
  { readonly newSessionIntervalSeconds: number }
> = true
const _scheduleDailyInputShape: AssertEqual<
  NativeScheduleDailyInput,
  { readonly time: string; readonly time_zone: string }
> = true
const _scheduleWeeklyInputShape: AssertEqual<
  NativeScheduleWeeklyInput,
  { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] }
> = true
const _scheduleCronInputShape: AssertEqual<
  NativeScheduleCronInput,
  { readonly expression: string; readonly time_zone: string }
> = true
const _scheduleLocalAtInputShape: AssertEqual<
  NativeScheduleLocalAtInput,
  { readonly date: string; readonly time: string; readonly time_zone: string }
> = true
const _scheduleAtInputShape: AssertEqual<NativeScheduleAtInput, string | NativeScheduleLocalAtInput> = true
const _scheduleTimingShape: AssertEqual<NativeScheduleTiming, ExpectedNativeScheduleTiming> = true
const _scheduleSessionCreateSpecShape: AssertEqual<
  NativeScheduleSessionCreateSpec,
  { readonly cwd?: string; readonly agentPreset?: string }
> = true
const _scheduleTargetRequestShape: AssertEqual<NativeScheduleTargetRequest, ExpectedNativeScheduleTargetRequest> = true
const _scheduleTargetShape: AssertEqual<NativeScheduleTarget, ExpectedNativeScheduleTarget> = true
const _scheduleRecordShape: AssertEqual<NativeScheduleRecord, ExpectedNativeScheduleRecord> = true
const _scheduleRecordKinds: AssertEqual<
  NativeScheduleRecord['kind'],
  'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule'
> = true
const _scheduleCatalogEntryShape: AssertAssignable<NativeScheduleCatalogEntry, {
  readonly target: NativeScheduleTarget
  readonly involvedSessionIds: readonly string[]
  readonly status: 'active' | 'paused' | 'ended'
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly executionActive?: true
  readonly deliveryFloorEndsAt?: string
  readonly lastDelivery?: NativeScheduleDeliveryReceipt
}> = true
const _scheduleCatalogEntryStatus: AssertEqual<
  NativeScheduleCatalogEntry['status'],
  'active' | 'paused' | 'ended'
> = true
const _scheduleCatalogEntryExecutionActive: AssertEqual<
  NativeScheduleCatalogEntry['executionActive'],
  true | undefined
> = true
const _scheduleDeliveryReceiptShape: AssertAssignable<NativeScheduleDeliveryReceipt, {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId: string
}> = true
const _scheduleDeliveryRecordShape: AssertAssignable<NativeScheduleDeliveryRecord, {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId: string
  readonly prompt?: string
}> = true
const _scheduleRetentionShape: AssertEqual<
  NativeScheduleDeliveryRetentionBounds,
  { readonly days: number; readonly records: number }
> = true
const _scheduleListInputShape: AssertEqual<NativeScheduleListInput, {
  readonly active?: boolean
  readonly limit?: number
  readonly offset?: number
  readonly signal?: AbortSignal
}> = true
const _scheduleListInputKeys: AssertEqual<
  keyof NativeScheduleListInput,
  'active' | 'limit' | 'offset' | 'signal'
> = true
const _scheduleListResultShape: AssertAssignable<NativeScheduleListResult, {
  readonly items: readonly NativeScheduleCatalogEntry[]
  readonly shown: number
  readonly total: number
  readonly limit: number
  readonly offset: number
}> = true
const _scheduleHistoryInputShape: AssertEqual<NativeScheduleHistoryInput, {
  readonly limit: number
  readonly before?: string
  readonly signal?: AbortSignal
}> = true
const _scheduleHistoryInputKeys: AssertEqual<
  keyof NativeScheduleHistoryInput,
  'limit' | 'before' | 'signal'
> = true
const _scheduleHistoryPageShape: AssertAssignable<NativeScheduleHistoryPage, {
  readonly id: string
  readonly records: readonly NativeScheduleDeliveryRecord[]
  readonly earlierRecordsUnavailable: boolean
  readonly earlierRecordsPruned: boolean
  readonly retention: NativeScheduleDeliveryRetentionBounds
  readonly nextBefore?: string
}> = true
const _scheduleCreateInputShape: AssertEqual<NativeScheduleCreateInput, {
  readonly title: string
  readonly prompt: string
  readonly timing: NativeScheduleTiming
  readonly target?: NativeScheduleTargetRequest
  readonly signal?: AbortSignal
}> = true
const _scheduleCreateInputKeys: AssertEqual<
  keyof NativeScheduleCreateInput,
  'title' | 'prompt' | 'timing' | 'target' | 'signal'
> = true
const _schedulePatchShape: AssertEqual<NativeSchedulePatch, {
  readonly title?: string
  readonly prompt?: string
  readonly timing?: NativeScheduleTiming
  readonly target?: NativeScheduleTargetRequest
  readonly active?: boolean
}> = true
const _schedulePatchKeys: AssertEqual<
  keyof NativeSchedulePatch,
  'title' | 'prompt' | 'timing' | 'target' | 'active'
> = true
const _scheduleEditInputShape: AssertEqual<NativeScheduleEditInput, {
  readonly patch: NativeSchedulePatch
  readonly expectedUpdatedAt?: string | null
  readonly signal?: AbortSignal
}> = true
const _scheduleEditInputKeys: AssertEqual<
  keyof NativeScheduleEditInput,
  'patch' | 'expectedUpdatedAt' | 'signal'
> = true
const _scheduleCreateResultKinds: AssertEqual<
  NativeScheduleCreateResult['kind'],
  'committed' | 'not-dispatched' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'
> = true
const _scheduleEditResultKinds: AssertEqual<
  NativeScheduleEditResult['kind'],
  'committed' | 'not-dispatched' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'
> = true
const _scheduleRunResultKinds: AssertEqual<
  NativeScheduleRunResult['kind'],
  'accepted' | 'not-dispatched' | 'rejected' | 'unknown' | 'unsupported' | 'unavailable' | 'stale' | 'closed'
> = true
const _scheduleCreateHasNoAccepted: AssertEqual<
  Extract<NativeScheduleCreateResult, { readonly kind: 'accepted' }>,
  never
> = true
const _scheduleEditHasNoAccepted: AssertEqual<
  Extract<NativeScheduleEditResult, { readonly kind: 'accepted' }>,
  never
> = true
const _scheduleRunAcceptedShape: AssertAssignable<
  Extract<NativeScheduleRunResult, { readonly kind: 'accepted' }>,
  { readonly value: NativeScheduleCatalogEntry }
> = true
const _scheduleCreateCommittedShape: AssertAssignable<
  Extract<NativeScheduleCreateResult, { readonly kind: 'committed' }>,
  { readonly value: NativeScheduleCatalogEntry }
> = true
const _scheduleEditCommittedShape: AssertAssignable<
  Extract<NativeScheduleEditResult, { readonly kind: 'committed' }>,
  { readonly value: NativeScheduleCatalogEntry }
> = true
const _scheduleReadSignatures: AssertEqual<
  Pick<NativeClient,
    | 'readScheduleDeliveryLimits'
    | 'scheduleCatalog'
    | 'listSchedules'
    | 'readSchedule'
    | 'readScheduleHistory'>,
  {
    readScheduleDeliveryLimits(options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeScheduleDeliveryLimits>>
    scheduleCatalog(options?: NativeReadOptions): Promise<NativeCancellableReadResult<readonly NativeScheduleCatalogEntry[]>>
    listSchedules(input?: NativeScheduleListInput): Promise<NativeCancellableReadResult<NativeScheduleListResult>>
    readSchedule(scheduleId: string, options?: NativeReadOptions): Promise<NativeCancellableReadResult<NativeScheduleCatalogEntry>>
    readScheduleHistory(
      scheduleId: string,
      input: NativeScheduleHistoryInput,
    ): Promise<NativeCancellableReadResult<NativeScheduleHistoryPage>>
  }
> = true
const _scheduleWriteSignatures: AssertEqual<
  Pick<NativeClient, 'createSchedule' | 'editSchedule' | 'runSchedule'>,
  {
    createSchedule(input: NativeScheduleCreateInput): Promise<NativeScheduleCreateResult>
    editSchedule(scheduleId: string, input: NativeScheduleEditInput): Promise<NativeScheduleEditResult>
    runSchedule(scheduleId: string, options?: NativeReadOptions): Promise<NativeScheduleRunResult>
  }
> = true
const _noScheduleDeleteOrWatch: AssertEqual<
  Extract<
    | 'deleteSchedule'
    | 'deleteInactiveSchedules'
    | 'watchSchedules'
    | 'onScheduleChanged',
    keyof NativeClient
  >,
  never
> = true
const _mcpCloseResultShape: AssertEqual<NativeMcpCloseResult, {
  readonly closeConfirmed: boolean
  readonly cleanupError?: string
}> = true
const _mcpAuthorizationReason: AssertEqual<NativeMcpAuthorizationReason,
  'missing' | 'expired' | 'binding' | 'rejected' | 'scope'> = true
type ExpectedMcpServerStatus =
  | { readonly state: 'disabled' }
  | { readonly state: 'closed'; readonly result: NativeMcpCloseResult }
  | { readonly state: 'waiting-credentials'; readonly lastError: string }
  | { readonly state: 'waiting-authorization'; readonly reason: NativeMcpAuthorizationReason; readonly lastError: string }
  | { readonly state: 'connecting'; readonly attempt: number }
  | { readonly state: 'connected'; readonly toolCount: number; readonly connectedAt: number }
  | {
    readonly state: 'reconnecting'
    readonly attempt: number
    readonly maxAttempts: number
    readonly nextRetryAtMs: number
    readonly lastError: string
  }
  | { readonly state: 'failed'; readonly reason: 'load'; readonly lastError: string }
  | { readonly state: 'failed'; readonly reason: 'cleanup'; readonly result: NativeMcpCloseResult }
  | {
    readonly state: 'failed'
    readonly reason: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation'
    readonly lastError?: string
  }
const _mcpServerStatusShape: AssertEqual<NativeMcpServerStatus, ExpectedMcpServerStatus> = true
const _mcpServerViewShape: AssertEqual<NativeMcpServerView, {
  readonly name: string
  readonly configured: boolean
  readonly status: NativeMcpServerStatus
}> = true
const _mcpServerViewKeys: AssertEqual<keyof NativeMcpServerView, 'name' | 'configured' | 'status'> = true
const _mcpServerViewHasNoSecretOrSourceField: AssertEqual<
  Extract<keyof NativeMcpServerView,
    'authorization' | 'authorizationUrl' | 'env' | 'headers' | 'token' | 'config'
    | 'credentials' | 'command' | 'args' | 'url' | 'source'>,
  never
> = true
const _mcpProbeSuccessShape: AssertEqual<NativeMcpProbeSuccess, {
  readonly ok: true
  readonly serverInfo?: { readonly name: string; readonly version: string }
  readonly toolNames: readonly string[]
  readonly truncated: boolean
  readonly durationMs: number
}> = true
const _mcpProbeFailureShape: AssertEqual<NativeMcpProbeFailure, {
  readonly ok: false
  readonly stage: 'connect' | 'list'
  readonly message: string
  readonly durationMs: number
}> = true
const _mcpProbeResultShape: AssertEqual<
  NativeMcpProbeResult,
  (NativeMcpProbeSuccess | NativeMcpProbeFailure) & NativeMcpCloseResult
> = true
const _mcpRestartResultShape: AssertEqual<
  NativeMcpRestartResult,
  NativeAdmissionResult<undefined> | NativeNotDispatchedFailure
> = true
const _listMcpServersSignature: AssertEqual<
  NativeClient['listMcpServers'],
  (options?: NativeReadOptions) => Promise<NativeCancellableReadResult<readonly NativeMcpServerView[]>>
> = true
const _probeMcpServerSignature: AssertEqual<
  NativeClient['probeMcpServer'],
  (name: string, options?: NativeReadOptions) => Promise<NativeCancellableReadResult<NativeMcpProbeResult>>
> = true
const _restartMcpServerSignature: AssertEqual<
  NativeClient['restartMcpServer'],
  (name: string, options?: NativeReadOptions) => Promise<NativeMcpRestartResult>
> = true
const _storedImageShape: AssertAssignable<NativeStoredImage, {
  readonly attachment: NativeImageAttachmentRef
  readonly data: Uint8Array
}> = true
const _jobChunkShape: AssertAssignable<NativeJobChunk, {
  readonly at: number
  readonly text: string
  readonly channel?: 'stdout' | 'stderr' | 'log'
  readonly gapBefore?: true
}> = true
const _jobFollowKinds: AssertEqual<NativeJobFollowFrame['type'], 'opened' | 'output' | 'status'> = true
const _jobFollowOpenedShape: AssertAssignable<
  Extract<NativeJobFollowFrame, { readonly type: 'opened' }>,
  {
    readonly job: NativeJob & { readonly output: { readonly earliest: number; readonly total: number } }
    readonly from: number
  }
> = true
const _jobFollowOutputShape: AssertAssignable<
  Extract<NativeJobFollowFrame, { readonly type: 'output' }>,
  {
    readonly chunks: readonly NativeJobChunk[]
    readonly next: number
    readonly lossy?: true
  }
> = true
const _jobFollowStatusShape: AssertAssignable<
  Extract<NativeJobFollowFrame, { readonly type: 'status' }>,
  { readonly job: NativeJob & { readonly output: { readonly earliest: number; readonly total: number } } }
> = true
const _jobFollowHasNoSpillPaths: AssertEqual<
  Extract<'spillPaths', keyof Extract<NativeJobFollowFrame, { readonly type: 'opened' }>['job']['output']>,
  never
> = true
const _followResultKinds: AssertEqual<NativeCancellableReadResult<NativeJobFollowFrame>['kind'],
  'ok' | 'rejected' | 'unsupported' | 'unavailable' | 'stale' | 'closed' | 'not-dispatched'> = true
const _stopJobResultShape: AssertAssignable<
  Extract<NativeAdmissionResult<{ readonly outcome: 'requested' | 'already-finished' }>, { readonly kind: 'accepted' }>,
  { readonly value: { readonly outcome: 'requested' | 'already-finished' } }
> = true

test('package.json publishes one typed native-client subpath', () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
    exports?: Record<string, { types?: string; default?: string } | string>
  }
  const entry = manifest.exports?.['./native-client']
  assert.ok(entry !== undefined && typeof entry !== 'string', 'the public subpath must exist')
  assert.equal(entry.types, './dist/native-client.d.mts')
  assert.equal(entry.default, './dist/native-client.mjs')
})

test('the Native Client guide Session example typechecks against the public contract', () => {
  const guide = readFileSync(join(packageRoot, 'docs', 'user', 'native-client.md'), 'utf8')
  const section = guide.slice(guide.indexOf('## Owned Session handles'))
  const example = /```ts\n([\s\S]*?)\n```/u.exec(section)?.[1]
  assert.ok(example !== undefined, 'the Native Client guide must contain a Session example')
  const virtualPath = join(packageRoot, 'test', 'app', 'native-client-guide-example.ts')
  const source = [
    "import type { NativeClient } from '../../src/app/remote-process/native-client.ts'",
    'declare const client: NativeClient',
    'declare const sessionId: string',
    'declare const pngBytes: Uint8Array',
    'declare const signal: AbortSignal',
    example,
  ].join('\n')
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: ['node'],
  }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  const readFile = host.readFile.bind(host)
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => fileName === virtualPath
    ? ts.createSourceFile(fileName, source, languageVersion, true)
    : getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
  host.fileExists = fileName => fileName === virtualPath || fileExists(fileName)
  host.readFile = fileName => fileName === virtualPath ? source : readFile(fileName)
  const program = ts.createProgram([virtualPath], options, host)
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(diagnostic => diagnostic.file?.fileName === virtualPath)
  assert.deepEqual(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), [])
})

test('the Native Client guide Remote example typechecks against the public contract', () => {
  const guide = readFileSync(join(packageRoot, 'docs', 'user', 'native-client.md'), 'utf8')
  const section = guide.slice(guide.indexOf('## Remote Hosts'))
  const example = /```ts\n([\s\S]*?)\n```/u.exec(section)?.[1]
  assert.ok(example !== undefined, 'the Native Client guide must contain a Remote example')
  const virtualPath = join(packageRoot, 'test', 'app', 'native-client-guide-remote-example.ts')
  const source = [
    'declare const dshAnchor: string',
    "declare const profile: 'pi-tui'",
    'declare const signal: AbortSignal',
    example,
  ].join('\n')
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: ['node'],
  }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  const readFile = host.readFile.bind(host)
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => fileName === virtualPath
    ? ts.createSourceFile(fileName, source, languageVersion, true)
    : getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
  host.fileExists = fileName => fileName === virtualPath || fileExists(fileName)
  host.readFile = fileName => fileName === virtualPath ? source : readFile(fileName)
  const program = ts.createProgram([virtualPath], options, host)
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(diagnostic => diagnostic.file?.fileName === virtualPath)
  assert.deepEqual(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), [])
})

test('the headless entry exports the frozen API version and attach factory', () => {
  assert.equal(NATIVE_CLIENT_API_VERSION, 2)
  assert.equal(typeof attachNativeClient, 'function')
  assert.equal(typeof attachRemoteNativeClient, 'function')
  assert.equal(typeof loginNativeRemote, 'function')
  assert.equal(typeof logoutNativeRemote, 'function')
  // The DTO assignments above are verified by the existing TypeScript check,
  // not by asserting their constant runtime value.
})

test('the packed native-client declaration exports the Remote identity and typed client contract', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  for (const name of [
    'NativeRemoteHostIdentity',
    'NativeRemoteAttachOptions',
    'NativeRemoteClientStatus',
    'NativeRemoteClient',
    'attachRemoteNativeClient',
    'loginNativeRemote',
    'logoutNativeRemote',
  ]) {
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration, /interface NativeRemoteHostIdentity \{/)
  assert.match(declaration, /readonly kind: 'remote';/)
  assert.match(declaration, /readonly scopeId: string;/)
  assert.match(declaration, /interface NativeRemoteAttachOptions extends NativeAttachOptions \{/)
  assert.match(declaration, /readonly baseUrl: string;/)
  assert.match(declaration, /type NativeRemoteClientStatus = Omit<NativeClientStatus, 'identity'> & \{/)
  assert.match(declaration, /type NativeRemoteClient = Omit<NativeClient, 'status' \| 'subscribeStatus'> & \{/)
  assert.match(declaration, /declare function attachRemoteNativeClient\(options: NativeRemoteAttachOptions\): Promise<NativeRemoteClient>;/)
  assert.match(declaration, /declare function loginNativeRemote\(options: \{/)
  assert.match(declaration, /declare function logoutNativeRemote\(options: \{/)
  const remoteIdentityBlock = /interface NativeRemoteHostIdentity \{[\s\S]*?\n\}/u.exec(declaration)?.[0]
  assert.ok(remoteIdentityBlock !== undefined, 'the packed declaration contains the Remote identity block')
  assert.doesNotMatch(remoteIdentityBlock, /\b(?:cookie|cookieSource|advertisedBaseUrl|hostPid|kernel)\b/u)
  assert.doesNotMatch(declaration, /@deepseek-ai|RemoteResult|\bSessionId\b/)
  assert.doesNotMatch(declaration, /^import\s/m)
})

test('the packed native-client declaration exports structural workspace environment, search and queue additions without leakage', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  for (const name of [
    'NativeSessionSearchArchived',
    'NativeSessionSearchOptions',
    'NativeSessionSearchProgressState',
    'NativeWorkspaceEnvironment',
    'NativeWorkspaceEnvironmentCheckResult',
    'NativeWorkspaceEnvironmentResource',
  ]) {
    assert.match(declaration, new RegExp(`\\b(?:interface|type) ${name}\\b`))
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration, /declare const NATIVE_CLIENT_API_VERSION: 2;/)
  assert.match(declaration, /resumeQueue\(\): Promise<NativeAdmissionResult<undefined>>;/)
  assert.match(declaration,
    /updateWorkspaceEnvironment\(environmentId: string, resources: readonly NativeWorkspaceEnvironmentResource\[\]\): Promise<NativeMutationResult<NativeWorkspaceEnvironment>>;/)
  assert.match(declaration,
    /checkWorkspaceEnvironmentResources\(resources: readonly NativeWorkspaceEnvironmentResource\[\], options\?: NativeReadOptions\): Promise<NativeCancellableReadResult<NativeWorkspaceEnvironmentCheckResult>>;/)
  assert.match(declaration,
    /searchSessions\(query: string, options\?: NativeSessionSearchOptions\): Promise<NativeCancellableReadResult<NativeSessionSearchResult>>;/)
  assert.doesNotMatch(declaration,
    /@deepseek-ai|RemoteResult|\bSessionId\b|\bEnvironmentId\b|\bWorkspaceId\b|\bEnvironmentView\b|\bEnvironmentResource\b|\bSessionSearchStreamRequest\b/)
  for (const name of [
    'executeNativeResumeQueue',
    'workspaceCreateResultOf',
    'updateNativeWorkspaceEnvironment',
    'checkNativeWorkspaceEnvironmentResources',
    'buildNativeSessionSearchRequest',
    'executeNativeSessionSearch',
    'NativeWorkspaceEnvironmentUpdateSource',
    'NativeWorkspaceEnvironmentCheckDeps',
    'NativeResumeQueueSource',
    'NativeSessionSearchDeps',
  ]) {
    assert.doesNotMatch(declaration, new RegExp(`\\b${name}\\b`), `the packed declaration must not expose ${name}`)
  }
  assert.doesNotMatch(declaration, /^import\s/m)
  const regions = [...declaration.matchAll(/\/\/#region\s+(\S+)/gu)].map(match => match[1])
  for (const region of regions) {
    assert.match(
      region ?? '',
      /^src\/(?:app\/remote-process\/native-client(?:-(?:interactions|files|fork|schedule|mcp))?|runtime\/remote\/pi-tui-native-contributions-types)\.d\.ts$/,
      `the packed declaration must not expose a new region: ${String(region)}`,
    )
  }
})

test('the packed native-client declaration exports structural fork types with no Host type leakage', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  for (const name of ['NativeForkSessionOptions', 'NativeForkSessionValue', 'NativeForkResult']) {
    assert.match(declaration, new RegExp(`\\b(?:interface|type) ${name}\\b`))
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration, /forkSession\(sourceSessionId: string, options\?: NativeForkSessionOptions\): Promise<NativeForkResult>;/)
  assert.match(declaration, /readonly workspaceId\?: string;/)
  assert.doesNotMatch(declaration, /@deepseek-ai|SessionForkRequest|SessionForkValue|RemoteResult|\bSessionId\b/)
  assert.doesNotMatch(declaration, /\bNativeForkSessionSource\b|\bexecuteNativeForkSession\b/)
  assert.doesNotMatch(declaration, /^import\s/m)
  assert.match(declaration, /\/\/#region src\/app\/remote-process\/native-client-fork\.d\.ts\n/)
})

test('the packed native-client declaration exports structural listFiles types with no Host type leakage', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  for (const name of ['NativeFileListInput', 'NativeFileDirectoryEntry', 'NativeFileDirectoryListing']) {
    assert.match(declaration, new RegExp(`\\b(?:interface|type) ${name}\\b`))
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration, /listFiles\(sessionId: string, input: NativeFileListInput\): Promise<NativeCancellableReadResult<NativeFileDirectoryListing>>;/)
  assert.match(declaration, /readonly entries: readonly NativeFileDirectoryEntry\[\];/)
  assert.match(declaration, /readonly type: 'file' \| 'directory' \| 'other';/)
  assert.doesNotMatch(declaration, /@deepseek-ai|RemoteResult|\bSessionId\b/)
  assert.doesNotMatch(declaration, /\bNativeFileListReadDeps\b|\bNativeFileListReadAdmission\b|\bNativeFileListReadOutcome\b|\bdirectoryListingOf\b|\blistRootFiles\b/)
  assert.doesNotMatch(declaration, /^import\s/m)
  assert.match(declaration, /\/\/#region src\/app\/remote-process\/native-client-files\.d\.ts\n/)
})

test('the packed native-client declaration exports structural schedule types with no Host type leakage', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  const scheduleTypes = [
    'NativeScheduleAtInput',
    'NativeScheduleCatalogEntry',
    'NativeScheduleCronInput',
    'NativeScheduleCreateInput',
    'NativeScheduleCreateResult',
    'NativeScheduleDailyInput',
    'NativeScheduleDeliveryLimits',
    'NativeScheduleDeliveryReceipt',
    'NativeScheduleDeliveryRecord',
    'NativeScheduleDeliveryRetentionBounds',
    'NativeScheduleEditInput',
    'NativeScheduleEditResult',
    'NativeScheduleHistoryInput',
    'NativeScheduleHistoryPage',
    'NativeScheduleListInput',
    'NativeScheduleListResult',
    'NativeScheduleLocalAtInput',
    'NativeSchedulePatch',
    'NativeScheduleRecord',
    'NativeScheduleRunResult',
    'NativeScheduleSessionCreateSpec',
    'NativeScheduleTarget',
    'NativeScheduleTargetRequest',
    'NativeScheduleTiming',
    'NativeScheduleWeeklyInput',
  ]
  for (const name of scheduleTypes) {
    assert.match(declaration, new RegExp(`\\b(?:interface|type) ${name}\\b`))
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration,
    /readScheduleDeliveryLimits\(options\?: NativeReadOptions\): Promise<NativeCancellableReadResult<NativeScheduleDeliveryLimits>>;/)
  assert.match(declaration,
    /scheduleCatalog\(options\?: NativeReadOptions\): Promise<NativeCancellableReadResult<readonly NativeScheduleCatalogEntry\[\]>>;/)
  assert.match(declaration,
    /listSchedules\(input\?: NativeScheduleListInput\): Promise<NativeCancellableReadResult<NativeScheduleListResult>>;/)
  assert.match(declaration,
    /readSchedule\(scheduleId: string, options\?: NativeReadOptions\): Promise<NativeCancellableReadResult<NativeScheduleCatalogEntry>>;/)
  assert.match(declaration,
    /readScheduleHistory\(scheduleId: string, input: NativeScheduleHistoryInput\): Promise<NativeCancellableReadResult<NativeScheduleHistoryPage>>;/)
  assert.match(declaration,
    /createSchedule\(input: NativeScheduleCreateInput\): Promise<NativeScheduleCreateResult>;/)
  assert.match(declaration,
    /editSchedule\(scheduleId: string, input: NativeScheduleEditInput\): Promise<NativeScheduleEditResult>;/)
  assert.match(declaration,
    /runSchedule\(scheduleId: string, options\?: NativeReadOptions\): Promise<NativeScheduleRunResult>;/)
  assert.match(declaration, /readonly executionActive\?: true;/)
  assert.match(declaration, /readonly expectedUpdatedAt\?: string \| null;/)
  assert.match(declaration, /readonly kind: 'after';\s+readonly after_seconds: number;/)
  assert.doesNotMatch(declaration,
    /@deepseek-ai|RemoteResult|\bScheduleCatalogEntry\b|\bScheduleCreateRequest\b|\bScheduleDeliveryHistoryResult\b|\bScheduleEditRequest\b|\bScheduleListRequest\b|\bScheduleTiming\b|\bScheduleTargetRequest\b|\bScheduleId\b/)
  assert.doesNotMatch(declaration,
    /\bNativeScheduleDeps\b|\bNativeScheduleRemoteNamespace\b|\bNativeScheduleReadAdmission\b|\bNativeScheduleReadOutcome\b|\bscheduleCatalogEntryOf\b|\bcreateRootSchedule\b/)
  assert.doesNotMatch(declaration, /^import\s/m)
  assert.match(declaration, /\/\/#region src\/app\/remote-process\/native-client-schedule\.d\.ts\n/)
})

test('the packed native-client declaration exports structural MCP manager types with no Host type leakage', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  for (const name of [
    'NativeMcpCloseResult',
    'NativeMcpAuthorizationReason',
    'NativeMcpServerStatus',
    'NativeMcpServerView',
    'NativeMcpProbeSuccess',
    'NativeMcpProbeFailure',
    'NativeMcpProbeResult',
    'NativeMcpRestartResult',
  ]) {
    assert.match(declaration, new RegExp(`\\b(?:interface|type) ${name}\\b`))
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration, /listMcpServers\(options\?: NativeReadOptions\): Promise<NativeCancellableReadResult<readonly NativeMcpServerView\[\]>>;/)
  assert.match(declaration, /probeMcpServer\(name: string, options\?: NativeReadOptions\): Promise<NativeCancellableReadResult<NativeMcpProbeResult>>;/)
  assert.match(declaration, /restartMcpServer\(name: string, options\?: NativeReadOptions\): Promise<NativeMcpRestartResult>;/)
  assert.match(declaration, /\/\/#region src\/app\/remote-process\/native-client-mcp\.d\.ts\n/)
  assert.doesNotMatch(declaration, /@deepseek-ai|RemoteResult|\bMcpManagedServerView\b|\bMcpManagedServerStatus\b|\bMcpOAuthAttemptView\b|\bMcpProbeResult\b|\bMcpCloseResult\b|\bMcpConnectionStatus\b/)
  assert.doesNotMatch(declaration, /\bNativeMcpSource\b|\bNativeMcpProbeDeps\b|\bNativeMcpProbeReadAdmission\b|\bNativeMcpManagerNamespace\b|\bNativeMcpWatchHandle\b|\bsanitizeMcpDiagnostic\b|\bmcpProbeResultOf\b|\bmcpServerRosterOf\b|\bmcpServerViewOf\b|\bmcpServerStatusOf\b|\bclassifyListFailure\b/)
  assert.doesNotMatch(declaration, /^import\s/m)
  const regionStart = declaration.indexOf('//#region src/app/remote-process/native-client-mcp.d.ts')
  assert.notEqual(regionStart, -1)
  const regionEnd = declaration.indexOf('//#endregion', regionStart)
  assert.notEqual(regionEnd, -1)
  const mcpRegion = declaration.slice(regionStart, regionEnd)
  for (const field of ['authorization', 'authorizationUrl', 'env', 'headers', 'token', 'config', 'credentials', 'command', 'url', 'args']) {
    assert.doesNotMatch(mcpRegion, new RegExp(`\\b${field}\\??\\s*:`), `the MCP declaration must not expose ${field}`)
  }
})

test('the packed native-client declaration exports structural live interaction types with no Host or wire identity leakage', () => {
  const declaration = readFileSync(join(packageRoot, 'dist', 'native-client.d.mts'), 'utf8')
  const exported = declaration.split('\n').find(line => line.startsWith('export {'))
  assert.ok(exported !== undefined, 'the packed declaration has an export list')
  for (const name of [
    'NativeInteractionMode',
    'NativeInteractionRef',
    'NativeObservedQuestion',
    'NativeObservedApproval',
    'NativeObservedInteraction',
    'NativeReadPendingInteractionsOptions',
    'NativeObservedInteractionsSnapshot',
    'NativeLiveApprovalDecision',
    'NativeRespondInteractionOptions',
    'NativeInteractionRespondResult',
  ]) {
    assert.match(declaration, new RegExp(`\\b(?:interface|type) ${name}\\b`))
    assert.ok(exported.includes(name), `the packed declaration exports ${name}`)
  }
  assert.match(declaration, /readonly interactionMode\?: NativeInteractionMode;/)
  assert.match(declaration,
    /readPendingInteractions\(options\?: NativeReadPendingInteractionsOptions\): Promise<NativeCancellableReadResult<NativeObservedInteractionsSnapshot>>;/)
  assert.match(declaration,
    /answerQuestion\(ref: NativeInteractionRef, answer: NativeQuestionAnswer, options\?: NativeRespondInteractionOptions\): Promise<NativeInteractionRespondResult>;/)
  assert.match(declaration,
    /respondApproval\(ref: NativeInteractionRef, decision: NativeLiveApprovalDecision, options\?: NativeRespondInteractionOptions\): Promise<NativeInteractionRespondResult>;/)

  const regionStart = declaration.indexOf('//#region src/app/remote-process/native-client-interactions.d.ts')
  assert.notEqual(regionStart, -1)
  const regionEnd = declaration.indexOf('//#endregion', regionStart)
  assert.notEqual(regionEnd, -1)
  const interactionRegion = declaration.slice(regionStart, regionEnd)
  assert.match(interactionRegion, /readonly completeness: 'observed-only';/)
  assert.match(interactionRegion, /type NativeLiveApprovalDecision = 'allowed-once' \| 'rejected';/)
  assert.match(interactionRegion, /readonly kind: 'acknowledged-unconfirmed';/)
  assert.match(interactionRegion, /readonly kind: 'not-observed';/)
  assert.match(interactionRegion, /readonly kind: 'revoked';/)
  assert.doesNotMatch(interactionRegion, /readonly kind: 'accepted'|readonly kind: 'won'/)
  assert.doesNotMatch(interactionRegion, /\bclientId\b|\bCookie\b|\bcookie\b|\bagentId\b|\bagent\b/)
  assert.doesNotMatch(interactionRegion,
    /\bNativeLiveInteractionWire\b|\bNativeLiveInteractions\b|\bNativeLiveInteractionView\b|\bcreateNativeLiveInteractions\b|\bNativeLiveInteractionResultOutbound\b|\bNativeLiveInteractionWireMeta\b|\bofficialQuestionAnswers\b/)
  assert.doesNotMatch(declaration, /@deepseek-ai|RemoteResult|\bSessionId\b/)
  assert.doesNotMatch(declaration, /^import\s/m)
})

describe('shared Session create fact decoder', () => {
  test('recognizes only the exact official partial error with a non-empty actual id', () => {
    assert.equal(publishedSessionIdOfCreateError({
      code: 'session/workspace-attach-failed',
      details: { sessionId: 'session-real', workspaceId: 'workspace-real' },
    }), 'session-real')
    assert.equal(publishedSessionIdOfCreateError({ code: 'session/workspace-attach-failed', details: { sessionId: '' } }), undefined)
    assert.equal(publishedSessionIdOfCreateError({ code: 'session/workspace-attach-failed' }), undefined)
    assert.equal(publishedSessionIdOfCreateError({ code: 'session/workspace-attach-failed', details: { sessionId: 1 } }), undefined)
    assert.equal(publishedSessionIdOfCreateError({
      code: 'agent-preset/invalid',
      details: { sessionId: 'session-real' },
    }), undefined)
    assert.equal(publishedSessionIdOfCreateError(null), undefined)
  })
})

describe('one-shot Workspace baseline reader', () => {
  const unavailable = (error: unknown): NativeReadFailure => ({
    kind: 'unavailable', code: 'TEST_READ_FAILURE', message: String(error),
  })

  test('an empty official baseline is a successful empty roster', async () => {
    const generation = { id: 1 }
    const listeners = new Set<() => void>()
    let disposed = 0
    const result = await readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
        },
        dispose: () => { disposed += 1 },
      }),
      generation: {
        getSnapshot: () => generation,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    assert.deepEqual(result, {
      kind: 'ok',
      value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    assert.equal(disposed, 1)
    assert.equal(listeners.size, 0)
  })

  test('preserves Host order, the global archive/pin sets and detached membership', async () => {
    const generation = { id: 1 }
    const listeners = new Set<() => void>()
    const membership = ['session-b', 'session-a']
    const archivedSessionIds = ['session-archived']
    const pinnedSessionIds = ['session-pinned']
    const rows = [
      {
        workspaceId: 'workspace-b',
        path: '/host/b',
        title: '',
        sessionIds: membership,
        archivedSessionIds: ['row-lookalike-archive'],
        pinnedSessionIds: ['row-lookalike-pin'],
        updatedAt: 1,
      },
      { workspaceId: 'workspace-a', path: '/host/a', title: 'A', sessionIds: [] },
    ]
    let disposed = 0
    const result = await readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'baseline', value: { items: rows, archivedSessionIds, pinnedSessionIds } }
        },
        dispose: () => { disposed += 1 },
      }),
      generation: {
        getSnapshot: () => generation,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    assert.deepEqual(result, {
      kind: 'ok',
      value: {
        items: [
          { workspaceId: 'workspace-b', path: '/host/b', title: '', sessionIds: ['session-b', 'session-a'] },
          { workspaceId: 'workspace-a', path: '/host/a', title: 'A', sessionIds: [] },
        ],
        archivedSessionIds: ['session-archived'],
        pinnedSessionIds: ['session-pinned'],
      },
    })
    membership.push('late-host-mutation')
    archivedSessionIds.push('late-host-archive')
    pinnedSessionIds.push('late-host-pin')
    assert.deepEqual(result.kind === 'ok' ? result.value.items[0].sessionIds : undefined, ['session-b', 'session-a'])
    assert.deepEqual(result.kind === 'ok' ? result.value.archivedSessionIds : undefined, ['session-archived'])
    assert.deepEqual(result.kind === 'ok' ? result.value.pinnedSessionIds : undefined, ['session-pinned'])
    assert.equal(disposed, 1)
    assert.equal(listeners.size, 0)
  })

  test('a non-baseline, missing baseline, or malformed consumed row never becomes success', async () => {
    const generation = { id: 1 }
    const complete = { archivedSessionIds: [] as string[], pinnedSessionIds: [] as string[] }
    const cases: readonly unknown[] = [
      { type: 'replace', value: { items: [], ...complete } },
      { type: 'baseline' },
      { type: 'baseline', value: { items: [null], ...complete } },
      { type: 'baseline', value: { items: [{ workspaceId: '', path: '/host', title: 'x', sessionIds: [] }], ...complete } },
      { type: 'baseline', value: { items: [{ workspaceId: 'w', path: '', title: 'x', sessionIds: [] }], ...complete } },
      { type: 'baseline', value: { items: [{ workspaceId: 'w', path: '/host', title: 1, sessionIds: [] }], ...complete } },
      { type: 'baseline', value: { items: [{ workspaceId: 'w', path: '/host', title: 'x', sessionIds: [''] }], ...complete } },
      { type: 'baseline', value: { items: [], pinnedSessionIds: [] } },
      { type: 'baseline', value: { items: [], archivedSessionIds: [] } },
      { type: 'baseline', value: { items: [], archivedSessionIds: [''], pinnedSessionIds: [] } },
      { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [1] } },
      { type: 'baseline', value: { items: [], archivedSessionIds: 'not-an-array', pinnedSessionIds: [] } },
      { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: null } },
    ]
    for (const frame of cases) {
      const result = await readNativeWorkspaceBaseline({
        follow: () => ({
          async *[Symbol.asyncIterator]() {
            yield frame as { readonly type: string; readonly value?: unknown }
            yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
          },
          dispose: () => {},
        }),
        generation: { getSnapshot: () => generation, subscribe: () => () => {} },
        lifetime: new AbortController().signal,
        isClosed: () => false,
      }, unavailable)
      assert.equal(result.kind, 'unavailable')
      assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_INVALID_RESPONSE')
    }
    const ended = await readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {},
        dispose: () => {},
      }),
      generation: { getSnapshot: () => generation, subscribe: () => () => {} },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    assert.equal(ended.kind, 'unavailable')
    assert.equal(ended.kind === 'unavailable' ? ended.code : undefined, 'NATIVE_WORKSPACES_UNAVAILABLE')
  })

  test('closed or disconnected admission dispatches no Workspace follow', async () => {
    let follows = 0
    let current: object | undefined
    let closed = false
    const source = {
      follow: () => {
        follows += 1
        return {
          [Symbol.asyncIterator]() {
            return { next: async () => ({ done: true as const, value: undefined }) }
          },
          dispose: () => {},
        }
      },
      generation: { getSnapshot: () => current, subscribe: () => () => {} },
      lifetime: new AbortController().signal,
      isClosed: () => closed,
    }
    const disconnected = await readNativeWorkspaceBaseline(source, unavailable)
    assert.equal(disconnected.kind, 'unavailable')
    assert.equal(disconnected.kind === 'unavailable' ? disconnected.code : undefined, 'NATIVE_DISCONNECTED')
    current = { id: 1 }
    closed = true
    const closedResult = await readNativeWorkspaceBaseline(source, unavailable)
    assert.equal(closedResult.kind, 'closed')
    assert.equal(follows, 0)
  })

  test('a generation change aborts the pending iterator and settles stale only after teardown', async () => {
    let current: object | undefined = { id: 1 }
    const listeners = new Set<() => void>()
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let finalized = false
    let disposed = false
    let readSignal: AbortSignal | undefined
    const pending = readNativeWorkspaceBaseline({
      follow: signal => {
        readSignal = signal
        return {
          async *[Symbol.asyncIterator]() {
            try {
              entered()
              await new Promise<void>((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
              yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
            } finally {
              finalized = true
            }
          },
          dispose: () => { disposed = true },
        }
      },
      generation: {
        getSnapshot: () => current,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    await started
    current = { id: 2 }
    for (const listener of [...listeners]) listener()
    const result = await pending
    assert.equal(result.kind, 'stale')
    assert.equal(readSignal?.aborted, true)
    assert.equal(finalized, true)
    assert.equal(disposed, true)
    assert.equal(listeners.size, 0)
  })

  test('close during asynchronous iterator teardown overrides a selected baseline', async () => {
    const generation = { id: 1 }
    const listeners = new Set<() => void>()
    let closed = false
    let teardownStarted!: () => void
    const started = new Promise<void>(resolve => { teardownStarted = resolve })
    let releaseTeardown!: () => void
    const teardown = new Promise<void>(resolve => { releaseTeardown = resolve })
    let disposed = false
    const pending = readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {
          try {
            yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
          } finally {
            teardownStarted()
            await teardown
          }
        },
        dispose: () => { disposed = true },
      }),
      generation: {
        getSnapshot: () => generation,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      lifetime: new AbortController().signal,
      isClosed: () => closed,
    }, unavailable)
    try {
      await started
      closed = true
    } finally {
      releaseTeardown()
    }
    const result = await pending
    assert.equal(result.kind, 'closed')
    assert.equal(disposed, true)
    assert.equal(listeners.size, 0)
  })

  test('generation replacement during asynchronous iterator teardown overrides a selected baseline', async () => {
    let current: object | undefined = { id: 1 }
    const listeners = new Set<() => void>()
    let teardownStarted!: () => void
    const started = new Promise<void>(resolve => { teardownStarted = resolve })
    let releaseTeardown!: () => void
    const teardown = new Promise<void>(resolve => { releaseTeardown = resolve })
    let disposed = false
    const pending = readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {
          try {
            yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } }
          } finally {
            teardownStarted()
            await teardown
          }
        },
        dispose: () => { disposed = true },
      }),
      generation: {
        getSnapshot: () => current,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    try {
      await started
      current = { id: 2 }
      for (const listener of [...listeners]) listener()
    } finally {
      releaseTeardown()
    }
    const result = await pending
    assert.equal(result.kind, 'stale')
    assert.equal(disposed, true)
    assert.equal(listeners.size, 0)
  })

  test('projects default environment ids and detached additional paths in Host order', async () => {
    const generation = { id: 1 }
    const singleResources = [{ kind: 'dir', path: '/host/single' }]
    const multiResources = [
      { kind: 'dir', path: '/host/main' },
      { kind: 'dir', path: '/host/extra-1' },
      { kind: 'dir', path: '/host/extra-2' },
    ]
    const environments = [
      { environmentId: 'env-single', resources: singleResources, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { environmentId: 'env-multi', resources: multiResources, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ]
    const rows = [
      {
        workspaceId: 'workspace-single',
        path: '/host/single',
        title: 'Single',
        sessionIds: ['session-single'],
        defaultEnvironmentId: 'env-single',
      },
      {
        workspaceId: 'workspace-multi',
        path: '/host/main',
        title: 'Multi',
        sessionIds: ['session-a', 'session-b'],
        defaultEnvironmentId: 'env-multi',
      },
    ]
    let disposed = 0
    const result = await readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'baseline',
            value: { items: rows, environments, archivedSessionIds: [], pinnedSessionIds: [] },
          }
        },
        dispose: () => { disposed += 1 },
      }),
      generation: { getSnapshot: () => generation, subscribe: () => () => {} },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    assert.deepEqual(result, {
      kind: 'ok',
      value: {
        items: [
          {
            workspaceId: 'workspace-single',
            path: '/host/single',
            title: 'Single',
            sessionIds: ['session-single'],
            environmentId: 'env-single',
            additionalPaths: [],
          },
          {
            workspaceId: 'workspace-multi',
            path: '/host/main',
            title: 'Multi',
            sessionIds: ['session-a', 'session-b'],
            environmentId: 'env-multi',
            additionalPaths: ['/host/extra-1', '/host/extra-2'],
          },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    multiResources[0]!.path = '/late-main'
    environments[1]!.environmentId = 'env-late'
    environments.push({ environmentId: 'env-extra', resources: [{ kind: 'dir', path: '/host/late' }], createdAt: '', updatedAt: '' })
    rows[0]!.sessionIds.push('late-session')
    rows[1]!.defaultEnvironmentId = 'env-late'
    assert.deepEqual(result.kind === 'ok' ? result.value.items[1].additionalPaths : undefined,
      ['/host/extra-1', '/host/extra-2'])
    assert.equal(result.kind === 'ok' ? result.value.items[1].environmentId : undefined, 'env-multi')
    assert.deepEqual(result.kind === 'ok' ? result.value.items[0].sessionIds : undefined, ['session-single'])
    assert.equal(disposed, 1)
  })

  test('a defaultEnvironmentId without environments keeps only the environment id', async () => {
    const generation = { id: 1 }
    const result = await readNativeWorkspaceBaseline({
      follow: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'baseline',
            value: {
              items: [{
                workspaceId: 'workspace-id-only',
                path: '/host/main',
                title: 'Id only',
                sessionIds: [],
                defaultEnvironmentId: 'env-main',
              }],
              archivedSessionIds: [],
              pinnedSessionIds: [],
            },
          }
        },
        dispose: () => {},
      }),
      generation: { getSnapshot: () => generation, subscribe: () => () => {} },
      lifetime: new AbortController().signal,
      isClosed: () => false,
    }, unavailable)
    assert.equal(result.kind, 'ok')
    if (result.kind !== 'ok') throw new Error('unreachable')
    assert.equal(result.value.items[0]?.environmentId, 'env-main')
    assert.equal(Object.hasOwn(result.value.items[0] ?? {}, 'additionalPaths'), false)
  })

  test('malformed environment baselines fail as invalid responses', async () => {
    const generation = { id: 1 }
    const complete = { archivedSessionIds: [] as string[], pinnedSessionIds: [] as string[] }
    const environment = { environmentId: 'env-1', resources: [{ kind: 'dir', path: '/host/a' }] }
    const row = {
      workspaceId: 'workspace-a',
      path: '/host/a',
      title: 'A',
      sessionIds: [],
      defaultEnvironmentId: 'env-1',
    }
    const cases: readonly unknown[] = [
      { type: 'baseline', value: { items: [], environments: 'not-an-array', ...complete } },
      { type: 'baseline', value: { items: [], environments: [{ environmentId: 'env-1', resources: [] }], ...complete } },
      { type: 'baseline', value: { items: [], environments: [{ environmentId: 'env-1', resources: [{ kind: 'file', path: '/host/a' }] }], ...complete } },
      { type: 'baseline', value: { items: [], environments: [{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '' }] }], ...complete } },
      { type: 'baseline', value: { items: [], environments: [environment, { ...environment }], ...complete } },
      { type: 'baseline', value: { items: [row], environments: [{ ...environment, environmentId: 'env-other' }], ...complete } },
    ]
    for (const frame of cases) {
      const result = await readNativeWorkspaceBaseline({
        follow: () => ({
          async *[Symbol.asyncIterator]() {
            yield frame as { readonly type: string; readonly value?: unknown }
          },
          dispose: () => {},
        }),
        generation: { getSnapshot: () => generation, subscribe: () => () => {} },
        lifetime: new AbortController().signal,
        isClosed: () => false,
      }, unavailable)
      assert.equal(result.kind, 'unavailable')
      assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_INVALID_RESPONSE')
    }
  })
})

test('one Node realm rejects a concurrent composition and releases only its own reservation', () => {
  const release = reserveNativeClientRealm()
  assert.throws(() => reserveNativeClientRealm(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'NATIVE_CLIENT_REALM_BUSY')
    return true
  })
  release()
  const releaseAfterFailure = reserveNativeClientRealm()
  releaseAfterFailure()
  const releaseAfterClose = reserveNativeClientRealm()
  releaseAfterClose()
})

test('failed Client-owned cleanup retains the realm until a successful settlement', async () => {
  const release = reserveNativeClientRealm()
  await assert.rejects(completeNativeClientRealm(release, async () => { throw new Error('cleanup failed') }), /cleanup failed/u)
  assert.throws(() => reserveNativeClientRealm(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'NATIVE_CLIENT_REALM_BUSY')
    return true
  })
  await completeNativeClientRealm(release, async () => {})
  const releaseAfterSuccessfulSettlement = reserveNativeClientRealm()
  releaseAfterSuccessfulSettlement()
})

test('service-reported cancellation after dispatch stays unknown with the prompt request id', () => {
  const classified = classifyRemoteWriteFailure({ code: 'gateway/cancelled', message: 'cancelled after invocation' })
  assert.equal(classified.kind, 'cancelled')
  assert.deepEqual(nativeWriteFailure(classified), {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
  assert.deepEqual(nativePromptWriteFailure(classified, 'request-1'), {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official prompt call was cancelled after it entered the dispatch path.',
    requestId: 'request-1',
  })
})

test('a definite prompt refusal and an indeterminate outcome keep the minted request id', () => {
  const rejected = classifyRemoteWriteFailure({
    code: 'subagent/delivery-unavailable',
    message: 'the continuable child cannot continue without its live root',
  })
  assert.equal(rejected.kind, 'rejected')
  assert.deepEqual(nativePromptWriteFailure(rejected, 'request-2'), {
    kind: 'rejected',
    code: 'subagent/delivery-unavailable',
    message: 'the continuable child cannot continue without its live root',
    requestId: 'request-2',
  })
  const indeterminate = classifyRemoteWriteFailure({ code: 'gateway/internal', message: 'unknown outcome' })
  assert.equal(indeterminate.kind, 'indeterminate')
  assert.deepEqual(nativePromptWriteFailure(indeterminate, 'request-3'), {
    kind: 'unknown',
    code: 'gateway/internal',
    message: 'unknown outcome',
    requestId: 'request-3',
  })
})

test('scoped contribution open maps only gateway/invocation-unavailable to unsupported', () => {
  assert.deepEqual(nativeContributionOpenFailure('gateway/invocation-unavailable', 'session-1'), {
    kind: 'unsupported',
    code: 'NATIVE_CONTRIBUTION_UNSUPPORTED',
    message: 'The Host does not serve the requested scoped contribution.',
  })
  assert.deepEqual(nativeContributionOpenFailure('gateway/timeout', 'session-1'), {
    kind: 'unknown',
    code: 'gateway/timeout',
    message: 'The scoped contribution outcome could not be determined.',
    requestedSessionId: 'session-1',
  })
  assert.deepEqual(nativeContributionOpenFailure(undefined, 'session-1'), {
    kind: 'unknown',
    code: 'NATIVE_CONTRIBUTION_UNKNOWN',
    message: 'The scoped contribution outcome could not be determined.',
    requestedSessionId: 'session-1',
  })
})

test('abortable observes an already-started callback before rejecting', async () => {
  const controller = new AbortController()
  controller.abort(new Error('closed'))
  const callback = Promise.reject(new Error('callback rejection'))
  await assert.rejects(abortable(callback, controller.signal), /closed/u)
  await new Promise<void>(resolve => setImmediate(resolve))
})

test('production continued receiver follows both official fact faces', () => {
  const generation = { id: 1 }
  const generationListeners = new Set<() => void>()
  const factListeners = new Set<() => void>()
  const facts = {
    active: [{ callId: 'call-1', questions: [{ id: 'q1', question: 'continue?' }], state: 'continued' as const }],
    settled: [] as string[],
    queued: false,
  }
  const source = {
    getSnapshot: () => generation as object | undefined,
    subscribe(listener: () => void): () => void {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  }
  const binding = {}
  const handle = {
    sessionId: 'session-1',
    isClosed: false,
    bindingIdentity: () => binding,
    isCurrentBinding: () => true,
    continuedCalls: () => facts.active,
    continuedEligible: (callId: string) => facts.active.some(call => call.callId === callId && call.state === 'continued')
      && !facts.settled.includes(callId) && !facts.queued,
    observeOfficialQuestionFacts(listener: () => void): () => void {
      factListeners.add(listener)
      listener()
      return () => { factListeners.delete(listener) }
    },
  }
  const notifyFacts = (): void => { for (const listener of [...factListeners]) listener() }
  const handles = new Set([handle])
  const offers: AbortController[] = []
  const receiver = createNativeContinuedQuestionReceiver({
    generation: source,
    handles,
    handlesBySession: new Map([['session-1', handles]]),
    handleListeners: new Set(),
    isClosed: () => false,
    onInvalidProjection: error => { throw error },
    onOffer: reservation => { offers.push(reservation.controller); return true },
  })
  assert.equal(offers.length, 1)
  facts.queued = true
  notifyFacts()
  assert.equal(offers[0]?.signal.aborted, true)
  assert.equal(offers.length, 1)
  facts.queued = false
  notifyFacts()
  assert.equal(offers.length, 2)
  assert.equal(offers[1]?.signal.aborted, false)
  facts.settled.push('call-1')
  notifyFacts()
  assert.equal(offers[1]?.signal.aborted, true)
  notifyFacts()
  assert.equal(offers.length, 2)
  receiver.dispose()
  assert.equal(generationListeners.size, 0)
  assert.equal(factListeners.size, 0)
})

test('continued receiver reserves delivery before a reentrant close', () => {
  const generation = { id: 1 }
  let receiver: ReturnType<typeof createNativeContinuedQuestionReceiver> | undefined
  let offeredController: AbortController | undefined
  let notifyFacts: (() => void) | undefined
  let continued = false
  const source = {
    getSnapshot: () => generation as object | undefined,
    subscribe: () => () => {},
  }
  const binding = {}
  const handle = {
    sessionId: 'session-1',
    isClosed: false,
    bindingIdentity: () => binding,
    isCurrentBinding: () => true,
    continuedCalls: () => continued ? [{ callId: 'call-1', questions: [], state: 'continued' as const }] : [],
    continuedEligible: () => true,
    observeOfficialQuestionFacts(listener: () => void): () => void {
      notifyFacts = listener
      return () => {}
    },
  }
  const handles = new Set([handle])
  receiver = createNativeContinuedQuestionReceiver({
    generation: source,
    handles,
    handlesBySession: new Map([['session-1', handles]]),
    handleListeners: new Set(),
    isClosed: () => false,
    onInvalidProjection: error => { throw error },
    onOffer: reservation => {
      offeredController = reservation.controller
      receiver?.dispose()
      return true
    },
  })
  continued = true
  notifyFacts?.()
  assert.equal(offeredController?.signal.aborted, true)
})

test('separate module instances share the same Node-realm reservation', async () => {
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', '..', 'src', 'app', 'remote-process', 'native-client-realm.ts')).href
  const first = await import(`${moduleUrl}?review-copy=a`) as typeof import('../../src/app/remote-process/native-client-realm.ts')
  const second = await import(`${moduleUrl}?review-copy=b`) as typeof import('../../src/app/remote-process/native-client-realm.ts')
  const release = first.reserveNativeClientRealm()
  assert.throws(() => second.reserveNativeClientRealm(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'NATIVE_CLIENT_REALM_BUSY')
    return true
  })
  release()
  const releaseSecond = second.reserveNativeClientRealm()
  releaseSecond()
})
