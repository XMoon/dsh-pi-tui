/**
 * Transcript disclosure classification helpers: which messages own a generic
 * compact/full fold, which are Focus secondaries or standalone cards, and the
 * mount-shape action of the long-user disclosure. Owned by the TUI surface
 * (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/disclosure
 */

import { isSurfacedContext, transcriptTurnOf } from '../../domain/transcript/semantics.ts'
import type { TranscriptMessage } from '../../transcript.ts'
import { DELIVERED_FILES_FOLDED_LIMIT } from '../../tui/components/transcript-leaves.ts'
import type { UserDisclosureAction, UserDisclosureHit } from './types.ts'

/** How many most-recent turns Ctrl+O expands; mirrors pi's default. */
export const EXPAND_RECENT_TURNS = 3

/** Whether a message has a generic compact/full disclosure of its own.
 * Workflow is deliberately NOT in the set (PR2 plan §7.1/§12.3): the
 * Workflow card owns its own Run/Phase disclosure and must never be wrapped
 * in a second generic fold. Surfaced context remains generic-foldable so its
 * own click/search disclosure can survive independently of a Thought root.
 * A COMMAND row owns its own standalone disclosure the same way (a real
 * `kind: 'command'` node renders through the Command-owned host path). */
export function isFoldableMessageDisclosure(message: TranscriptMessage): boolean {
  return message.kind === 'thinking'
    || message.kind === 'tool'
    || message.kind === 'system'
    || message.kind === 'compaction'
    || message.kind === 'command'
}

/** A compaction card WITHOUT an admitted numeric model turn: real standalone
 * control evidence whose disclosure is owned by the CARD itself. It must never
 * read a Thought/Work root action or follow the numeric Context route (the
 * fold's placement anchor is not semantic ownership). Numeric compaction keeps
 * the existing recent-turn Context rule. */
export function isStandaloneCompactionDisclosure(message: TranscriptMessage): boolean {
  return message.kind === 'compaction' && transcriptTurnOf(message) === undefined
}

/** Whether a generic foldable message is a Thought-owned Focus secondary.
 * Surfaced context is persistent input/context, not process revealed by the
 * Thought, so root auto-reveal and secondary cleanup must exclude it. */
export function isFocusSecondaryDisclosure(message: TranscriptMessage): boolean {
  // A COMMAND row is a turn-less standalone BOUNDARY, never Thought-owned
  // process detail: its own fold must stay independent of the Focus root, so
  // it is exempt exactly like a settled surfaced-interaction card (nor may a
  // root collapse reset a command card the user opened).
  return isFoldableMessageDisclosure(message) && !isSurfacedContext(message) && message.kind !== 'command'
}

/** Whether a message is a TEXT-ONLY durable user message — the only kind
 * eligible for the long-user-message disclosure. Mixed-content user bubbles
 * (attachment/image/file blocks) keep their existing presentation. The
 * width-dependent "long enough" decision stays in the render layer; this
 * helper only classifies the message. User messages are deliberately NOT
 * folded into {@link isFoldableMessageDisclosure}: they are turn
 * foundations, not process detail. */
export function isUserMessageDisclosureCandidate(message: TranscriptMessage): message is Extract<TranscriptMessage, { kind: 'user' }> {
  return message.kind === 'user'
    && !(message.content !== undefined && message.content.some(block => block.type !== 'text'))
}

/** Whether one assistant message owns a delivered-files disclosure with a
 * VISIBLE effect (more files than the folded limit). Deliberately narrow:
 * assistant messages are not generic foldable cards, so they are never folded
 * into {@link isFoldableMessageDisclosure}; only the capped tail gets a master
 * owner, and a short tail mints no override that would have no visual effect. */
export function isDeliveredFilesDisclosureCandidate(
  message: TranscriptMessage,
): message is Extract<TranscriptMessage, { kind: 'assistant' }> {
  return message.kind === 'assistant'
    && message.deliverables !== undefined
    && message.deliverables.length > DELIVERED_FILES_FOLDED_LIMIT
}

/** The mount-shape signature of one block's long-user disclosure hits: the
 * mounted tree differs between the collapsed marker render and the expanded
 * body render, so a change must take the structural rebuild path instead of
 * an in-place content refresh. */
export function userDisclosureMountAction(
  hits: ReadonlyArray<UserDisclosureHit> | undefined,
): UserDisclosureAction | undefined {
  if (hits === undefined || hits.length === 0) return undefined
  return hits.some(hit => hit.action === 'collapse') ? 'collapse' : 'expand'
}
