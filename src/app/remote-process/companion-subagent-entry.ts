/**
 * Backwards-compatible exported wrapper for the shared Tier-Conversation
 * companion session entry.
 *
 * @module app/remote-process/companion-subagent-entry
 */

import {
  runCompanionConversationSession,
  type CompanionConversationSessionOptions,
} from './companion-conversation-entry.ts'

export type CompanionSubagentSessionOptions = CompanionConversationSessionOptions

export async function runCompanionSubagentSession(options: CompanionConversationSessionOptions): Promise<number> {
  if (options.payload.target.kind !== 'subagent') {
    throw new Error('companion subagent session: expected a subagent target')
  }
  return await runCompanionConversationSession(options)
}
