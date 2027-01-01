/**
 * Transcript search-reveal helpers: search presentation sensitivity, reveal
 * owner collection, compact signatures, full-search source snippet projection,
 * viewport-anchor identity, semantic snapshots and block-height rules. Owned
 * by the TUI surface (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/search-reveal-helpers
 */

import { rawSourceRangeForNormalizedMatch } from '../../domain/transcript/search.ts'
import { planVisualPlacement } from '../../domain/visual/placement.ts'
import { assistantVisualPresentation } from '../../domain/visual/presentation.ts'
import type { MessagePresentationSnapshot } from '../../extension/public-types.ts'
import type { TranscriptMessage } from '../../transcript.ts'
import {
  compactActionSignature,
  compactActionStatsSignature,
  type CompactActionPresentation,
} from '../../tui/components/transcript/compact-process-preview.ts'
import type { RenderedSearchSelection } from '../../tui/components/transcript/search-presentation.ts'
import type { PaintedTargetSegment } from '../../tui/components/transcript/search-viewport.ts'
import { sanitizedPhysicalLine } from '../../tui/presentation/lines.ts'
import type { ActivityClock } from '../../tui/transcript/activity-clock.ts'
import {
  deepestCommonTranscriptContainer,
  type TranscriptContainerOwner,
  type TranscriptContainerPath,
} from '../../tui/transcript/container-owner.ts'
import {
  contextPresentationKind,
  type ContextCluster,
} from '../../tui/transcript/context-structure.ts'
import type { CompactWorkSummary } from '../../tui/transcript/work-summary.ts'
import {
  SNIPPET_MAX_SOURCE_LENGTH,
  searchSourceSnippetTextIsSafe,
  snippetEndAfter,
  snippetStartBefore,
  snippetTokenEnd,
  snippetTokenStart,
} from './search-snippet.ts'
import { deepFreeze, safeParseArgs } from './transcript-values.ts'
import type {
  FullscreenRowEntry,
  RenderedTranscriptBlock,
  SearchRevealPath,
  TranscriptRenderBlock,
  TranscriptSearchPresentationTarget,
  TranscriptViewportAnchorPoint,
} from './types.ts'

/** Whether a card's RENDERED ROWS (not just its expansion) depend on the
 * search presentation target: the Workflow card grows a search-only context
 * row and the PTC root's sub-call bodies can be search-forced open. */
export function searchPresentationSensitive(message: TranscriptMessage): boolean {
  return message.kind === 'workflow' || (message.kind === 'tool' && (message.subCalls?.length ?? 0) > 0)
}

/** Apply the current temporary reveal's Work/cluster owners to the projection
 * sets. The paths were resolved once for both requests. */
export function applyRevealOwners(
  path: SearchRevealPath | undefined,
  workOwners: Set<TranscriptMessage>,
  clusterOwners: Set<TranscriptMessage>,
): void {
  for (const owner of path ?? []) {
    if (owner.kind === 'work') workOwners.add(owner.owner)
    else if (owner.kind === 'context-cluster') clusterOwners.add(owner.owner)
  }
}

/** The outer-to-inner semantic container ancestry of one rendered block.
 * Message/preview rows carry the path from the projection; a Focus Thought
 * header, a Work header and a cluster header synthesize their own container.
 * The row map never infers ancestry from neighboring geometry. */
export function rowContainerPath(block: TranscriptRenderBlock): TranscriptContainerPath | undefined {
  if (block.kind === 'message' || block.kind === 'streaming-tool-previews') {
    return block.containerPath
  }
  if (block.kind === 'activity') return [{ kind: 'focus-root', turn: block.activity.turn }]
  if (block.kind === 'work') return block.containerPath ?? [{ kind: 'work', owner: block.span.owner }]
  if (block.kind === 'context-cluster') {
    return block.containerPath ?? [{ kind: 'context-cluster', owner: block.cluster.owner }]
  }
  return undefined
}

export function compactWorkSignature(
  summary: CompactWorkSummary,
  action: CompactActionPresentation | undefined,
  preparingSummary: string | undefined,
  showPreview: boolean,
  clock: ActivityClock | undefined,
  turnEpoch: string,
): string {
  const timing = summary.timing
  return [
    compactActionStatsSignature(summary.actionStats),
    summary.think?.text ?? '',
    summary.think?.running === true ? '1' : '0',
    compactActionSignature(action),
    preparingSummary ?? '',
    timing === undefined ? '' : `${timing.startedAt}\u0000${timing.endedAt ?? ''}\u0000${timing.running ? '1' : '0'}`,
    showPreview ? '1' : '0',
    // The finalized Activity clock's STRUCTURAL facts: the start/end, the
    // open/closed state and the canonical-trailing fact. The live DECISION's
    // volatile inputs (live tail / displayed-subject running) stay
    // render-time and deliberately do not churn this signature — but every
    // structural fact the cached clock's `isLive` reads MUST be here, or a
    // cached card keeps a stale liveness (e.g. a synthetic/untimed boundary
    // row appended after an open span flips `trailing` without touching
    // start/end).
    clock === undefined
      ? ''
      : `${clock.startedAt}\u0000${clock.endedAt ?? ''}\u0000${clock.open ? '1' : '0'}\u0000${clock.trailing ? '1' : '0'}`,
    turnEpoch,
  ].join('\u0000')
}

/** The content signature of one cluster card: the structured member names
 * its summary renders (never payload text). */
export function compactClusterSignature(cluster: ContextCluster): string {
  return cluster.members
    .map(member => member.kind === 'system'
      ? `${member.label ?? ''}|${contextPresentationKind(member) ?? ''}`
      : '')
    .join('\u0000')
}

/** Display-only suppression of a "void" search target: the semantic corpus
 * still contains the hidden marker line, but no painted row does. Suppress
 * the anchor wash for that exact case only; the N/M navigation count and the
 * raw search authority are deliberately unchanged.
 */
export function searchTargetRendersNoOccurrence(message: TranscriptMessage, query: string): boolean {
  if (message.kind !== 'assistant') return false
  const presentation = assistantVisualPresentation(message)
  if (presentation === undefined || presentation.publications.length === 0) return false
  const plan = planVisualPlacement({
    text: message.text,
    ...(message.content === undefined ? {} : { content: message.content }),
    publications: presentation.publications,
  })
  // Reconstruct the SAME raw search-corpus text the folder indexes: all text
  // ContentBlocks concatenated WITHOUT a separator (a query may legitimately
  // cross an image/file block), minus only the consumed marker spans. Also
  // include the delivered-file chunks, whose cross-chunk hits keep the
  // message as their first-chunk owner. Suppression then means "this query
  // exists ONLY inside hidden marker text", not merely "not in one planner
  // piece".
  const blocks = message.content ?? [{ type: 'text' as const, text: message.text }]
  const markersByBlock = new Map<number, { start: number; end: number }[]>()
  for (const piece of plan.pieces) {
    if (piece.kind !== 'visual' || piece.blockIndex === null
      || piece.markerStart === undefined || piece.markerEnd === undefined) continue
    const markers = markersByBlock.get(piece.blockIndex) ?? []
    markers.push({ start: piece.markerStart, end: piece.markerEnd })
    markersByBlock.set(piece.blockIndex, markers)
  }
  let residual = ''
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.type !== 'text') continue
    let cursor = 0
    for (const marker of (markersByBlock.get(blockIndex) ?? []).sort((left, right) => left.start - right.start)) {
      residual += block.text.slice(cursor, marker.start)
      cursor = marker.end
    }
    residual += block.text.slice(cursor)
  }
  if (message.deliverables !== undefined) {
    for (const file of message.deliverables) residual += ` ${file.path} ${file.description ?? ''}`
  }
  const normalize = (value: string): string => value.replace(/\s+/gu, ' ').trim().toLowerCase()
  return !normalize(residual).includes(normalize(query))
}

export function projectFullSearchSourceSnippet(
  target: TranscriptSearchPresentationTarget,
  message: Extract<TranscriptMessage, { kind: 'user' | 'thinking' }>,
): string | undefined {
  const range = target.match.normalizedSourceRange
  if (range === undefined) return undefined
  if (message.text.length > SNIPPET_MAX_SOURCE_LENGTH) return undefined
  const normalizedQuery = target.query.trim().toLowerCase()
  if (normalizedQuery === '') return undefined
  if (message.text.toLowerCase().slice(range.start, range.end) !== normalizedQuery) return undefined
  const rawRange = rawSourceRangeForNormalizedMatch(message.text, range)
  if (rawRange === undefined) return undefined
  const displayStart = snippetStartBefore(message.text, rawRange.start, 12)
  const displayEnd = snippetEndAfter(message.text, rawRange.end, 12)
  // The guard is the displayed window EXPANDED to whole whitespace-delimited
  // tokens: a twelve-grapheme window can split an address/URL/path into a
  // fragment the classifier would miss, so the classifier must see the whole
  // token that overlaps the displayed context.
  const guardStart = snippetTokenStart(message.text, displayStart)
  const guardEnd = snippetTokenEnd(message.text, displayEnd)
  if (guardStart === undefined || guardEnd === undefined) return undefined
  if (!searchSourceSnippetTextIsSafe(message.text.slice(guardStart, guardEnd))) return undefined
  const rawSnippet = message.text.slice(displayStart, displayEnd)
  // BOTH the raw display window and the projected single row must be safe:
  // the raw one proves there is no escape/control span hiding in what would
  // be displayed, the projected one proves the display row itself.
  if (!searchSourceSnippetTextIsSafe(rawSnippet)) return undefined
  const line = sanitizedPhysicalLine(rawSnippet)
  if (!searchSourceSnippetTextIsSafe(line)) return undefined
  return line
}

/** The semantic turn owner of a rendered block. Do not use the Focus
 * collapse owner here: that marker is an interaction target, not turn
 * membership, and final assistant rows deliberately have no marker. */
export function focusLiveTurnOf(block: TranscriptRenderBlock): number | undefined {
  if (block.kind === 'activity') return block.activity.turn
  if (block.kind === 'streaming-tool-previews') return block.turn
  if (block.kind === 'pending-tail') return undefined
  if (block.kind === 'inherited-history-fold') return undefined
  if (block.kind === 'work') return block.span.turn
  if (block.kind === 'context-cluster') return block.cluster.turn
  return 'turn' in block.message ? block.message.turn : undefined
}

/** The normal physical height charged to one rendered block, preserving the
 * existing zero-row and original-index Spacer rules exactly. */
export function normalTranscriptBlockHeight(
  entry: RenderedTranscriptBlock,
  index: number,
  total: number,
): number {
  if (entry.rendered.length === 0 && !entry.truncatedMarker) return 0
  const trailing = index < total - 1 ? 1 : 0
  return entry.rendered.length + (entry.truncatedMarker ? 1 : 0) + trailing
}

/** The proven cells of one current search selection, in block-relative
 * DOCUMENT rows (the welcome offset is added by the caller). A selection with
 * no proven cells returns `undefined`, which makes the occlusion solver fall
 * back to the conservative full-width anchor rows — never to guessed columns. */
export function paintedSegmentsForSelection(
  selection: RenderedSearchSelection,
  blockContentRow: number,
): readonly PaintedTargetSegment[] | undefined {
  const segments = (selection.exactPaintedSegments?.length ?? 0) > 0
    ? selection.exactPaintedSegments
    : selection.selectedIndex >= 0 ? selection.matches[selection.selectedIndex]?.segments : undefined
  if (segments === undefined) return undefined
  return segments.map(segment => ({
    documentRow: blockContentRow + segment.row,
    startCol: segment.startCol,
    endCol: segment.endCol,
  }))
}

/** The viewport-anchor identity of one row-map entry. Shared by the capture
 * and the restore walk so both sides compute the EXACT same kind/turn/
 * occurrence triple (a Compact Work span and a Context cluster are distinct
 * kinds; several of them can share one turn). */
export function viewportAnchorIdentity(entry: FullscreenRowEntry): {
  rowKind: TranscriptViewportAnchorPoint['rowKind']
  turn: number | undefined
  occurrenceKey: string | undefined
} {
  if (entry.pendingKey !== undefined) {
    return { rowKind: 'pending-user', turn: undefined, occurrenceKey: `pending-user:${entry.pendingKey}` }
  }
  const rowKind: TranscriptViewportAnchorPoint['rowKind'] = entry.workOwner !== undefined
    ? 'work'
    : entry.clusterOwner !== undefined
      ? 'context-cluster'
      : entry.activity === undefined ? 'message' : 'activity'
  const turn = entry.message !== undefined && 'turn' in entry.message
    ? entry.message.turn
    : entry.activity?.turn
      ?? (entry.workOwner !== undefined && 'turn' in entry.workOwner ? entry.workOwner.turn : undefined)
      ?? (entry.clusterOwner !== undefined && 'turn' in entry.clusterOwner ? entry.clusterOwner.turn : undefined)
  return { rowKind, turn, occurrenceKey: turn === undefined ? undefined : `${rowKind}:${turn}` }
}

/** The semantic container that OWNS a blank visual row (plan §9): the
 * inter-block spacer charged to `entry` belongs to the DEEPEST container the
 * entry and the FOLLOWING VISIBLE block share (zero-height blocks render
 * nothing and are skipped by the caller). No shared container means the
 * spacer is a boundary/global blank and stays inert — the rule never guesses
 * a "nearest" owner from geometry. */
export function blankRowContainerCollapseOwner(
  entry: Readonly<{ containerPath?: TranscriptContainerPath }>,
  next: Readonly<{ containerPath?: TranscriptContainerPath }> | undefined,
): TranscriptContainerOwner | undefined {
  const current = entry.containerPath
  if (current === undefined || current.length === 0) return undefined
  return deepestCommonTranscriptContainer(current, next?.containerPath ?? [])
}

/**
 * M7: build the semantic presentation snapshot for one message (plan
 * §12 — renderers receive ONLY semantic snapshots, never mutable
 * messages or containers). Returns undefined for kinds a renderer
 * cannot present.
 */
export function semanticSnapshotOf(message: TranscriptMessage): MessagePresentationSnapshot | undefined {
  switch (message.kind) {
    case 'user':
    case 'assistant':
      return { kind: message.kind, turn: message.turn, text: message.text }
    case 'thinking':
      return { kind: 'thinking', turn: message.turn, text: message.text, running: message.running }
    case 'system':
      return { kind: 'system', turn: message.turn, text: message.text, label: message.label, summary: message.summary }
    case 'tool': {
      // A TOOL_NOT_STARTED recovery diagnostic is Host-owned evidence:
      // an extension tool renderer sees a `tool` snapshot as an
      // executed/running lifecycle, which would contradict the recovery
      // fact (the request never started). Returning undefined keeps the
      // row out of both the keyed tool renderers and the message chain.
      if (message.origin === 'tool-not-started') return undefined
      return {
        kind: 'tool',
        turn: message.turn,
        tool: Object.freeze({
          callId: `${message.turn}:${message.name}:${message.args.slice(0, 32)}`,
          toolName: message.name,
          status: message.status,
          arguments: message.args === '' ? undefined : deepFreeze(safeParseArgs(message.args)),
          result: message.result === '' ? undefined : deepFreeze(safeParseArgs(message.result)),
          expanded: message.turn >= 0,
        }),
      }
    }
    case 'summary':
      return { kind: 'summary', turn: 0, text: message.text }
    case 'command':
      // Host-owned card: extension renderers never present command rows
      // (the public message-renderer snapshot has no command shape yet —
      // post-PR166 plan §12 keeps the extension boundary unchanged).
      return undefined
    case 'workflow':
      // Host-owned card: extension renderers never present workflow
      // records (the host fallback below renders them).
      return undefined
    case 'compaction':
      // Host-owned card: extension renderers never present compaction
      // records (the host fallback below renders them).
      return undefined
  }
}
