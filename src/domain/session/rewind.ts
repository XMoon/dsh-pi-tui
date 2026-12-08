/**
 * Conversation rewind material from the selected durable event window.
 *
 * Rewind is a Client-local picker over the official turn outline. The selected row
 * carries the predecessor `turn/end` sequence and the editor text; the Host
 * owns the actual fork cut, inherited prefix and child metadata through
 * `SessionLifecycle.fork({ sourceSessionId, atSeq })`.
 *
 * This module is pure and transport/UI-neutral: it only maps the event log
 * onto the rewind model. It never constructs a seed, reads persistence or
 * creates an Agent — the picker rows live in `app/surface/rewind-presentation.ts` and the
 * Direct compatibility outline fold in `runtime/direct/turn-outline-compat.ts`.
 * @module @xmoon76/dsh-pi-tui/domain/session/rewind
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { textOf } from '../transcript/folder.ts'
import { userBlocksVisibleNow } from '../transcript/content-blocks.ts'

/** One rewindable user turn. */
export interface RewindCandidate {
  /** The predecessor completed `turn/end` sequence sent to Host fork. */
  forkAtSeq: number
  /** The turn number (`turn/start` data), for the picker row. */
  turn: number
  /** The text restored into the editor after a committed rewind. */
  editorText: string
  /** Whether the selected prompt contains non-text content. */
  hasNonTextContent: boolean
}

/** Whether one user/message event is a DIRECT human prompt. Injected context,
 * skill bodies, system reminders and goal continuations answer false. */
export function isHumanTurnMessage(event: SessionEvent<'user/message'>): boolean {
  return event.data.source.kind === 'user'
}

/** Whether a message is empty for rewind purposes: mirror the transcript's
 * finalized user-content visibility rule. Consumed by the Direct compatibility
 * outline fold as well as selected-window material resolution. */
export function isEmptyMessage(blocks: readonly ContentBlock[]): boolean {
  return !userBlocksVisibleNow(blocks)
}

/** One-line, width-bounded preview of a prompt (whitespace collapsed).
 * Consumed by the Direct compatibility outline fold. */
export function singleLinePreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 117)}…` : flat
}

/**
 * Derive the EXACT rewind material for one selected turn from the durable
 * events a `loadThrough(turnStartSeq)` window returned (§4.3): the
 * selected direct human message's FULL editor text (never the outline's
 * bounded preview), its non-text marker, and the predecessor valid
 * `turn/end` fork boundary.
 * @param events - the loaded window's durable events (source order).
 * @param selectedTurnStartSeq - the selected row's `turn/start` seq.
 * @returns the exact candidate, or undefined when the window cannot derive
 *  it (a malformed span never invents a fork point).
 */
export function rewindCandidateOfLoadedWindow(
  events: readonly SessionEvent[],
  selectedTurnStartSeq: number,
): RewindCandidate | undefined {
  // Locate the selected turn's start; remember the latest turn/end before it.
  let selectedTurn: number | undefined
  for (const event of events) {
    if (event.type !== 'turn/start') continue
    if (Number(event.seq) === selectedTurnStartSeq) {
      selectedTurn = event.data.turn
      break
    }
  }
  if (selectedTurn === undefined) return undefined
  // Only a prompt inside the selected turn can be restored. A non-human
  // turn may still have an outline row; never borrow a later turn's prompt.
  let primary: { blocks: readonly ContentBlock[] } | undefined
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq <= selectedTurnStartSeq) continue
    if (event.type === 'turn/end' || event.type === 'turn/start') break
    if (event.type !== 'user/message') continue
    if (!isHumanTurnMessage(event) || isEmptyMessage(event.data.content)) continue
    primary = { blocks: event.data.content }
    break
  }
  if (primary === undefined) return undefined
  // The predecessor boundary: the LAST valid turn/end BEFORE the selected
  // turn/start (a first turn therefore has none — the outline excludes it,
  // and a loaded window that cannot prove one never invents it).
  let forkAtSeq: number | undefined
  for (const event of events) {
    if (event.type !== 'turn/end') continue
    const seq = Number(event.seq)
    if (seq >= selectedTurnStartSeq) break
    forkAtSeq = seq
  }
  if (forkAtSeq === undefined) return undefined
  const editorText = textOf(primary.blocks)
  return {
    forkAtSeq,
    turn: selectedTurn,
    editorText,
    hasNonTextContent: primary.blocks.some(block => block.type !== 'text'),
  }
}
