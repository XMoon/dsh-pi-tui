/**
 * Transcript tool-body renderer: the pure host-side rendering mechanics for
 * expanded tool cards, PTC sub-calls, Workflow cards, visual tool bodies and
 * diff bodies. Migrated out of the TuiApp facade (Phase 2A); the facade
 * composes it with a narrow host seam and keeps only thin delegates.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript/tool-body-renderer
 */

import {
  Container,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsiWithSelection,
  type Component,
  type RowSelectionMeta,
} from '@xmoon76/pi-tui'
import type { FileDiff } from '@deepseek-ai/dsh-tools'
import { chartDisplayTitle, chartTextRows } from '../../../domain/visual/chart.ts'
import { isVisualToolName, PRESENT_VISUAL_TOOL_NAME } from '../../../domain/visual/tools.ts'
import { humanFacingVisualResult } from '../../../domain/visual/publication.ts'
import { authorizeSvg, svgDetailRows } from '../../../domain/visual/svg.ts'
import { visualPartsForStatus } from '../../../domain/visual/visual-facts.ts'
import {
  PTC_MAX_DEPTH,
  subCallDisplayStatus,
  transcriptSearchSourceKey,
  workflowReadablePhase,
  type TranscriptMessage,
} from '../../../transcript.ts'
import type { ImageAttachmentRefLike } from '../../../domain/media/types.ts'
import { DIFF_PREVIEW_LINES, TERMINAL_RESULT_TOOLS, subCallResultLines, workflowMemberMark, workflowStatusPill } from '../../app/transcript-format.ts'
import { addContiguousTextRows, blockDisplayText } from '../../app/transcript-hit-geometry.ts'
import { shellPrompt, terminalCommand } from '../../app/overlay-input-helpers.ts'
import type { WorkflowHit } from '../../app/types.ts'
import { ChartBody } from '../../components/transcript/chart-body.ts'
import { CompactTextPreview } from '../../components/transcript/compact-text-preview.ts'
import { isDiffResult } from '../../transcript/diff-projection.ts'
import { renderDiffLines, renderDiffViewRows } from '../../components/transcript/diff.ts'
import { isLocalShellCard } from '../../components/transcript/local-shell-card.ts'
import type { SearchSourceRegion } from '../../components/transcript/search-presentation.ts'
import { layoutSelectionRowsForText, prefixedSelectionRows } from '../../components/transcript/selection-provenance.ts'
import { SvgThumbnail } from '../../components/media/svg-thumbnail.ts'
import { MAX_IMAGE_ROWS } from '../../components/media/image-thumbnail.ts'
import { iconPrefix } from '../../icons.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { sanitizeDisplayLog, sanitizeDisplayText } from '../../presentation/terminal-text.ts'
import { color } from '../../theme/runtime.ts'
import { parseTimelineReceipt, timelineReceiptBodyLines, timelineReceiptDelta } from '../../timeline/receipt-presentation.ts'
import {
  askAnswersLines,
  askAnswersSummary,
  compactToolExpandedLines,
  compactToolPresentation,
  genericRawInputLines,
  GOAL_TOOL_NAMES,
  goalResultLines,
  parseImageEnvelope,
  parseReadEnvelopes,
  parseSkillEnvelope,
  parseWriteEnvelope,
  relativizeToCwd,
  resultTextLines,
  subagentModelDisplay,
  toolCardHeader,
  toolIconSemantic,
  webCardLines,
  type ToolPresenter,
} from '../../transcript/tool-presentation.ts'
import {
  workflowCountsText,
  workflowPhasePresentations,
  workflowRunSummaryText,
  workflowRunViewAllVisible,
  workflowStatusCounts,
} from '../../transcript/workflow-presentation.ts'
import { toolRowProjectsImages } from '../../tsp/transcript-view.ts'
import type { TranscriptRendererHost } from './message-renderer.ts'

/** Message-renderer seams the tool-body renderer reuses. */
export interface ToolBodyMessageRenderer {
  addTerminalCommandRow(card: Container, command: string, prompt: string): void
  toolResultView(message: Extract<TranscriptMessage, { kind: 'tool' }>): ReturnType<ToolPresenter['result']>
}

/** Render expanded tool-card bodies, PTC sub-calls, workflow cards and diffs. */
export class TranscriptToolBodyRenderer {
  private readonly host: TranscriptRendererHost
  private readonly messageRenderer: ToolBodyMessageRenderer

  constructor(host: TranscriptRendererHost, messageRenderer: ToolBodyMessageRenderer) {
    this.host = host
    this.messageRenderer = messageRenderer
  }

  /** One PTC nested sub-call row group inside its parent tool card. The
   * child reuses the ordinary tool-card header semantics (toolCardHeader +
   * status pill + icon); its body (the raw result text) is hidden unless
   * the user expanded THIS child (per-subCallId disclosure, default
   * collapsed). Grandchildren stay visible regardless of the parent
   * child's body disclosure. Returns the number of rows rendered and
   * records the header hit row. */
  renderSubCall(
    card: Container,
    child: Extract<TranscriptMessage, { kind: 'tool' }>,
    width: number,
    indent: number,
    hits: Array<{ top: number; height: number; subCallId: string }>,
    regions: SearchSourceRegion[],
    row: number,
    path: readonly string[],
    rootExpanded: boolean,
    depth: number,
  ): number {
    if (depth >= PTC_MAX_DEPTH) return 0
    let rows = 1
    const header = toolCardHeader(child.name, child.args, this.host.workspaceRoot())
    let subTitle = sanitizedPhysicalLine(header.title)
    let subSummary = sanitizedPhysicalLine(header.summary)
    // The DISPLAY status: the durable lifecycle status plus the alpha.2
    // terminal contract (a trailing [exit code: N] / [killed by signal:
    // ...] marker renders a bash/pwsh child failed even when the tool call
    // settled normally; a preceding truncation notice does not affect the
    // official parseExitStatus).
    const displayStatus = subCallDisplayStatus(child)
    const pill = displayStatus === 'ok'
      ? color.success('[ok]')
      : displayStatus === 'error'
        ? color.error('[error]')
        : color.textDim('[running]')
    // Per-child disclosure: fullscreen is mouse-owned (click the header
    // row); regular mode follows the root disclosure (Ctrl+O) with a
    // bounded preview while the root stays collapsed.
    const bodyExpanded = !this.host.isFullscreen()
      ? rootExpanded
      : this.host.subCallExpanded(child.subCallId ?? '') || this.host.forcesSubCallExpandedTemporarily(child.subCallId ?? '')
    const disclosure = bodyExpanded ? '▼' : '▶'
    const icon = iconPrefix(toolIconSemantic(child.name), this.host.iconStyle())
    const pad = ' '.repeat(indent)
    const timelineReceipt = child.status === 'ok' ? parseTimelineReceipt(child.meta) : undefined
    const receiptDelta = timelineReceipt === undefined
      ? ''
      : ` · ${timelineReceiptDelta(timelineReceipt, this.host.timelineReceiptDecimals())}`
    if (timelineReceipt !== undefined) {
      // Long raw arguments must not hide the frozen receipt delta or the
      // status pill at the right edge; budget the title/summary around them.
      const fixed = visibleWidth(`${pad}${disclosure} ${icon}`) + visibleWidth(`${receiptDelta} ${pill}`)
      const budget = Math.max(0, width - fixed)
      if (visibleWidth(subTitle) + (subSummary === '' ? 0 : visibleWidth(subSummary) + 1) > budget) {
        if (visibleWidth(subTitle) >= budget) {
          subTitle = truncateToWidth(subTitle, Math.max(1, budget), '…')
          subSummary = ''
        } else {
          subSummary = truncateToWidth(subSummary, Math.max(0, budget - visibleWidth(subTitle) - 1), '…')
        }
      }
    }
    const head = color.textDim(`${disclosure} ${icon}${subTitle}${subSummary === '' ? '' : ` ${subSummary}`}${receiptDelta}`)
    const subHeadRow = truncateToWidth(`${pad}${head} ${pill}`, width, '…')
    card.addChild(new Text(subHeadRow, 0, 0, undefined, prefixedSelectionRows([subHeadRow], [visibleWidth(pad)])))
    hits.push({ top: row, height: 1, subCallId: child.subCallId ?? '' })
    // Proven regions for this child's fields. Header row: the title is the
    // tool NAME and the summary its ARGS; the executed `$ command` row below is
    // a SECOND projection of args and is deliberately NOT a region (the header
    // summary is the provable primary display). Result rows are one body
    // region with no column split.
    const headerRow = row
    const nameStart = indent + visibleWidth(`${disclosure} ${icon}`)
    const nameEnd = nameStart + visibleWidth(subTitle)
    if (nameEnd > nameStart) {
      // `header.title` is a design title, not the raw sub-call name: anchor only.
      regions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'subcall-field', subCallIds: path, field: 'name' }), anchorRow: headerRow, rowStart: headerRow, rowEnd: headerRow + 1, columns: { startCol: nameStart, endCol: nameEnd }, enumerable: false })
    }
    if (subSummary !== '') {
      const argsStart = nameEnd + 1
      const argsEnd = argsStart + visibleWidth(subSummary)
      // Presenter summary of the raw args: anchor only, never enumerate.
      regions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'subcall-field', subCallIds: path, field: 'args' }), anchorRow: headerRow, rowStart: headerRow, rowEnd: headerRow + 1, columns: { startCol: argsStart, endCol: argsEnd }, enumerable: false })
    }
    if (bodyExpanded) {
      // bash/pwsh: the executed command row — the header summary prefers
      // the description, so the real command must never be lost.
      const command = terminalCommand(child.name, child.args)
      if (command !== '') {
        const commandPrefix = `${pad}  ${shellPrompt(child.name)}`
        const commandRow = truncateToWidth(`${commandPrefix}${color.textDim(sanitizedPhysicalLine(command))}`, width, '…')
        card.addChild(new Text(commandRow, 0, 0, undefined, prefixedSelectionRows([commandRow], [visibleWidth(commandPrefix)])))
        rows += 1
      }
      // A sub-call with a PRESENTER generic body (the official plan-review
      // call among them) shows that content exactly like the top-level card
      // would: the presenter is the ONE card-presentation authority on both
      // levels, so a running exit_plan_mode child is readable before it
      // settles (the plan body lives in the call arguments, not the result).
      const callView = isVisualToolName(child.name) ? undefined : this.host.present()?.call(child.name, child.args)
      if (callView !== undefined && callView.card === 'generic' && (callView.content?.length ?? 0) > 0) {
        const contentStart = row + rows
        let contentRows = 0
        // The body WRAPS at the nested content width (the top-level generic
        // card's `Text` does the same): a long plan paragraph must never lose
        // its tail to a one-line truncation — the reading step has to reach the
        // complete plan, including its last words. One Text per block carries
        // a local prewrap group identity so a soft-wrapped fragment joins back
        // to its real source row instead of becoming a hard row. (X081.)
        const contentWidth = Math.max(1, width - visibleWidth(pad) - 2)
        const bodyPrefix = `${pad}  `
        for (const block of callView.content ?? []) {
          const body = block.type === 'text' ? block.text : blockDisplayText(block)
          const bodyLines: string[] = []
          const bodyMetadata: RowSelectionMeta[] = []
          let carryJoin = ''
          const logicalLines = sanitizeDisplayText(body).split('\n')
          for (let lineIndex = 0; lineIndex < logicalLines.length; lineIndex++) {
            const line = logicalLines[lineIndex]!
            // The base presentation created one Text per prewrapped fragment;
            // a pure empty fragment painted no row. Keep that omission at this
            // production seam while retaining the per-block Text and its carry.
            if (line === '') continue
            const initialJoin = lineIndex === 0 ? undefined : '\n'
            const wrapped = wrapTextWithAnsiWithSelection(line, contentWidth, undefined, initialJoin, carryJoin)
            carryJoin = wrapped.carryJoin
            for (let wrappedIndex = 0; wrappedIndex < wrapped.lines.length; wrappedIndex++) {
              const trace = wrapped.selection[wrappedIndex]!
              const styled = color.textDim(wrapped.lines[wrappedIndex]!)
              if (styled === '') continue
              const bodyRow = `${bodyPrefix}${styled}`
              bodyLines.push(bodyRow)
              const bodyWidth = visibleWidth(bodyRow)
              const prefixWidth = visibleWidth(bodyPrefix)
              const kind = trace.kind === 'layout'
                ? 'layout'
                : bodyWidth <= prefixWidth
                  ? 'blank'
                  : 'content'
              bodyMetadata.push({
                kind,
                spans: kind === 'content' ? [{ startCol: prefixWidth, endCol: bodyWidth }] : [],
                joinBefore: trace.joinBefore,
                owner: this.host.renderOwner(),
                row: bodyMetadata.length,
              })
              contentRows += 1
            }
          }
          if (bodyLines.length > 0) {
            card.addChild(new Text(bodyLines.join('\n'), 0, 0, undefined, bodyMetadata))
          }
        }
        if (contentRows > 0) {
          // The presenter body is a projection of the call arguments; anchor
          // it as the child's args region (never enumerated — the header
          // summary already owns the enumerable args cells).
          regions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'subcall-field', subCallIds: path, field: 'args' }), anchorRow: contentStart, rowStart: contentStart, rowEnd: contentStart + contentRows, enumerable: false })
          rows += contentRows
        }
      }
      if (timelineReceipt !== undefined) {
        const resultStart = row + rows
        const receiptLines = timelineReceiptBodyLines(timelineReceipt, this.host.timelineReceiptDecimals())
        regions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'subcall-field', subCallIds: path, field: 'result' }), anchorRow: resultStart, rowStart: resultStart, rowEnd: resultStart + receiptLines.length, enumerable: false })
        const resultPrefix = `${pad}  `
        for (const line of receiptLines) {
          const resultRow = truncateToWidth(`${resultPrefix}${color.textDim(sanitizeDisplayText(line))}`, width, '…')
          card.addChild(new Text(resultRow, 0, 0, undefined, prefixedSelectionRows([resultRow], [visibleWidth(resultPrefix)])))
          rows += 1
        }
      } else if (isVisualToolName(child.name)) {
        const resultStart = row + rows
        const rendered = this.renderVisualChildBody(card, child, width, indent, bodyExpanded)
        regions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'subcall-field', subCallIds: path, field: 'result' }), anchorRow: resultStart, rowStart: resultStart, rowEnd: resultStart + rendered, enumerable: false })
        rows += rendered
      } else if (toolRowProjectsImages(child) || child.result !== '') {
        const resultStart = row + rows
        const resultLines = subCallResultLines(child)
        // Result lines are truncated to the width: a dropped match would shift
        // every later raw ordinal. Anchor the body, never enumerate.
        regions.push({ sourceKey: transcriptSearchSourceKey({ kind: 'subcall-field', subCallIds: path, field: 'result' }), anchorRow: resultStart, rowStart: resultStart, rowEnd: resultStart + resultLines.length, enumerable: false })
        // The projection already sanitized every line: terminal stdout keeps the
        // whitelisted SGR (`sanitizeDisplayLog`), plain text and image identity
        // are escape-free. Re-projecting here with `sanitizedPhysicalLine` would
        // strip that SGR and change the established terminal-output contract.
        const resultPrefix = `${pad}  `
        for (const line of resultLines) {
          const resultRow = truncateToWidth(`${resultPrefix}${color.textDim(line)}`, width, '…')
          card.addChild(new Text(resultRow, 0, 0, undefined, prefixedSelectionRows([resultRow], [visibleWidth(resultPrefix)])))
          rows += 1
        }
      }
    }
    if (child.subCalls !== undefined) {
      for (const grand of child.subCalls) {
        rows += this.renderSubCall(card, grand, width, indent + 2, hits, regions, row + rows, [...path, grand.subCallId ?? ''], rootExpanded, depth + 1)
      }
    }
    return rows
  }

  /**
   * Render one Workflow run card (PR2 plan §5/§7): the run header IS the
   * Run disclosure owner (never a second generic fold — plan §7.1), with
   * the REAL status pill (running/completed/failed/cancelled/interrupted).
   * When open: the run summary line, then each phase's own disclosure —
   * a small phase (<= 5 members) renders every member inline, a large
   * phase renders aggregate counts + a capped abnormal preview + a
   * `View N agents` scoped Task Viewer entry. `null` (absent) and `''`
   * (explicit empty) phases stay distinct groups with distinct readable
   * labels (plan §6.2). Every row is width-baked and recorded as a hit
   * target for the fullscreen click map.
   */
  renderWorkflowCard(
    message: Extract<TranscriptMessage, { kind: 'workflow' }>,
    width: number,
  ): Component {
    const card = new Container()
    const runId = message.runId
    const contextMember = this.host.searchContextMember(message)
    const runOpen = this.host.workflowRunOpen(message)
    const icon = iconPrefix('workflow', this.host.iconStyle())
    const disclosure = runOpen ? '▼' : '▶'
    const runName = sanitizedPhysicalLine(message.name)
    const statusPill = workflowStatusPill(message.status)
    const head = `${color.textDim(`${disclosure} ${icon}Workflow ${runName}`)} ${statusPill}`
    const rows: string[] = []
    const hits: Array<{ top: number; height: number; hit: WorkflowHit }> = []
    const regions: SearchSourceRegion[] = []
    // The visible-column spans of one row's fields (each row bakes its own
    // prefix glyph, so the spans must be measured from the same prefix).
    const fieldSpans = (prefix: string, label: string, status: string | undefined): { labelStart: number; labelEnd: number; statusStart: number; statusEnd: number } => {
      const labelStart = visibleWidth(prefix)
      const labelEnd = labelStart + visibleWidth(label)
      if (status === undefined) return { labelStart, labelEnd, statusStart: labelEnd, statusEnd: labelEnd }
      const statusStart = labelEnd + visibleWidth(' — ')
      return { labelStart, labelEnd, statusStart, statusEnd: statusStart + visibleWidth(status) }
    }
    const pushFieldRegion = (sourceKey: string, row: number, startCol: number, endCol: number, sourceText: string): void => {
      if (endCol > startCol) regions.push({ sourceKey, anchorRow: row, rowStart: row, rowEnd: row + 1, columns: { startCol, endCol }, sourceText })
    }
    const rowPrefixes: number[] = []
    const rowKinds: Array<'content' | 'layout'> = []
    const pushWorkflowRow = (text: string, prefix: number, kind: 'content' | 'layout' = 'content'): void => {
      rows.push(text)
      rowPrefixes.push(prefix)
      rowKinds.push(kind)
    }
    pushWorkflowRow(truncateToWidth(head, width, '…'), 0, 'layout')
    hits.push({ top: 0, height: 1, hit: { kind: 'run', runId } })
    // The run header row carries the kind word, the run name and the status
    // pill: distinct visible-column spans so each semantic field maps to its
    // own occurrence.
    const runHeadPrefix = `${disclosure} ${icon}`
    const runKindStart = visibleWidth(runHeadPrefix)
    const runKindEnd = runKindStart + visibleWidth('Workflow')
    const runNameStart = runKindEnd + 1
    const runNameEnd = runNameStart + visibleWidth(runName)
    const runStatusStart = runNameEnd + 1
    const runStatusEnd = runStatusStart + visibleWidth(statusPill)
    pushFieldRegion('workflow-run.kind', 0, runKindStart, runKindEnd, 'workflow')
    pushFieldRegion('workflow-run.name', 0, runNameStart, runNameEnd, message.name)
    pushFieldRegion('workflow-run.status', 0, runStatusStart + 1, runStatusEnd - 1, message.status)
    // The aggregate summary renders in BOTH states (plan §5.6: a compact
    // completed run still shows `126 agents · completed` — the phases and
    // members stay hidden, the aggregate never does).
    const runSummary = workflowRunSummaryText(workflowStatusCounts(message.members))
    if (runSummary !== '') {
      pushWorkflowRow(truncateToWidth(color.textDim(`  ${runSummary}`), width, '…'), 2)
    }
    if (runOpen) {
      const phases = workflowPhasePresentations(message.members)
      for (const phase of phases) {
        const phaseOpen = this.host.workflowPhaseOpen(runId, phase.key, phase)
        const phaseDisclosure = phaseOpen ? '▼' : '▶'
        const phaseLabel = sanitizedPhysicalLine(phase.label)
        const countLabel = phase.members.length === 1 ? '1 agent' : `${phase.members.length} agents`
        pushWorkflowRow(truncateToWidth(
          `${color.textDim(`  ${phaseDisclosure} ${phaseLabel}`)} ${color.textMuted(countLabel)}`,
          width,
          '…',
        ), 4)
        hits.push({ top: rows.length - 1, height: 1, hit: { kind: 'phase', runId, phaseKey: phase.key } })
        const phasePrefix = `  ${phaseDisclosure} `
        const phaseSpan = fieldSpans(phasePrefix, phaseLabel, undefined)
        pushFieldRegion(`workflow-phase.${phase.key}`, rows.length - 1, phaseSpan.labelStart, phaseSpan.labelEnd, workflowReadablePhase(phase.members[0]!.phase))
        if (!phaseOpen) continue
        if (phase.mode === 'inline') {
          // Small phase: every member in durable seq order. Only a RUNNING
          // member is a direct navigation target (plan §9.1/§9.4 — terminal
          // members stay visible but never cold-open from the card).
          for (const member of phase.members) {
            const prefix = `    ${workflowMemberMark(member.status)} `
            const memberLabel = sanitizedPhysicalLine(member.label)
            const memberStatus = sanitizedPhysicalLine(member.status)
            pushWorkflowRow(truncateToWidth(
              `${prefix}${memberLabel} — ${color.textDim(memberStatus)}`,
              width,
              '…',
            ), visibleWidth(prefix))
            const spans = fieldSpans(prefix, memberLabel, memberStatus)
            const memberBase = `workflow-member.${phase.key}.${member.seq}`
            pushFieldRegion(`${memberBase}.label`, rows.length - 1, spans.labelStart, spans.labelEnd, member.label)
            pushFieldRegion(`${memberBase}.status`, rows.length - 1, spans.statusStart, spans.statusEnd, member.status)
            if (member.status === 'running') {
              hits.push({ top: rows.length - 1, height: 1, hit: { kind: 'member', runId, seq: member.seq, childId: String(member.childId) } })
            }
          }
        } else {
          // Large phase: aggregate + capped abnormal preview + scoped
          // viewer entry — never a dynamic running top-N (plan §5.3).
          const counts = workflowCountsText(phase.counts)
          if (counts !== '') {
            pushWorkflowRow(truncateToWidth(color.textDim(`    ${counts}`), width, '…'), 4)
          }
          for (const member of phase.anomalyPreview) {
            const prefix = `    ${workflowMemberMark(member.status)} `
            const memberLabel = sanitizedPhysicalLine(member.label)
            pushWorkflowRow(truncateToWidth(`${prefix}${memberLabel}`, width, '…'), visibleWidth(prefix))
            // The anomaly-preview row IS the visible row for that member (the
            // context row is deliberately suppressed for previewed members).
            // Its status text is not rendered, so only the label region exists.
            const spans = fieldSpans(prefix, memberLabel, undefined)
            pushFieldRegion(`workflow-member.${phase.key}.${member.seq}.label`, rows.length - 1, spans.labelStart, spans.labelEnd, member.label)
          }
          if (phase.hiddenAnomalyCount > 0) {
            pushWorkflowRow(truncateToWidth(color.textDim(`    … ${phase.hiddenAnomalyCount} more abnormal`), width, '…'), 4)
          }
          pushWorkflowRow(truncateToWidth(`    ${color.textDim('›')} View ${phase.members.length} agents`, width, '…'), 0, 'layout')
          hits.push({ top: rows.length - 1, height: 1, hit: { kind: 'phase-agents', runId, phaseKey: phase.key } })
          // Search-only context row (plan §6.6): a member hidden by the large
          // phase's aggregate still gets ONE visible, highlightable row while
          // its search target is current. Normal thresholds, `View N agents`
          // and the Task Browser are untouched; the row disappears when the
          // target clears.
          const context = contextMember !== undefined && contextMember.phaseKey === phase.key
            ? message.members.find(member => member.seq === contextMember.seq)
            : undefined
          if (context !== undefined && !phase.anomalyPreview.some(member => member.seq === context.seq)) {
            const prefix = `    ${color.textDim('↳')} `
            const contextLabel = sanitizedPhysicalLine(context.label)
            const contextStatus = sanitizedPhysicalLine(context.status)
            pushWorkflowRow(truncateToWidth(
              `${prefix}${contextLabel} — ${color.textDim(contextStatus)}`,
              width,
              '…',
            ), visibleWidth(prefix))
            const spans = fieldSpans(prefix, contextLabel, contextStatus)
            const memberBase = `workflow-member.${phase.key}.${context.seq}`
            pushFieldRegion(`${memberBase}.label`, rows.length - 1, spans.labelStart, spans.labelEnd, context.label)
            pushFieldRegion(`${memberBase}.status`, rows.length - 1, spans.statusStart, spans.statusEnd, context.status)
          }
        }
      }
      if (workflowRunViewAllVisible(message.members.length, phases.length)) {
        pushWorkflowRow(truncateToWidth(`  ${color.textDim('›')} View all ${message.members.length} agents`, width, '…'), 0, 'layout')
        hits.push({ top: rows.length - 1, height: 1, hit: { kind: 'run-agents', runId } })
      }
    }
    const workflowSelectionRows: RowSelectionMeta[] = rows.map((row, index) => {
      if (rowKinds[index] === 'layout') {
        return { kind: 'layout', spans: [], joinBefore: undefined, owner: this.host.renderOwner(), row: index }
      }
      const width = visibleWidth(row)
      return width <= rowPrefixes[index]!
        ? { kind: 'blank', spans: [], joinBefore: undefined, owner: this.host.renderOwner(), row: index }
        : { kind: 'content', spans: [{ startCol: rowPrefixes[index]!, endCol: width }], joinBefore: undefined, owner: this.host.renderOwner(), row: index }
    })
    card.addChild(new Text(rows.join('\n'), 0, 0, undefined, workflowSelectionRows))
    this.host.workflowHitsByMessage.set(message, { hits, total: rows.length })
    this.host.searchSourceRegionsByMessage.set(message, regions)
    return card
  }

  /**
   * Render one PR-D visual tool's expanded body from the FINAL durable
   * content. The machine line is never shown: the chart body is the numeric
   * projection, while the SVG body always keeps the readable description and —
   * only when the credential matches the call source and the admission gate
   * accepts it — adds the inline raster. An explicit expansion also shows the
   * admitted source (the ordinary long-source reading path; no new modal).
   * @param card - the card container to fill.
   * @param message - the visual tool row.
   * @param explicitlyExpanded - whether the user expanded this card by hand.
   */
  renderVisualToolBody(
    card: Container,
    message: Extract<TranscriptMessage, { kind: 'tool' }>,
    explicitlyExpanded: boolean,
  ): void {
    const blocks = message.resultBlocks ?? [{ type: 'text' as const, text: message.result }]
    const parts = visualPartsForStatus(message.status, blocks)
    const paint = message.status === 'error' ? color.error : color.textDim
    if (message.name === 'dsh_pi_tui_chart') {
      if (parts.fact?.type === 'chart') {
        card.addChild(new ChartBody(parts.fact, paint))
        return
      }
      const text = parts.humanText === '' ? message.result : parts.humanText
      if (text !== '') {
        for (const line of text.split('\n')) card.addChild(new Text(paint(sanitizeDisplayText(line)), 0, 0))
      }
      return
    }
    if (message.name === PRESENT_VISUAL_TOOL_NAME) {
      // The publication tool's body is its human summary line; the receipt
      // machine block never reaches the card (C1's source-aware filter).
      const human = humanFacingVisualResult({
        toolName: message.name,
        blocks: message.resultBlocks,
        text: message.result,
      })
      for (const line of human.text.split('\n')) {
        if (line !== '') card.addChild(new Text(paint(sanitizeDisplayText(line)), 0, 0))
      }
      return
    }
    // SVG: the readable description is ALWAYS visible; the drawing is an
    // enhancement authorized by the final content, the durable call source AND
    // a successful result. A block/error result keeps its feedback text only.
    const authorization = authorizeSvg(message.args, blocks, message.status)
    const detailRows = authorization.state === 'ready'
      ? svgDetailRows(authorization.fact)
      : parts.humanText === '' ? message.result.split('\n') : parts.humanText.split('\n')
    for (const line of detailRows) {
      if (line !== '') card.addChild(new Text(paint(sanitizeDisplayText(line)), 0, 0))
    }
    if (authorization.state === 'text') {
      // A successful result whose credential/admission failed gets an explicit
      // reason; an error/block already carries the policy/tool reason and must
      // not be relabelled as a drawing failure.
      if (message.status === 'ok') {
        const unavailable = color.textMuted(sanitizeDisplayText(`  Drawing unavailable — ${authorization.reason}`))
        card.addChild(new Text(unavailable, 0, 0, undefined, prefixedSelectionRows([unavailable], [2])))
      }
      return
    }
    const svgRasterLoader = this.host.svgRasterLoader()
    const imageTheme = this.host.imageTheme()
    if (svgRasterLoader !== undefined && imageTheme !== undefined) {
      card.addChild(new SvgThumbnail(
        authorization.fact.digest,
        authorization.source,
        authorization.admission.width,
        svgRasterLoader,
        imageTheme,
        () => this.host.settleThumbnailRender(),
        undefined,
        this.host.graphics(),
        this.host.imageProtocolPreference(),
        authorization.admission,
      ))
    }
    if (explicitlyExpanded) {
      const sourceHead = color.textMuted('  SVG source')
      card.addChild(new Text(sourceHead, 0, 0, undefined, layoutSelectionRowsForText(sourceHead)))
      card.addChild(new CompactTextPreview(sanitizeDisplayText(authorization.source), 4000, '  ', true))
    }
  }

  /**
   * Render one PTC child's visual body as width-aware text rows. The child
   * card keeps its own nested identity; it never borrows the parent's result.
   * A chart child shows the same exact values/bars; an SVG child shows the
   * description and, when expanded, the admitted source. The rows returned
   * are the component's own wrapped row count, so the search geometry stays
   * aligned with the painted card.
   */
  renderVisualChildBody(
    card: Container,
    child: Extract<TranscriptMessage, { kind: 'tool' }>,
    width: number,
    indent: number,
    expanded: boolean,
  ): number {
    const blocks = child.resultBlocks ?? [{ type: 'text' as const, text: child.result }]
    const parts = visualPartsForStatus(child.status, blocks)
    const lines: string[] = []
    let thumbnail: SvgThumbnail | undefined
    let thumbnailRows = 0
    if (child.name === 'dsh_pi_tui_chart') {
      if (parts.fact?.type === 'chart') {
        lines.push(chartDisplayTitle(parts.fact), ...chartTextRows(parts.fact, Math.max(1, width - indent - 2)))
      } else {
        lines.push(...(parts.humanText === '' ? child.result : parts.humanText).split('\n'))
      }
    } else if (child.name === PRESENT_VISUAL_TOOL_NAME) {
      // The publication tool has no drawing: its child body is the human
      // summary, with the receipt machine block filtered by the same
      // source-aware projection the top-level card uses.
      const human = humanFacingVisualResult({
        toolName: child.name,
        blocks: child.resultBlocks,
        text: child.result,
      })
      lines.push(...human.text.split('\n'))
    } else {
      const authorization = authorizeSvg(child.args, blocks, child.status)
      if (authorization.state === 'ready') {
        lines.push(...svgDetailRows(authorization.fact))
        if (expanded) lines.push('SVG source', ...authorization.source.split('\n'))
        // The nested card gets the SAME image enhancement as the top-level
        // card, with a FIXED row budget: the async settle must not move the
        // following child headers or the search geometry.
        const svgRasterLoader = this.host.svgRasterLoader()
        const imageTheme = this.host.imageTheme()
        if (svgRasterLoader !== undefined && imageTheme !== undefined) {
          thumbnail = new SvgThumbnail(
            authorization.fact.digest,
            authorization.source,
            authorization.admission.width,
            svgRasterLoader,
            imageTheme,
            () => this.host.settleThumbnailRender(),
            MAX_IMAGE_ROWS + 1,
            this.host.graphics(),
            this.host.imageProtocolPreference(),
            authorization.admission,
          )
          thumbnailRows = thumbnail.render(width).length
        }
      } else {
        lines.push(...(parts.humanText === '' ? child.result : parts.humanText).split('\n'))
        if (child.status === 'ok') lines.push(`Drawing unavailable — ${authorization.reason}`)
      }
    }
    const text = lines.filter(line => line !== '').join('\n')
    let rendered = thumbnailRows
    if (text !== '') {
      const preview = new CompactTextPreview({
        text: sanitizeDisplayText(text),
        maxVisualRows: Number.MAX_SAFE_INTEGER,
        indent: ' '.repeat(indent + 2),
        preserveBlankLines: true,
      })
      rendered += preview.render(width).length
      card.addChild(preview)
    }
    if (thumbnail !== undefined) card.addChild(thumbnail)
    return rendered
  }

  /**
   * Render one expanded tool card's body. When the runner wired a presenter,
   * the body follows the tool's own render intent (presentResult): a read
   * card shows numbered lines plus the relativized path and total line
   * count, a search card groups matches by file and marks truncation, a
   * terminal card shows the output and exit status, and a diff card shows
   * the LCS-aligned, clustered diff (capped in the default view, full when
   * the card was explicitly expanded). Without a view the raw result text
   * renders, diff-colored when it looks like one; a parsed Edit call whose
   * result carried no view reuses its call-time diff so the block never
   * collapses (kimi parity).
   * @param card - the card container to fill.
   * @param message - the tool message.
   * @param explicitlyExpanded - whether the user expanded this card by hand.
   * @param editResultView - the already-resolved Edit/Apply patch result view, if any.
   * @param editDiffs - the effective Edit/Apply patch diff selected by the outer card.
   * @param patchLocationsCount - distinct touched paths of an apply_patch call.
   * @param patchStopped - whether an apply_patch result is partially applied.
   */
  renderToolBody(
    card: Container,
    message: Extract<TranscriptMessage, { kind: 'tool' }>,
    explicitlyExpanded: boolean,
    editResultView: ReturnType<ToolPresenter['result']>,
    editDiffs: readonly FileDiff[] | undefined,
    patchLocationsCount: number,
    patchStopped: boolean,
  ): void {
    // LOCAL `!`/`!!` shell cards render their own expanded body (plan
    // §5.1): the `$ command` row (the card's `args` IS the raw command
    // string, never JSON) plus the retained buffer — while running that is
    // the live bounded tail, once settled the final output. No presenter,
    // no diff, no image pipeline applies to a local run.
    if (isLocalShellCard(message)) {
      this.messageRenderer.addTerminalCommandRow(card, sanitizeDisplayText(message.args), '$ ')
      if (message.result !== '') {
        addContiguousTextRows(card, sanitizeDisplayLog(message.result).split('\n').map(line => color.textDim(line)))
      }
      return
    }
    const timelineReceipt = message.status === 'ok' ? parseTimelineReceipt(message.meta) : undefined
    if (timelineReceipt !== undefined) {
      addContiguousTextRows(
        card,
        timelineReceiptBodyLines(timelineReceipt, this.host.timelineReceiptDecimals())
          .map(line => color.textDim(sanitizeDisplayText(line))),
      )
      return
    }

    const action = compactToolPresentation(message.name, message.args, message.result, {
      isError: message.status === 'error',
      ...(message.error === undefined ? {} : { error: message.error }),
    })
    if (action !== undefined && message.name !== 'terminal_send') {
      // Action bodies are semantic too: send/interrupt cards never expose a
      // delivery receipt, while list_agents keeps the historical snapshot.
      const lines = compactToolExpandedLines(message.name, message.args, message.result, {
        isError: message.status === 'error',
        ...(message.error === undefined ? {} : { error: message.error }),
      }) ?? []
      for (const [index, line] of lines.entries()) {
        const displayLine = sanitizeDisplayText(line)
        const styled = message.status === 'error' && action.result !== undefined && index === lines.length - 1
          ? color.error(displayLine)
          : color.textDim(displayLine)
        // Reuse the live width-aware wrapper for expanded payload lines too:
        // long coordination text keeps its two-cell continuation indent, and
        // original blank lines (paragraph breaks) stay visible.
        card.addChild(new CompactTextPreview(styled, Number.MAX_SAFE_INTEGER, '  ', true))
      }
      return
    }
    if (action !== undefined && message.name === 'terminal_send') {
      // terminal_send may also have a dedicated result presenter. Its sent
      // text belongs above that existing terminal output; do not replace the
      // output/exit-code path merely to make the payload visible.
      if (action.payload !== undefined && action.payload !== '') {
        for (const line of sanitizeDisplayText(action.payload).split('\n')) {
          card.addChild(new CompactTextPreview(color.textDim(line), Number.MAX_SAFE_INTEGER, '  ', true))
        }
      }
      if (message.status === 'running') return
      if (message.status === 'error') {
        if (action.result !== undefined) card.addChild(new CompactTextPreview(color.error(sanitizeDisplayText(action.result)), Number.MAX_SAFE_INTEGER, '  ', true))
        return
      }
    }
    // Workflow run cards are their own semantic kind and render through
    // renderWorkflowCard — they never reach the generic tool body.
    // Running: surface the pending call's salient raw input when the tool
    // offered one (e.g. a background job id); edit/write calls render their
    // call-time diff (old_string → new_string / the written content) right
    // away instead of an empty body.
    const isPatchEdit = message.name === 'edit' || message.name === 'apply_patch'
    if (patchStopped) {
      card.addChild(new Text(color.warning('  Stopped — patch partially applied'), 0, 0))
    }
    if (message.status === 'running') {
      // A subagent-family call with an explicit model/provider override
      // shows it immediately (subagentModelDisplay renders nothing when the
      // call carries no override — official subagent calls stay unchanged).
      const modelLine = subagentModelDisplay(message.name, message.args)
      if (modelLine !== undefined) card.addChild(new Text(color.textDim(sanitizeDisplayText(modelLine)), 0, 0))
      if (isPatchEdit && editDiffs !== undefined && editDiffs.length > 0) {
        this.renderDiffBody(card, editDiffs, explicitlyExpanded, message.name, patchLocationsCount)
        return
      }
      const callView = isPatchEdit ? undefined : this.host.present()?.call(message.name, message.args)
      if (callView !== undefined) {
        if (!isPatchEdit && callView.card === 'diff' && callView.diffs.length > 0) {
          this.renderDiffBody(card, callView.diffs, explicitlyExpanded, message.name, patchLocationsCount)
          return
        }
        // A terminal call (bash/pwsh) shows its command row right away (the
        // tool's own presentCall carries it as the card title), so an
        // expanding card never loses the command while it runs.
        if (callView.card === 'terminal') {
          this.messageRenderer.addTerminalCommandRow(card, callView.title, shellPrompt(message.name))
          return
        }
        if (callView.card === 'generic' && (callView.rawInput !== undefined || (callView.content?.length ?? 0) > 0)) {
          // Keep the command row above the presenter's raw input (a no-op
          // for non-terminal tools, so generic cards are unchanged).
          this.messageRenderer.addTerminalCommandRow(card, terminalCommand(message.name, message.args), shellPrompt(message.name))
          if (callView.rawInput !== undefined) {
            for (const line of genericRawInputLines(message.name, callView.rawInput)) {
              card.addChild(new Text(color.textDim(sanitizeDisplayText(line)), 0, 0))
            }
          }
          // UI-facing content blocks (plan/exit_plan_mode carry the plan
          // body here): text blocks render verbatim, others as pretty JSON.
          for (const block of callView.content ?? []) {
            if (block.type === 'text') card.addChild(new Text(color.textDim(sanitizeDisplayText(block.text)), 0, 0))
            else card.addChild(new Text(color.textDim(sanitizeDisplayText(blockDisplayText(block))), 0, 0))
          }
          return
        }
      }
      // No presenter view (or no presenter-specific case): bash/pwsh still
      // surface the command from the raw args (the folded card's preview
      // source), so the expanded card keeps the command row in every wiring.
      this.messageRenderer.addTerminalCommandRow(card, terminalCommand(message.name, message.args), shellPrompt(message.name))
      return
    }
    // The reviewed PLAN BODY lives in the CALL arguments for the WHOLE life of
    // an official exit_plan_mode card: the settled result is the review
    // OUTCOME, never a replacement for the plan. Render the call view body
    // here as well (then continue to the ordinary settled result), so the
    // Transcript stays the ONE long-term reading entry after approval,
    // dismissal, a failed delivery and a replayed Session — Direct
    // presentCall and the Remote Client presenter alike.
    if (message.name === 'exit_plan_mode') {
      const callView = this.host.present()?.call(message.name, message.args)
      if (callView !== undefined && callView.card === 'generic' && (callView.content?.length ?? 0) > 0) {
        for (const block of callView.content ?? []) {
          if (block.type === 'text') card.addChild(new Text(color.textDim(sanitizeDisplayText(block.text)), 0, 0))
          else card.addChild(new Text(color.textDim(sanitizeDisplayText(blockDisplayText(block))), 0, 0))
        }
      }
    }
    // A settled ask_user_question renders its answered-count summary, never
    // the raw `{"answers":[…]}` JSON the tool's render text carries (Web
    // AskQuestionRow parity — the questions themselves were already shown in
    // the question flow, so the card only summarizes the outcome). A
    // cancelled/aborted flow shows the structured error identity instead.
    // This branch precedes the empty-result early return so a cancelled flow
    // (which carries an error and an empty result) still renders its verdict.
    if (message.name === 'ask_user_question') {
      // M3-3B: the authoritative settled batch (a late answer) outranks the
      // call's own recorded result, which for a timed-out call is the
      // timeout payload rather than the answer.
      const answerText = this.host.questionAnswerText(message)
      const authoritative = answerText !== message.result
      if (message.error !== undefined && !authoritative) {
        card.addChild(new Text(color.textDim(sanitizeDisplayText(`${message.error.name}: ${message.error.code}`)), 0, 0))
        return
      }
      const summary = message.status === 'ok' || authoritative ? askAnswersSummary(answerText) : undefined
      if (summary !== undefined) {
        card.addChild(new Text(color.textDim(sanitizeDisplayText(summary)), 0, 0))
        // The expanded card carries the actual answers, one line per
        // question (`● id → answer`; skipped questions dimmed) — the
        // count alone would leave the user unable to recall their choices
        // once the question flow closed.
        const answerLines = askAnswersLines(answerText)
        if (answerLines !== undefined) {
          for (const line of answerLines) {
            const answerLine = sanitizeDisplayText(line.text)
            const row = `  ${line.skipped ? color.textMuted(answerLine) : color.textDim(answerLine)}`
            card.addChild(new Text(row, 0, 0, undefined, prefixedSelectionRows([row], [2])))
          }
        }
        return
      }
      // Unparseable or failed: fall through to the generic presentation.
    }
    // A settled goal tool (get_goal/create_goal/update_goal) renders its
    // `{"goal":…}` result as field lines (`● objective: …`, `● phase: … ·
    // revision N`, …), never the raw JSON the tool's render text carries.
    // A cancelled/aborted call shows the structured error identity instead.
    if (GOAL_TOOL_NAMES.has(message.name)) {
      if (message.error !== undefined) {
        card.addChild(new Text(color.textDim(sanitizeDisplayText(`${message.error.name}: ${message.error.code}`)), 0, 0))
        return
      }
      const goalLines = message.status === 'ok' ? goalResultLines(message.result) : undefined
      if (goalLines !== undefined) {
        for (const line of goalLines) {
          card.addChild(new Text(color.textDim(sanitizeDisplayText(line)), 0, 0))
        }
        return
      }
      // Unparseable or failed: fall through to the generic presentation.
    }
    const emptyResult = message.result === '' && (message.resultBlocks?.length ?? 0) === 0
    // Edit presentation metadata can carry the entire structured diff even
    // when the model-facing result text is empty; resolve that view before
    // falling through to the generic empty-result behavior.
    if (emptyResult && !isPatchEdit) return
    // A settled subagent-family call keeps its model/provider line above the
    // result (only when the call args carried an explicit override).
    const settledModelLine = subagentModelDisplay(message.name, message.args)
    if (settledModelLine !== undefined) card.addChild(new Text(color.textDim(sanitizeDisplayText(settledModelLine)), 0, 0))
    const resultView = isPatchEdit && message.status === 'ok'
      ? editResultView?.card === 'diff' ? editResultView : undefined
      : this.messageRenderer.toolResultView(message)
    // A dedicated terminal presenter, when available, remains authoritative
    // for output and exit status. An error Edit's result is an attempted
    // change, not an applied result, so every result view follows the
    // call-time fallback below.
    const ignoreEditErrorResult = isPatchEdit
      && message.status === 'error'
      && resultView !== undefined
    if (resultView !== undefined && !ignoreEditErrorResult) {
      switch (resultView.card) {
        case 'read': {
          const readRows: string[] = []
          const readPrefixes: number[] = []
          for (const line of resultView.lines) {
            const prefix = `  ${line.number} │ `
            readRows.push(color.textDim(`${prefix}${sanitizeDisplayText(line.text)}`))
            readPrefixes.push(visibleWidth(prefix))
          }
          addContiguousTextRows(card, readRows, readPrefixes)
          const pathRow = color.textMuted(`  path: ${sanitizeDisplayText(relativizeToCwd(resultView.path, this.host.workspaceRoot()))}`)
          const totalRow = color.textMuted(`  total lines: ${resultView.totalLines}`)
          card.addChild(new Text(pathRow, 0, 0, undefined, layoutSelectionRowsForText(pathRow)))
          card.addChild(new Text(totalRow, 0, 0, undefined, layoutSelectionRowsForText(totalRow)))
          return
        }
        case 'search': {
          if (resultView.shape === 'matches') {
            for (const file of resultView.files) {
              const fileRow = color.textMuted(`  ${sanitizeDisplayText(relativizeToCwd(file.path, this.host.workspaceRoot()))}`)
              card.addChild(new Text(fileRow, 0, 0, undefined, layoutSelectionRowsForText(fileRow)))
              for (const match of file.matches) {
                const prefix = `    ${match.lineNumber} │ `
                const row = color.textDim(`${prefix}${sanitizeDisplayText(match.line)}`)
                card.addChild(new Text(row, 0, 0, undefined, prefixedSelectionRows([row], [visibleWidth(prefix)])))
              }
            }
            if (resultView.truncated) {
              const row = color.textMuted(`  … truncated — ${resultView.total} total matches`)
              card.addChild(new Text(row, 0, 0, undefined, prefixedSelectionRows([row], [2])))
            }
          } else {
            for (const path of resultView.paths) {
              const row = color.textDim(`  ${sanitizeDisplayText(relativizeToCwd(path, this.host.workspaceRoot()))}`)
              card.addChild(new Text(row, 0, 0, undefined, prefixedSelectionRows([row], [2])))
            }
            if (resultView.truncated) {
              const row = color.textMuted(`  … truncated — ${resultView.total} total paths`)
              card.addChild(new Text(row, 0, 0, undefined, prefixedSelectionRows([row], [2])))
            }
          }
          return
        }
        case 'terminal': {
          // The result view carries output + exit only; the command comes
          // from the raw args (kimi ShellExecution parity: the command row
          // stays visible when the card expands).
          this.messageRenderer.addTerminalCommandRow(card, terminalCommand(message.name, message.args), shellPrompt(message.name))
          if (resultView.output !== undefined && resultView.output !== '') {
            addContiguousTextRows(card, sanitizeDisplayLog(resultView.output).split('\n').map(line => color.textDim(line)))
          }
          const exit = resultView.exitCode !== undefined
            ? `[exit ${resultView.exitCode}]`
            : resultView.signal !== undefined
              ? `[signal ${resultView.signal}]`
              : ''
          const exitText = color.textDim(exit)
          if (exit !== '') card.addChild(new Text(exitText, 0, 0, undefined, layoutSelectionRowsForText(exitText)))
          return
        }
        case 'diff': {
          this.renderDiffBody(card, resultView.diffs, explicitlyExpanded, message.name, patchLocationsCount)
          return
        }
        case 'web': {
          // Web WebBlock parity: the structured retrieval (search sources /
          // fetch URL + status) replaces the raw result text.
          for (const line of webCardLines(resultView)) {
            card.addChild(new Text(color.textDim(sanitizeDisplayText(line)), 0, 0))
          }
          return
        }
        case 'generic': {
          // A generic result view with UI-facing content (plan review) shows
          // that content instead of the raw model-facing result text. Image
          // blocks render as thumbnails in order (round-4 finding 1) — the
          // same ordered renderer the no-presenter fallback uses; a
          // text-only generic view keeps the EXACT legacy per-block loop
          // (round-5 finding 3).
          //
          // Call presentation stays: a BACKGROUND bash/pwsh settles into a
          // generic "started background job …" result, so the expanded card
          // must keep the `$ command` row above it (call and result are two
          // stages, never substitutes — the 2026-08-22 plan). No-op for
          // every non-terminal tool (terminalCommand returns '').
          this.messageRenderer.addTerminalCommandRow(card, terminalCommand(message.name, message.args), shellPrompt(message.name))
          const content = resultView.content ?? []
          if (content.length > 0) {
            const hasImages = content.some(block => block.type === 'image')
            let imageIndex = 0
            if (hasImages && this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined) {
              let buffer = ''
              const flush = (): void => {
                if (buffer !== '') {
                  card.addChild(new Text(color.textDim(sanitizeDisplayText(buffer)), 0, 0))
                  buffer = ''
                }
              }
              for (const block of content) {
                if (block.type === 'text') {
                  buffer += block.text
                } else if (block.type === 'image') {
                  flush()
                  // The ordinal is the image block's SOURCE rank (all image
                  // blocks reserve a rank), never "the Nth thumbnail".
                  card.addChild(this.host.imageThumbnail(
                    block.attachment as ImageAttachmentRefLike,
                    message,
                    imageIndex,
                    this.host.occurrenceCollapsedRef(message, imageIndex),
                  ))
                  imageIndex += 1
                } else {
                  // Known process blocks keep their legacy JSON form;
                  // file and unknown blocks use their bounded presentation,
                  // interleaved in order.
                  flush()
                  card.addChild(new Text(color.textDim(sanitizeDisplayText(blockDisplayText(block))), 0, 0))
                }
              }
              flush()
            } else {
              for (const block of content) {
                if (block.type === 'text') card.addChild(new Text(color.textDim(sanitizeDisplayText(block.text)), 0, 0))
                else {
                  if (block.type === 'image') {
                    this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
                    imageIndex += 1
                  }
                  card.addChild(new Text(color.textDim(sanitizeDisplayText(blockDisplayText(block))), 0, 0))
                }
              }
            }
            return
          }
          break
        }
        default:
          break
      }
    }
    // No completed view (e.g. replay metadata absent): an Edit reuses its
    // parsed call-time diff, so the block shown while running stays put
    // instead of accepting a second presenter source or collapsing to raw
    // text (kimi parity).
    if (resultView === undefined || ignoreEditErrorResult) {
      if (isPatchEdit && editDiffs !== undefined && editDiffs.length > 0) {
        this.renderDiffBody(card, editDiffs, explicitlyExpanded, message.name, patchLocationsCount)
        return
      }
      if (!isPatchEdit) {
        const callView = this.host.present()?.call(message.name, message.args)
        if (callView !== undefined && callView.card === 'diff' && callView.diffs.length > 0) {
          this.renderDiffBody(card, callView.diffs, explicitlyExpanded, message.name, patchLocationsCount)
          return
        }
      }
    }
    if (emptyResult) return
    // The visual tools: the FINAL durable content is the admission source. The
    // chart draws from its machine line; the SVG draws only when the credential
    // matches the call source and the source passes admission; the publication
    // tool paints only its human summary.
    if (isVisualToolName(message.name)) {
      this.renderVisualToolBody(card, message, explicitlyExpanded)
      return
    }
    // Generic fallback: the raw result text dimmed (diffs keep their own
    // + / − colors, which already distinguish them from assistant output).
    // A read card without a presenter still renders its envelope as numbered
    // lines (never the raw XML); a merged group card renders one tree row per
    // file (kimi ReadGroup parity).
    if (message.name === 'read') {
      const envelopes = parseReadEnvelopes(message.result)
      if (envelopes.length > 0) {
        if (envelopes.length === 1) {
          const envelope = envelopes[0] as (typeof envelopes)[number]
          const envelopeRows: string[] = []
          const envelopePrefixes: number[] = []
          for (const line of envelope.lines) {
            const prefix = `  ${line.number} │ `
            envelopeRows.push(color.textDim(`${prefix}${sanitizeDisplayText(line.text)}`))
            envelopePrefixes.push(visibleWidth(prefix))
          }
          addContiguousTextRows(card, envelopeRows, envelopePrefixes)
          if (envelope.path !== '') {
            const pathRow = color.textMuted(`  path: ${sanitizeDisplayText(relativizeToCwd(envelope.path, this.host.workspaceRoot()))}`)
            card.addChild(new Text(pathRow, 0, 0, undefined, layoutSelectionRowsForText(pathRow)))
          }
          if (envelope.totalLines !== undefined) {
            const totalRow = color.textMuted(`  total lines: ${envelope.totalLines}`)
            card.addChild(new Text(totalRow, 0, 0, undefined, layoutSelectionRowsForText(totalRow)))
          }
        } else {
          envelopes.forEach((envelope, index) => {
            const branch = index === envelopes.length - 1 ? '└─' : '├─'
            const count = envelope.totalLines ?? (envelope.lines.length > 0 ? envelope.lines.length : undefined)
            const treeRow = color.textDim(
              `  ${branch} ${sanitizeDisplayText(relativizeToCwd(envelope.path, this.host.workspaceRoot()))}${count === undefined ? '' : ` · ${count} lines`}`,
            )
            card.addChild(new Text(treeRow, 0, 0, undefined, layoutSelectionRowsForText(treeRow)))
          })
        }
        return
      }
      // Malformed read result on a SUCCESSFUL call: render nothing rather
      // than the raw envelope (an error call falls through to the error
      // text below, which is not an envelope).
      if (message.status === 'ok') return
    }
    if (message.name === 'skill') {
      // Without a presenter (replay edge), the skill instruction envelope
      // renders its instructions body + name, never the raw XML.
      const envelope = parseSkillEnvelope(message.result)
      if (envelope !== undefined) {
        const skillHead = color.textMuted(`  skill: ${sanitizeDisplayText(envelope.name)}`)
        card.addChild(new Text(skillHead, 0, 0, undefined, layoutSelectionRowsForText(skillHead)))
        addContiguousTextRows(card, sanitizeDisplayText(envelope.instructions).split('\n').map(line => color.textDim(line)))
        return
      }
      if (message.status === 'ok') return
    }
    if (message.name === 'read_image') {
      // Without a presenter, the image envelope renders its summary + path,
      // never the raw XML; the image payload block is never dumped as JSON
      // (resultTextLines projects image blocks to a placeholder). With the
      // image pipeline wired, the RESULT image blocks render as thumbnails
      // below the summary (the envelope summary + the actual pixels).
      const envelope = parseImageEnvelope(message.result)
      if (envelope !== undefined) {
        const summaryRow = color.textDim(`  ${sanitizeDisplayText(envelope.summary)}`)
        const pathRow = color.textMuted(`  path: ${sanitizeDisplayText(relativizeToCwd(envelope.path, this.host.workspaceRoot()))}`)
        card.addChild(new Text(summaryRow, 0, 0, undefined, prefixedSelectionRows([summaryRow], [2])))
        card.addChild(new Text(pathRow, 0, 0, undefined, layoutSelectionRowsForText(pathRow)))
        this.renderResultImageBlocks(card, message.resultBlocks, message)
        return
      }
      if (message.status === 'ok') {
        this.renderResultImageBlocks(card, message.resultBlocks, message)
        return
      }
    }
    if (message.name === 'write') {
      // Without a presenter (replay edge), the write confirmation envelope
      // renders its verb + path, never the raw XML (read-card rule).
      const envelope = parseWriteEnvelope(message.result)
      if (envelope !== undefined) {
        const writeRow = color.textDim(
          `  ${sanitizeDisplayText(envelope.verb)} ${sanitizeDisplayText(relativizeToCwd(envelope.path, this.host.workspaceRoot()))}`,
        )
        card.addChild(new Text(writeRow, 0, 0, undefined, prefixedSelectionRows([writeRow], [2])))
        return
      }
      if (message.status === 'ok') return
    }
    if (isDiffResult(message.name, message.result)) {
      // A captured terminal stream keeps its whitelisted SGR: the source is
      // already projected under the LOG policy, so the diff colorizer must not
      // re-apply the plain policy (that would strip the safe colors).
      const terminal = TERMINAL_RESULT_TOOLS.has(message.name)
      const diffSource = terminal ? sanitizeDisplayLog(message.result) : sanitizeDisplayText(message.result)
      addContiguousTextRows(card, renderDiffLines(diffSource, terminal))
    } else {
      // Bash/pwsh keep the `$ command` row above the raw output even
      // without a presenter (the folded card's preview source).
      this.messageRenderer.addTerminalCommandRow(card, terminalCommand(message.name, message.args), shellPrompt(message.name))
      // With result blocks available, render with the Web's resultText
      // semantics (text verbatim, non-text as pretty JSON); otherwise the
      // joined text is the only material. Result IMAGE blocks render as
      // inline thumbnails in order when the image pipeline is wired (plan
      // M11: covers read-image, MCP image results, screenshot tools).
      const blocks = message.resultBlocks ?? []
      const hasResultImages = blocks.some(block => block.type === 'image')
      let imageIndex = 0
      if (hasResultImages && this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined) {
        let buffer = ''
        const flush = (): void => {
          if (buffer !== '') {
            card.addChild(new Text(color.textDim(sanitizeDisplayText(buffer)), 0, 0))
            buffer = ''
          }
        }
        for (const block of blocks) {
          if (block.type === 'text') {
            buffer += block.text
          } else if (block.type === 'image') {
            flush()
            // The ordinal is the image block's SOURCE rank among all result
            // image blocks, never "the Nth rendered thumbnail".
            card.addChild(this.host.imageThumbnail(
              block.attachment as ImageAttachmentRefLike,
              message,
              imageIndex,
              this.host.occurrenceCollapsedRef(message, imageIndex),
            ))
            imageIndex += 1
          } else {
            // Known process blocks keep their legacy JSON form; file and
            // unknown blocks use their bounded presentation, in order.
            flush()
            card.addChild(new Text(color.textDim(sanitizeDisplayText(blockDisplayText(block))), 0, 0))
          }
        }
        flush()
      } else {
        // Loader-less host: keep the image blocks as metadata-only viewer
        // candidates (never a read) and render the bounded text projection.
        for (const block of blocks) {
          if (block.type === 'image') {
            this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
            imageIndex += 1
          }
        }
        const project = TERMINAL_RESULT_TOOLS.has(message.name) ? sanitizeDisplayLog : sanitizeDisplayText
        if (blocks.length > 0) {
          // Keep actual block records independent: a text block is the one
          // contiguous run; process/file/image/unknown records render as their
          // original single Text entries. Every block projects to at least one
          // record, so no zero-record fallback exists on this branch.
          for (const block of blocks) {
            const records = resultTextLines([block])
            if (block.type === 'text') {
              addContiguousTextRows(card, records.map(line => color.textDim(project(line))))
            } else {
              for (const line of records) card.addChild(new Text(color.textDim(project(line)), 0, 0))
            }
          }
        } else {
          card.addChild(new Text(color.textDim(project(message.result)), 0, 0))
        }
      }
    }
  }

  /** Append the result's IMAGE blocks as thumbnails (any tool card that
   * returns images but has its own summary path — read_image today, MCP
   * image results and screenshot tools next). Each thumbnail carries its
   * SOURCE image ordinal and the same per-occurrence collapse owner user/
   * assistant images use (Image UX PR2). Without a loader the blocks still
   * register as metadata-only viewer candidates — never a read. */
  renderResultImageBlocks(
    card: Container,
    blocks: readonly import('@deepseek-ai/dsh-llm').ContentBlock[] | undefined,
    message: TranscriptMessage,
  ): void {
    if (blocks === undefined) return
    let imageIndex = 0
    for (const block of blocks) {
      if (block.type !== 'image') continue
      if (this.host.imageLoader() !== undefined && this.host.imageTheme() !== undefined) {
        card.addChild(this.host.imageThumbnail(
          block.attachment as ImageAttachmentRefLike,
          message,
          imageIndex,
          this.host.occurrenceCollapsedRef(message, imageIndex),
        ))
      } else {
        this.host.recordImageOccurrence(message, imageIndex, block.attachment as ImageAttachmentRefLike)
      }
      imageIndex += 1
    }
  }

  /**
   * Fill a tool card with a diff body: LCS-aligned clustered lines, capped
   * at {@link DIFF_PREVIEW_LINES} in the default recent-turn view and full
   * when the card was explicitly expanded (kimi parity).
   * @param card - the card container to fill.
   * @param diffs - the diff hunks.
   * @param explicitlyExpanded - explicit expansion disables the cap.
   * @param toolName - selects Edit's outer-card header ownership.
   * @param patchLocationsCount - distinct touched paths of an apply_patch call.
   */
  renderDiffBody(
    card: Container,
    diffs: readonly FileDiff[],
    explicitlyExpanded: boolean,
    toolName: string,
    patchLocationsCount = 0,
  ): void {
    for (const row of renderDiffViewRows(diffs, this.host.workspaceRoot(), {
      maxLines: explicitlyExpanded ? undefined : DIFF_PREVIEW_LINES,
      headerMode: toolName === 'apply_patch'
        ? diffs.length === 1 && patchLocationsCount <= 1 ? 'none' : 'full'
        : toolName === 'edit'
          ? diffs.length === 1 ? 'none' : 'stats-only'
          : 'full',
    })) {
      card.addChild(new Text(
        row.line,
        0,
        0,
        undefined,
        row.kind === 'layout'
          ? layoutSelectionRowsForText(row.line)
          : prefixedSelectionRows([row.line], [row.prefixWidth]),
      ))
    }
  }
}
