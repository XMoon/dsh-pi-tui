/**
 * Pure transcript value helpers: structural equality, JSON/deep-freeze
 * normalization, patch-location counting and pending-row identity keys.
 * Owned by the TUI surface (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/transcript-values
 */

import type { PendingContextRow, PendingTailRow, PendingUserRow } from '../../app/surface/pending-presentation.ts'
import type { StreamingToolPreview } from '../../app/surface/streaming-tool-preparing.ts'
import type { SenderLabelLookup } from '../../tui/components/transcript/agent-context-title.ts'
import { sameTranscriptContainerPath } from '../../tui/transcript/container-owner.ts'
import type { ContextCluster } from '../../tui/transcript/context-structure.ts'
import type { TranscriptWorkSpan } from '../../tui/transcript/structure.ts'
import { parseApplyPatchInput } from '../../tui/transcript/tool-presentation.ts'
import type { TranscriptRenderBlock } from './types.ts'

/** Structural equality for the status sections (plain JSON-safe data):
 * the projection only commits sections whose CONTENT changed — a
 * same-value setStatus must not churn the store's revision. Shared with
 * the runner's refreshStatus (same-value refreshes must not churn the
 * store's revision nor the command runner's refresh). */
export function plainSectionEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!plainSectionEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false
  }
  return true
}

/** The stable presentation identity of one pending-user row: the rpc
 * correlation when present (a local echo and its authoritative occurrence
 * share it), the occurrence/request id otherwise. Never text, and never the
 * entry index — a projection update must not transfer disclosure state (or a
 * stale click) to a different pending row. */
export function pendingUserDisclosureKey(row: PendingUserRow): string {
  return row.rpcId !== undefined ? `rpc:${row.rpcId}` : `id:${row.id}`
}

/** The stable presentation identity of one pending tail row, in either lane
 * kind: the user form is the rpc correlation when present (a local echo and
 * its authoritative occurrence share it); the context form is the Host
 * occurrence id under its own namespace (it never correlates with a local
 * echo, and the namespace keeps a user `id:` key from ever colliding with a
 * context one). Never text, and never the entry index — a projection update
 * must not transfer disclosure state (or a stale click) to a different
 * pending row. */
export function pendingTailRowKey(item: PendingTailRow): string {
  return item.kind === 'user'
    ? (item.row.rpcId !== undefined ? `rpc:${item.row.rpcId}` : `id:${item.row.id}`)
    : `ctx:${item.row.id}`
}

/** Parse a tool args/result string as JSON for the semantic snapshot
 * (best-effort: an unparsable raw string is passed through as-is). */
export function safeParseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** The distinct touched-path count of an apply_patch call, for its diff header
 * mode. Invalid args return 0 and keep the generic card path. */
export function applyPatchLocationsCount(argsRaw: string): number {
  const parsed = safeParseArgs(argsRaw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0
  const input = (parsed as Record<string, unknown>).input
  return typeof input === 'string' ? parseApplyPatchInput(input)?.locations.length ?? 0 : 0
}

/** Deep-freeze a parsed JSON value (round-1 finding 4: the public
 * snapshot contract is deeply immutable — a renderer must never mutate
 * the arguments/result it received, and a mutation must never leak into
 * a later renderer in the same chain). */
export function deepFreeze(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
    return Object.freeze(value)
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return Object.freeze(value)
}

/** Compare the semantic container ancestry of two blocks (absent === absent). */
function sameBlockContainerPath(left: TranscriptRenderBlock, right: TranscriptRenderBlock): boolean {
  const leftPath = 'containerPath' in left ? left.containerPath : undefined
  const rightPath = 'containerPath' in right ? right.containerPath : undefined
  if (leftPath === undefined || rightPath === undefined) return leftPath === rightPath
  return sameTranscriptContainerPath(leftPath, rightPath)
}

/** Compare one Work span's presentation TOPOLOGY: the stable owner identity
 * plus the raw member identity order. Content changes (thinking text, tool
 * status) keep both, so the collapsed header can refresh in place; a boundary
 * change or a member add/remove is structural. */
export function sameWorkSpanShape(left: TranscriptWorkSpan, right: TranscriptWorkSpan): boolean {
  if (left.owner !== right.owner || left.members.length !== right.members.length) return false
  for (let index = 0; index < left.members.length; index += 1) {
    if (left.members[index] !== right.members[index]) return false
  }
  return true
}

/** The same topology comparison for one ambient Context cluster. */
export function sameContextClusterShape(left: ContextCluster, right: ContextCluster): boolean {
  if (left.owner !== right.owner || left.members.length !== right.members.length) return false
  for (let index = 0; index < left.members.length; index += 1) {
    if (left.members[index] !== right.members[index]) return false
  }
  return true
}

/** Compare only the mounted block topology. Content and activity revisions are
 * deliberately excluded so they can use the in-place refresh path. */
export function sameTranscriptBlockShape(left: TranscriptRenderBlock, right: TranscriptRenderBlock): boolean {
  if (left.kind !== right.kind || !sameBlockContainerPath(left, right)) return false
  if (left.kind === 'message' && right.kind === 'message') {
    if (left.message.kind === 'summary' || right.message.kind === 'summary') {
      return left.message.kind === 'summary' && right.message.kind === 'summary'
        && left.message.text === right.message.text
    }
    return left.message === right.message && left.truncated === right.truncated
  }
  if (left.kind === 'activity' && right.kind === 'activity') {
    return left.activity === right.activity && left.owner === right.owner
  }
  if (left.kind === 'work' && right.kind === 'work') return sameWorkSpanShape(left.span, right.span)
  if (left.kind === 'context-cluster' && right.kind === 'context-cluster') {
    return left.expanded === right.expanded && sameContextClusterShape(left.cluster, right.cluster)
  }
  if (left.kind === 'streaming-tool-previews' && right.kind === 'streaming-tool-previews') {
    return left.turn === right.turn
      && sameStreamingToolPreviewShape(left.previews, right.previews)
  }
  if (left.kind === 'pending-tail' && right.kind === 'pending-tail') {
    return pendingTailRowKey(left.item) === pendingTailRowKey(right.item)
  }
  if (left.kind === 'inherited-history-fold' && right.kind === 'inherited-history-fold') {
    return left.sideSessionId === right.sideSessionId
      && left.folded === right.folded
      && left.inheritedCount === right.inheritedCount
      && left.hasUnloadedOlder === right.hasUnloadedOlder
      && left.parentTitle === right.parentTitle
  }
  return false
}

/** Compare preview slot identity; argument/name changes remain content-only. */
function sameStreamingToolPreviewShape(left: readonly StreamingToolPreview[], right: readonly StreamingToolPreview[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a.callId !== b.callId || a.turn !== b.turn || a.step !== b.step || a.index !== b.index) return false
  }
  return true
}

export function sameStreamingToolPreviews(left: readonly StreamingToolPreview[], right: readonly StreamingToolPreview[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a.callId !== b.callId || a.turn !== b.turn || a.step !== b.step || a.index !== b.index
      || a.name !== b.name || a.argumentBytes !== b.argumentBytes || a.summary !== b.summary || a.scanPrefix !== b.scanPrefix) return false
  }
  return true
}

function samePendingUserRow(left: PendingUserRow, right: PendingUserRow): boolean {
  return left.id === right.id && left.rpcId === right.rpcId && left.text === right.text
    && left.local === right.local && left.status === right.status && left.foldableText === right.foldableText
}

function samePendingContextRow(left: PendingContextRow, right: PendingContextRow): boolean {
  return left.id === right.id && left.text === right.text
}

/** Whether one pending tail row's PRESENTATION is unchanged, so the content
 * refresh keeps the already-mounted component (per lane kind). */
export function samePendingTailRow(left: PendingTailRow, right: PendingTailRow): boolean {
  return left.kind === right.kind
    && (left.kind === 'user' && right.kind === 'user'
      ? samePendingUserRow(left.row, right.row)
      : left.kind === 'context' && right.kind === 'context'
        ? samePendingContextRow(left.row, right.row)
        : false)
}

/** Whether two sender-label snapshots denote the same resolved names. */
export function sameSenderLabels(left: SenderLabelLookup, right: SenderLabelLookup): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const [id, name] of left) {
    if (right.get(id) !== name) return false
  }
  return true
}
