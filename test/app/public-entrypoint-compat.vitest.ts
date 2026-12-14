/**
 * Package-root public export compatibility guard for the Pre-M3 TS
 * Architecture Convergence (plan §7.3 Public root export guard, §14.6 Public
 * exports): `package.json` maps the package root to `dist/index.mjs` /
 * `dist/index.d.mts`, generated from `src/index.ts`. Moving an implementation
 * into `src/app/**` must re-export it from `src/index.ts`; this file pins every
 * existing root export so a silent removal fails both `tsc` (type imports) and
 * the runtime import assertion.
 *
 * It deliberately freezes only the CURRENT root surface — no API extractor, no
 * dependency, and no claim about future private implementation. Adding an
 * export is allowed; removing or renaming one is an explicit API PR.
 * @module @xmoon76/dsh-pi-tui/public-entrypoint-compat.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'

import {
  busyAfterTurnBoundary,
  commandIsLocalForAttachments,
  commandRejectsImages,
  compactingFromLog,
  Config,
  contextRefreshKind,
  createViewerOpenToken,
  dangerCommand,
  foldCompactionEvent,
  foldQueueRows,
  HOST_COMMAND_CATALOG,
  hostRunningProfile,
  interruptAgent,
  isBareCommandLine,
  isLocalCommandLine,
  isPlainExitPrompt,
  LOCAL_COMMANDS,
  matchPendingSubagentCall,
  normalizeSkillInvocation,
  resolveSubmitDelivery,
  resumeCommand,
  runningProfile,
  SESSIONLESS_COMMANDS,
  settleCompactionSurface,
  shouldConsumeAdvertisedMiss,
  subagentJobTranscriptId,
  subagentJobViewHint,
  taskRowSelectionDisposition,
  teardownViewerForSessionSwap,
  viewerActionCapability,
} from '../../src/index.ts'
import type {
  CompactionFold,
  CompactionSettleSurface,
  Config as ConfigShape,
  InitialCatalogResolution,
  InterruptAgentLike,
  InterruptWriterLike,
  InterruptWriteOutcome,
  PendingSubagentCall,
  ProfileContextReadLike,
  QueueFoldResult,
  QueueInboxMessage,
  ViewerOpenToken,
} from '../../src/index.ts'

// Compile-time proof that every surviving public type still exists.
type FrozenPublicTypes = [
  ConfigShape,
  InterruptWriteOutcome,
  InterruptAgentLike,
  InterruptWriterLike,
  PendingSubagentCall,
  ViewerOpenToken,
  InitialCatalogResolution,
  QueueInboxMessage,
  QueueFoldResult,
  ProfileContextReadLike,
  CompactionFold,
  CompactionSettleSurface,
]

/** Value exports are asserted at runtime; the array is the frozen list. */
const VALUE_EXPORTS: ReadonlyArray<readonly [string, unknown]> = [
  ['Config', Config],
  ['SESSIONLESS_COMMANDS', SESSIONLESS_COMMANDS],
  ['LOCAL_COMMANDS', LOCAL_COMMANDS],
  ['HOST_COMMAND_CATALOG', HOST_COMMAND_CATALOG],
  ['commandRejectsImages', commandRejectsImages],
  ['isLocalCommandLine', isLocalCommandLine],
  ['isBareCommandLine', isBareCommandLine],
  ['commandIsLocalForAttachments', commandIsLocalForAttachments],
  ['resolveSubmitDelivery', resolveSubmitDelivery],
  ['normalizeSkillInvocation', normalizeSkillInvocation],
  ['shouldConsumeAdvertisedMiss', shouldConsumeAdvertisedMiss],
  ['interruptAgent', interruptAgent],
  ['createViewerOpenToken', createViewerOpenToken],
  ['teardownViewerForSessionSwap', teardownViewerForSessionSwap],
  ['viewerActionCapability', viewerActionCapability],
  ['matchPendingSubagentCall', matchPendingSubagentCall],
  ['subagentJobTranscriptId', subagentJobTranscriptId],
  ['taskRowSelectionDisposition', taskRowSelectionDisposition],
  ['subagentJobViewHint', subagentJobViewHint],
  ['isPlainExitPrompt', isPlainExitPrompt],
  ['foldQueueRows', foldQueueRows],
  ['dangerCommand', dangerCommand],
  ['runningProfile', runningProfile],
  ['hostRunningProfile', hostRunningProfile],
  ['resumeCommand', resumeCommand],
  ['foldCompactionEvent', foldCompactionEvent],
  ['settleCompactionSurface', settleCompactionSurface],
  ['busyAfterTurnBoundary', busyAfterTurnBoundary],
  ['contextRefreshKind', contextRefreshKind],
  ['compactingFromLog', compactingFromLog],
]

test('every surviving package-root value export is present and Direct runner exports are retired', async () => {
  for (const [exportName, value] of VALUE_EXPORTS) {
    assert.notEqual(value, undefined, `missing root export: ${exportName}`)
  }
  const mod = await import('../../src/index.ts') as Record<string, unknown>
  for (const retired of ['apply', 'name', 'inject', 'composeAgent', 'recordedPreset', 'resolveInitialCatalog']) {
    assert.equal(retired in mod, false, `retired Direct root export must be absent: ${retired}`)
  }
  const _typeCheck: FrozenPublicTypes | undefined = undefined
  assert.equal(_typeCheck, undefined)
  assert.equal(typeof Config, 'function')
})
