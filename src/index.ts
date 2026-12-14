/**
 * @xmoon76/dsh-pi-tui — public package root facade.
 *
 * Exports the shared TUI configuration schema (`Config`) and transport-neutral
 * domain/surface helpers. The interactive TUI runs exclusively through the
 * Daemon Client/Host process architecture (`@xmoon76/dsh-pi-tui/startup`,
 * `@xmoon76/dsh-pi-tui/daemon-launcher`, `@xmoon76/dsh-pi-tui/host-runtime`).
 * @module @xmoon76/dsh-pi-tui
 */

export { Config } from './app/config/schema.ts'

// Transport-neutral root helpers preserved on the public package root.
export { SESSIONLESS_COMMANDS, LOCAL_COMMANDS, HOST_COMMAND_CATALOG, isLocalCommandLine, isBareCommandLine, commandIsLocalForAttachments, normalizeSkillInvocation, shouldConsumeAdvertisedMiss, isPlainExitPrompt } from './domain/command/policy.ts'
export { dangerCommand } from './domain/shell/danger.ts'
export { commandRejectsImages, resolveSubmitDelivery } from './app/submission/command-policy.ts'
export { interruptAgent, type InterruptWriteOutcome, type InterruptAgentLike, type InterruptWriterLike } from './app/session/interrupt.ts'
export { createViewerOpenToken, teardownViewerForSessionSwap, viewerActionCapability, matchPendingSubagentCall, type PendingSubagentCall, type ViewerOpenToken } from './app/surface/viewer-policy.ts'
export type { InitialCatalogResolution } from './domain/catalog/surface.ts'

export { subagentJobTranscriptId, taskRowSelectionDisposition, subagentJobViewHint } from './app/surface/task-presentation.ts'
export { foldQueueRows, type QueueFoldResult } from './app/surface/pending-presentation.ts'
export type { QueueInboxMessage } from './app/submission/pending-input.ts'
export { compactingFromLog } from './app/surface/compaction-presentation.ts'

export { runningProfile, resumeCommand } from './client/launcher/profile.ts'
export { hostRunningProfile, type ProfileContextReadLike } from './app/bootstrap.ts'

export {
  foldCompactionEvent,
  settleCompactionSurface,
  busyAfterTurnBoundary,
  contextRefreshKind,
} from './app/surface/compaction-presentation.ts'
export type { CompactionFold, CompactionSettleSurface } from './app/surface/compaction-presentation.ts'
