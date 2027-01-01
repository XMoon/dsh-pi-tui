/**
 * Fullscreen transcript row geometry and hit resolution: rendered-block region
 * mapping, painted deliverable/action-card/image row hits, row-map entries,
 * modal inspection safety, action-card maps and transcript block text rows.
 * Owned by the TUI surface (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/transcript-hit-geometry
 */

import type { ActionCardId } from '@deepseek-ai/dsh-action-cards/types'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { Container, Text, type Component } from '@xmoon76/pi-tui'
import { fileAttachmentSummary } from '../../domain/media/file-summary.ts'
import { finalizedBlockFallbackText } from '../../domain/transcript/content-blocks.ts'
import { assistantVisualPresentation } from '../../domain/visual/presentation.ts'
import { transcriptSearchSourceKey, type TranscriptMessage } from '../../transcript.ts'
import { DeliveredFilesComponent } from '../../tui/components/transcript-leaves.ts'
import type { SearchSourceRegion } from '../../tui/components/transcript/search-presentation.ts'
import { prefixedSelectionRows } from '../../tui/components/transcript/selection-provenance.ts'
import { stripActionCardFences } from '../../tui/presentation/action-cards.ts'
import type { TranscriptContainerOwner } from '../../tui/transcript/container-owner.ts'
import { contextPresentationKind } from '../../tui/transcript/context-structure.ts'
import { isCompactActionTool } from '../../tui/transcript/tool-presentation.ts'
import { pendingTailRowKey } from './transcript-values.ts'
import type {
  FullscreenActionCardRowHit,
  FullscreenDeliverableRowHit,
  FullscreenImageRowHit,
  FullscreenRowEntry,
  RenderedTranscriptBlock,
  TranscriptActionCardHit,
  TranscriptDeliverableHit,
  UserDisclosureHit,
  WorkflowHit,
} from './types.ts'

/** The PROVEN path/description regions of an assistant card's delivered-files
 * tail. The owning component records each field's row/column span on render;
 * the walker only adds the component's block-relative offset (prior children
 * heights), so the geometry belongs to the CURRENT render output. */
export function deliverableFieldRegionsOf(
  component: Component,
  width: number,
  message: TranscriptMessage,
): ReadonlyArray<SearchSourceRegion> | undefined {
  if (message.kind !== 'assistant' || message.deliverables === undefined || message.deliverables.length === 0) return undefined
  if (!(component instanceof Container)) return undefined
  let row = 0
  for (const child of component.children) {
    if (child instanceof DeliveredFilesComponent) {
      child.render(width)
      const regions: SearchSourceRegion[] = []
      for (const span of child.lastFieldSpans) {
        // The path is RELATIVIZED (a dropped raw prefix shifts every
        // ordinal): position-only, anchor the path row.
        if (span.pathEnd > span.pathStart) {
          regions.push({
            sourceKey: transcriptSearchSourceKey({ kind: 'assistant-deliverable', index: span.index, field: 'path' }),
            anchorRow: row + span.pathRow,
            rowStart: row + span.pathRow,
            rowEnd: row + span.pathRow + 1,
            columns: { startCol: span.pathStart, endCol: span.pathEnd },
            enumerable: false,
          })
        }
        // The description is rendered verbatim but WRAPPED: `wrapTextWithAnsi`
        // hard-breaks over-wide tokens, and the rendered matcher turns every
        // physical line boundary into a space — so a raw occurrence can
        // disappear and a surviving one would be renumbered. Anchor at the
        // first description row; never enumerate.
        const first = span.descriptionRows[0]
        const last = span.descriptionRows[span.descriptionRows.length - 1]
        if (first !== undefined && last !== undefined) {
          regions.push({
            sourceKey: transcriptSearchSourceKey({ kind: 'assistant-deliverable', index: span.index, field: 'description' }),
            anchorRow: row + first.row,
            rowStart: row + first.row,
            rowEnd: row + last.row + 1,
            enumerable: false,
          })
        }
      }
      return regions
    }
    row += child.render(width).length
  }
  return undefined
}

/** Build one row-map entry from the shared rendered metadata. */
export function fullscreenRowEntry(
  entry: RenderedTranscriptBlock,
  height: number,
  hasTrailingSpacer: boolean,
): FullscreenRowEntry {
  const block = entry.block
  return {
    ...(block.kind === 'message' ? { message: block.message } : block.kind === 'activity' ? { activity: block.activity } : {}),
    ...(block.kind === 'pending-tail' ? { pendingKey: pendingTailRowKey(block.item) } : {}),
    ...(block.kind === 'work' ? { workOwner: block.span.owner } : {}),
    ...(block.kind === 'context-cluster' ? { clusterOwner: block.cluster.owner } : {}),
    ...(block.kind === 'inherited-history-fold'
      ? { inheritedFoldSideId: block.sideSessionId, inheritedFolded: block.folded }
      : {}),
    ...(entry.containerPath === undefined ? {} : { containerPath: entry.containerPath }),
    height,
    attachments: entry.attachments,
    visuals: entry.visuals,
    deliverables: entry.deliverables,
    actionCards: entry.actionCards,
    ...(entry.subCallHits === undefined ? {} : { subCallHits: entry.subCallHits }),
    ...(entry.workflowHits === undefined ? {} : { workflowHits: entry.workflowHits }),
    ...(entry.userDisclosureHits === undefined ? {} : { userDisclosureHits: entry.userDisclosureHits }),
    hasTrailingSpacer,
  }
}

/** The painted delivered-files action cells of one row-map entry (PR1):
 * each painted `Details` / `Browse all` verb keeps its EXACT cell range and
 * hit identity; the snapshot describes only what the user actually saw. */
export function fullscreenDeliverableRowHits(entry: FullscreenRowEntry): ReadonlyArray<FullscreenDeliverableRowHit> {
  const byRow = new Map<number, Array<{ startCol: number; endCol: number; hitId: string }>>()
  for (const hit of entry.deliverables) {
    const segments = byRow.get(hit.row) ?? []
    segments.push({ startCol: hit.startCol, endCol: hit.endCol, hitId: hit.hitId })
    byRow.set(hit.row, segments)
  }
  return [...byRow].map(([row, segments]) => ({ row, segments }))
}

/** Resolve ONE painted delivered-files descriptor against a press/release
 * column. A row listed here NEVER falls through to the card/container
 * ladder: a cell outside every painted verb resolves `inert`. `undefined`
 * means the row carries no delivered-files descriptor. */
export function resolvePaintedDeliverableRowHit(
  hits: ReadonlyArray<FullscreenDeliverableRowHit> | undefined,
  inMessage: number,
  x: number,
): { hitId: string; span: { startCol: number; endCol: number } } | undefined {
  const hit = hits?.find(candidate => candidate.row === inMessage)
  if (hit === undefined) return undefined
  for (const segment of hit.segments) {
    if (segment.endCol > segment.startCol && x >= segment.startCol && x < segment.endCol) {
      return { hitId: segment.hitId, span: { startCol: segment.startCol, endCol: segment.endCol } }
    }
  }
  const first = hit.segments[0]
  return first === undefined
    ? { hitId: 'inert', span: { startCol: 0, endCol: 0 } }
    : { hitId: 'inert', span: { startCol: first.startCol, endCol: first.endCol } }
}

export function fullscreenActionCardRowHits(entry: FullscreenRowEntry): ReadonlyArray<FullscreenActionCardRowHit> {
  const byRow = new Map<number, Array<{ startCol: number; endCol: number; hitId: string }>>()
  for (const hit of entry.actionCards) {
    const segments = byRow.get(hit.row) ?? []
    segments.push({ startCol: hit.startCol, endCol: hit.endCol, hitId: hit.hitId })
    byRow.set(hit.row, segments)
  }
  return [...byRow].map(([row, segments]) => ({ row, segments }))
}

export function resolvePaintedActionCardRowHit(
  hits: ReadonlyArray<FullscreenActionCardRowHit> | undefined,
  inMessage: number,
  x: number,
): { hitId: string; span: { startCol: number; endCol: number } } | undefined {
  const hit = hits?.find(candidate => candidate.row === inMessage)
  if (hit === undefined) return undefined
  for (const segment of hit.segments) {
    if (segment.endCol > segment.startCol && x >= segment.startCol && x < segment.endCol) {
      return { hitId: segment.hitId, span: { startCol: segment.startCol, endCol: segment.endCol } }
    }
  }
  const first = hit.segments[0]
  return first === undefined
    ? { hitId: 'inert', span: { startCol: 0, endCol: 0 } }
    : { hitId: 'inert', span: { startCol: first.startCol, endCol: first.endCol } }
}

/** Resolve ONE painted image descriptor against a press/release column. A
 * row listed in the image descriptors NEVER falls through to the card or
 * container ladder: an info row outside its control span resolves `inert`
 * (plan §6.2). `undefined` means the row carries no image descriptor. */
export function resolvePaintedImageRowHit(
  imageHits: ReadonlyArray<FullscreenImageRowHit> | undefined,
  inMessage: number,
  x: number,
): { hitId: string; span: { startCol: number; endCol: number } } | undefined {
  const hit = imageHits?.find(candidate => candidate.row === inMessage)
  if (hit === undefined) return undefined
  if (hit.kind === 'body') {
    const bodySpan = { startCol: 0, endCol: hit.controlEndCol }
    if (hit.controlEndCol <= 0 || x >= hit.controlEndCol) return { hitId: 'inert', span: bodySpan }
    return { hitId: hit.hitId, span: bodySpan }
  }
  const span = { startCol: hit.controlStartCol, endCol: hit.controlEndCol }
  if (span.endCol > span.startCol && x >= span.startCol && x < span.endCol) {
    return { hitId: hit.hitId, span }
  }
  return { hitId: 'inert', span }
}

/** Resolve one LIVE image row against a column (Image UX PR2): the info
 * row only acts inside its painted control span (otherwise inert), every
 * visible body row is the occurrence's view target. `undefined` means this
 * row carries no image occurrence. */
/** The delivered-files action under one live cell: the card's painted verb,
 * or `inert` when the row is a tail row but the cell is not a verb (the
 * card's own disclosure ladder must not receive it). */
export function deliverableRowActionAt(
  entry: Readonly<{ deliverables: ReadonlyArray<TranscriptDeliverableHit> }>,
  inMessage: number,
  x: number,
):
  | {
      readonly hitId: string
      readonly kind: 'browse' | 'details' | 'inert'
      readonly fileIndex?: number
      readonly span: { startCol: number; endCol: number }
    }
  | undefined {
  const hit = entry.deliverables.find(candidate => candidate.row === inMessage)
  if (hit === undefined) return undefined
  const span = { startCol: hit.startCol, endCol: hit.endCol }
  if (span.endCol <= span.startCol || x < span.startCol || x >= span.endCol) {
    return { hitId: 'inert', kind: 'inert', span }
  }
  return {
    hitId: hit.hitId,
    kind: hit.action,
    ...(hit.fileIndex === undefined ? {} : { fileIndex: hit.fileIndex }),
    span,
  }
}

/** Resolve one LIVE Action Card tail row against a column. A row carrying a
 * card descriptor never falls through to the card/container toggle ladder. */
export function actionCardRowActionAt(
  entry: Readonly<{ actionCards: ReadonlyArray<TranscriptActionCardHit> }>,
  inMessage: number,
  x: number,
):
  | {
      readonly hitId: string
      readonly kind: 'action' | 'inert'
      readonly cardId?: ActionCardId
      readonly actionId?: string
      readonly span: { startCol: number; endCol: number }
    }
  | undefined {
  const rowHits = entry.actionCards.filter(candidate => candidate.row === inMessage)
  if (rowHits.length === 0) return undefined
  for (const hit of rowHits) {
    const span = { startCol: hit.startCol, endCol: hit.endCol }
    if (span.endCol > span.startCol && x >= span.startCol && x < span.endCol) {
      return { hitId: hit.hitId, kind: 'action', cardId: hit.cardId, actionId: hit.actionId, span }
    }
  }
  const first = rowHits[0]!
  return {
    hitId: 'inert',
    kind: 'inert',
    span: { startCol: first.startCol, endCol: first.endCol },
  }
}

/** The innermost projected container owner of one rendered row, or undefined
 * when the row belongs to no container. */
export function nearestRowContainer(entry: FullscreenRowEntry): TranscriptContainerOwner | undefined {
  const path = entry.containerPath
  return path === undefined || path.length === 0 ? undefined : path[path.length - 1]
}

/** Resolve the long-user disclosure hit covering one entry-relative row,
 * or undefined when that row is inert (the pending status line, the
 * truncation marker row). The ONE resolver shared by the hit-identity map,
 * the click path, and the modal inspection path. */
export function userDisclosureHitAt(
  entry: Readonly<{ userDisclosureHits?: ReadonlyArray<UserDisclosureHit> }>,
  inMessage: number,
): UserDisclosureHit | undefined {
  const hits = entry.userDisclosureHits
  if (hits === undefined) return undefined
  return hits.find(hit => inMessage >= hit.startRow && inMessage < hit.endRow)
}

/** The semantic identity of one Workflow card row hit (the durable
 * run/phase/member/agents target the click acts on). */
export function workflowHitIdentity(hit: WorkflowHit): string {
  switch (hit.kind) {
    case 'run':
      return `workflow:run:${hit.runId}`
    case 'phase':
      return `workflow:phase:${hit.runId}:${hit.phaseKey}`
    case 'member':
      return `workflow:member:${hit.runId}:${hit.seq}:${hit.childId}`
    case 'phase-agents':
      return `workflow:phase-agents:${hit.runId}:${hit.phaseKey}`
    case 'run-agents':
      return `workflow:run-agents:${hit.runId}`
  }
}

/** Resolve a fullscreen physical row to a transcript cell (the entry
 * index + its block-relative row) against a GIVEN projection — a pure
 * map query over stable values (heights + scroll state), never a
 * re-measure. The press path queries the committed paint snapshot; the
 * release click refreshes the live projection first and queries that. */
export function resolveFullscreenTranscriptCell(
  y: number,
  projection: {
    headerHeight: number
    welcomeHeight: number
    scrollTop: number
    viewportHeight: number
    rows: ReadonlyArray<{ height: number }>
  },
): { entryIndex: number; inMessage: number } | undefined {
  const rowInScroll = y - projection.headerHeight
  if (rowInScroll < 0 || rowInScroll >= projection.viewportHeight) return undefined
  const messageRow = rowInScroll + projection.scrollTop - projection.welcomeHeight
  if (messageRow < 0) return undefined
  let row = 0
  for (let index = 0; index < projection.rows.length; index += 1) {
    const entry = projection.rows[index]!
    if (messageRow < row + entry.height) {
      return { entryIndex: index, inMessage: messageRow - row }
    }
    row += entry.height
  }
  return undefined
}

/** A hit identity that is safe to inspect while a response modal owns
 * the screen. This is an explicit positive allowlist: only presentation or
 * disclosure targets pass, while workflow viewers/actions and unknown hits
 * remain inert. */
export function isModalInspectionSafeHit(hitId: string): boolean {
  return hitId.startsWith('user:')
    || hitId.startsWith('pending-user:')
    || hitId.startsWith('focus:toggle:')
    || hitId.startsWith('focus:collapse:')
    || hitId.startsWith('work:toggle:')
    || hitId.startsWith('work:collapse:')
    || hitId.startsWith('cluster:toggle:')
    || hitId.startsWith('cluster:collapse:')
    || hitId.startsWith('ptc:')
    || hitId.startsWith('message:disclosure:')
    || hitId.startsWith('message:toggle:')
    // Image UX PR2: only the READ-ONLY occurrence fold is inspection-safe
    // during a Question/Approval modal. `attachment:view:` opens the image
    // Viewer and must never be reachable from the modal plane.
    || hitId.startsWith('attachment:collapse:')
    || hitId.startsWith('workflow:run:')
    || hitId.startsWith('workflow:phase:')
    || hitId === 'todo:dock'
    || hitId === 'todo:panel'
}

/** Resolve a painted Todo dock/panel row to its presentation target. */
export function fullscreenTodoTop(
  snapshot: {
    termRows: number
    footerHeight: number
    editorHeight: number
    workingHeight: number
    queueHeight: number
    worktreeDockHeight: number
    goalHeight: number
    todoHeight: number
    dockHeight: number
    widgetAboveHeight: number
    widgetBelowHeight: number
    taskQuickHeight: number
    draftPreviewHeight: number
  },
): number {
  const todoBottom = Math.max(0, Math.min(snapshot.termRows,
    snapshot.termRows - snapshot.taskQuickHeight - snapshot.footerHeight
    - snapshot.widgetBelowHeight
    - snapshot.editorHeight
    - snapshot.draftPreviewHeight
    - snapshot.widgetAboveHeight - snapshot.workingHeight
    - snapshot.queueHeight - snapshot.goalHeight))
  return Math.max(0, todoBottom - snapshot.todoHeight)
}

/**
 * Whether a HOST build bakes width-dependent truncation into the
 * component at build time — the FOLDED system / compaction / legacy tool
 * cards (their preview rows truncate to the content width once, so a
 * terminal resize must rebuild them at the new width) and expanded Edit
 * headers (their status-preserving single-line header is built at one
 * width). Render-time width-aware builds (assistant/user markdown and
 * bubbles, Thinking compact with its per-width cache, other expanded card
 * bodies) re-derive every frame and are deliberately excluded: keying them by width
 * would invalidate the whole message cache on every resize and re-run
 * plugin renderers for unchanged content (the renderer-cache
 * contract, plan §23).
 */
export function bakesFoldedWidth(message: TranscriptMessage, expanded: boolean): boolean {
  // The Workflow card bakes EVERY row to the content width (run header,
  // summary, phase/member rows) — a resize must rebuild it at the new
  // width (PR2 plan §16.8).
  if (message.kind === 'workflow') return true
  // A TOOL_NOT_STARTED diagnostic truncates its title row at build time
  // in BOTH the folded and expanded layouts — a resize must rebuild it
  // or the old truncation survives the wider terminal.
  if (message.kind === 'tool' && message.origin === 'tool-not-started') return true
  if (expanded) {
    // An expanded Edit bakes its diff; an expanded PTC root bakes its
    // sub-call rows (truncateToWidth at build time) — both must rebuild
    // on a resize.
    return message.kind === 'tool' && (
      message.name === 'edit'
      || message.name === 'apply_patch'
      || (message.subCalls?.length ?? 0) > 0
    )
  }
  if (message.kind === 'system') {
    // The form-aware standalone Context rows (notice summary, relay body,
    // Session recall) wrap/truncate at RENDER time, so a resize must NOT
    // rebuild them (plan §31.4). Every other folded system row still bakes
    // its one-line width.
    const kind = contextPresentationKind(message)
    return kind !== 'notice' && kind !== 'relay' && kind !== 'recall'
  }
  return message.kind === 'compaction'
    || (message.kind === 'tool' && !isCompactActionTool(message.name, message.args))
    // A folded Command card bakes its one-line head + outcome preview at
    // build time (the expanded outcome body is render-time markdown).
    || (message.kind === 'command' && !expanded)
}

export function actionCardMapFor<T>(root: Map<string, Map<string, T>>, sessionId: string): Map<string, T> {
  let map = root.get(sessionId)
  if (map === undefined) {
    map = new Map()
    root.set(sessionId, map)
  }
  return map
}

/** Whether an Assistant answer carries only Action Card fence content after
 * the display projection, with no other media, chart or deliverables of its
 * own. Such an answer mounts only the card tail, without an empty bullet row.
 */
export function pureActionCardFenceMessage(message: Extract<TranscriptMessage, { kind: 'assistant' }>): boolean {
  if (message.deliverables !== undefined && message.deliverables.length > 0) return false
  const publications = assistantVisualPresentation(message)?.publications
  if (publications !== undefined && publications.length > 0) return false
  const ignored = new Set(['reasoning', 'tool-call'])
  if (message.content !== undefined) {
    let sawText = false
    for (const block of message.content) {
      if (block.type === 'text') {
        if (block.text !== '') sawText = true
        if (stripActionCardFences(block.text) !== '') return false
      } else if (!ignored.has(block.type)) {
        return false
      }
    }
    return sawText
  }
  if (message.displayBlocks !== undefined) {
    let sawText = false
    for (const display of message.displayBlocks) {
      if (display.kind === 'open-opaque') return false
      const block = display.block
      if (block.type === 'text') {
        if (block.text !== '') sawText = true
        if (stripActionCardFences(block.text) !== '') return false
      } else if (!ignored.has(block.type)) {
        return false
      }
    }
    return sawText
  }
  return message.text !== '' && stripActionCardFences(message.text) === ''
}

/** One Text for a contiguous displayed source run, so the existing wrapper
 * owns a trailing hard-LF carry across the next retained row. Rows whose
 * whole text is empty keep the old per-line Text omission; styled whitespace
 * remains visible content. */
export function addContiguousTextRows(card: Container, rows: readonly string[], prefixes?: readonly number[]): void {
  const keptRows: string[] = []
  const keptPrefixes: number[] = []
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    if (row.trim() === '') continue
    keptRows.push(row)
    keptPrefixes.push(prefixes?.[index] ?? 0)
  }
  if (keptRows.length === 0) return
  card.addChild(new Text('', 0, 0, undefined, prefixedSelectionRows(keptRows, keptPrefixes), keptRows))
}

/** Display form for one non-text result block when no rich renderer owns it. */
export function blockDisplayText(block: ContentBlock): string {
  if (block.type === 'image') return '[image]'
  if (block.type === 'file') return fileAttachmentSummary(block.attachment)
  if (block.type === 'reasoning' || block.type === 'tool-call') {
    return JSON.stringify(block, null, 2)
  }
  return finalizedBlockFallbackText(block)
}
