/**
 * The footer composer (plan 2026-08-31 §6): renders a FooterLayoutV1 against
 * the StatusSnapshot into the final footer text. Row rules:
 *
 * - layout rows are POSITION-AGNOSTIC logical rows: every non-empty row
 *   goes through the SAME fitting contract of 1..FOOTER_MAX_PHYSICAL_LINES_PER_ROW
 *   physical lines inside the CALLER's global budget (the composer's hard
 *   capacity — FOOTER_MAX_PHYSICAL_LINES ≤ 4 — is a ceiling; the surface
 *   decides how many lines it actually grants, so short viewports render
 *   fewer and the Host instruction is never viewport-clipped). Past a
 *   row's cap the overflow resolves SEMANTICALLY (compact → drop by
 *   importance → ANSI-safe truncate) — never by slicing the wrapped
 *   lines and never by index-role inference (no "first row = status /
 *   last row = stats");
 * - a left-only row joins in layout order and wraps into 1..2 physical
 *   lines; a row with a right zone keeps its single-line fitZone contract
 *   (the right zone reserves first, the left fits the remainder);
 * - the Host instruction is a transient OVERLAY of the last EXISTING
 *   physical row: the normal layout is composed first with its full
 *   budget, then that final row is replaced for the instruction's
 *   lifetime; an otherwise row-less Footer with a positive budget paints
 *   the one-line safety exception instead;
 * - allocation is sequential (plan §8): every renderable row
 *   earns a baseline line first, the leftover buys second lines for rows
 *   that demand them, in layout order — a layout wider than the budget
 *   drops its tail rows as a global-budget decision;
 * - every normal physical row is dimmed (the legacy footer's final pass);
 *   the instruction row keeps its own span contrast and is never dimmed by
 *   that outer pass.
 *
 * The composer consumes ONLY the StatusSnapshot + the host-owned surface
 * context (task-browser availability — the exact ↓ routing gate — and the
 * extension chrome text) — never business state (plan §2.2).
 * @module @xmoon76/dsh-pi-tui/tui/footer/composer
 */

import { getGraphemeSegmenter, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@xmoon76/pi-tui'
import { color } from '../theme/runtime.ts'
import type { StatusSnapshot } from '../../domain/status/types.ts'
import { modelItem, tasksItem } from './builtin-items.ts'
import type { FooterItemRegistry } from './item-registry.ts'
import type {
  FooterDensity,
  FooterItemDefinition,
  FooterItemRef,
  FooterLayoutV1,
  FooterPhysicalLineBudget,
  FooterRenderContext,
  FooterRowLayout,
  FooterSegment,
  FooterSpan,
  FooterTone,
} from './presentation-types.ts'
import { FOOTER_MAX_PHYSICAL_LINES, FOOTER_MAX_PHYSICAL_LINES_PER_ROW } from './presentation-types.ts'

/** The Host instruction surface's render contract. */
export interface FooterInstructionLike {
  readonly id: string
  readonly text: readonly FooterSpan[]
  readonly priority: number
}

/** The composer's render options. */
export interface FooterComposerOptions {
  readonly snapshot: StatusSnapshot
  readonly layout: FooterLayoutV1
  readonly width: number
  readonly context: FooterRenderContext
  /** The active Host instruction: a transient overlay of the last EXISTING
   * physical row, never an extra appended line (unless the normal layout
   * is entirely empty — see the one-line safety exception in `compose`). */
  readonly instruction?: FooterInstructionLike
  /** The host-owned physical-line budget; defaults to the built-in
   * surface policy (plan §6.1). */
  readonly physicalLineBudget?: FooterPhysicalLineBudget
}

/** The FIRST-PARTY footer items that publish a click target. */
export type FooterClickId = 'model' | 'tasks'

/** One painted, fully visible builtin item placement: the terminal cell
 * range the user can actually click. Coordinates are the composer's final
 * physical lines (0-based row) and terminal cells (half-open `[startCol,
 * endCol)`), never a persisted layout position or a text search. Presenting
 * a hit is NOT a capability grant: the release path re-checks the live
 * owner/capability before it runs any business action. */
export interface FooterPaintedItemHit {
  readonly id: FooterClickId
  /** Layout row / zone / placement index — keeps two same-id placements
   * apart without ever being committed to a settings schema. */
  readonly placement: string
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

/** The composer's ONE layout pass: the exact footer text plus the painted
 * clickable placements. */
export interface FooterPaintProjection {
  readonly text: string
  readonly hits: readonly FooterPaintedItemHit[]
}

/** The DEFAULT surface policy (plan §6.1, PR #57 revision): two physical
 * lines per logical row, hard capacity four for the whole footer. The
 * production path (TuiApp) always passes the EFFECTIVE surface budget —
 * min(capacity, current available rows) — so this default only backs
 * direct composer callers. */
const DEFAULT_PHYSICAL_LINE_BUDGET: FooterPhysicalLineBudget = {
  perRow: FOOTER_MAX_PHYSICAL_LINES_PER_ROW,
  total: FOOTER_MAX_PHYSICAL_LINES,
}

/** Normalize one positive-integer budget input (the PR #57 review's
 * budget-normalization requirement):
 * NaN/±Infinity/out-of-range inputs fall back instead of propagating —
 * `wrapped.length <= NaN` is always false, which would hang
 * wrapFitRow's shrink loop forever. */
function normalizePositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

/** One logical row, resolved ONCE per render: the rendered zones, the
 * preferred form and its physical-line demand (plan §6.2). */
interface ResolvedRow {
  readonly left: ZoneItem[]
  readonly right: ZoneItem[]
  readonly separator: string
  /** A right-zone row's already-fitted single physical line (its fitting
   * contract never wraps); absent for a left-only row. */
  readonly rightLine: FittedRightLine | undefined
  /** How many physical lines the preferred form needs (a right-zone row
   * demands exactly 1). */
  readonly demand: number
  readonly isEmpty: boolean
}

/** One resolved zone item (rendered at the preferred density). */
interface ZoneItem {
  readonly ref: FooterItemRef
  readonly def: FooterItemDefinition
  text: string
  readonly importance: number
  readonly minWidth: number | undefined
  readonly index: number
  /** The logical layout row this placement lives in (click provenance). */
  readonly layoutRowIndex: number
  /** The zone side this placement lives in (click provenance). */
  readonly side: 'left' | 'right'
  /** The FIRST-PARTY action this placement publishes, or undefined. Only
   * an OBJECT-IDENTITY match against the builtin definition qualifies. */
  readonly clickId: FooterClickId | undefined
  /** A stable per-compose placement identity: layout row / zone / index. */
  readonly placement: string
  /** Whether the item's FULL visible content survived the fit (a truncated
   * item renders its ellipsis but publishes no clickable cell). */
  complete: boolean
  /** Re-render at a density (the compact phase re-renders in place). */
  readonly renderAt: (density: FooterDensity) => string
}

/** One surviving item of a fitted zone, captured WITH the exact text that
 * was joined into the final line (the provenance source, never a re-read of
 * the mutable item after the fact). */
interface ZonePart {
  readonly item: ZoneItem
  readonly text: string
  readonly complete: boolean
}

/** A fitted zone: the byte-identical joined string plus its surviving
 * attributed parts in the SAME order. */
interface FittedZone {
  readonly text: string
  readonly parts: readonly ZonePart[]
}

/** A right-zone row's single fitted line plus the parts that produced the
 * left and right halves (used to derive the real cell spans). */
interface FittedRightLine {
  readonly text: string
  readonly leftParts: readonly ZonePart[]
  readonly rightParts: readonly ZonePart[]
  readonly rightWidth: number
}

/** One attributed visible run of a placement on one physical line. */
interface CellRun {
  readonly part: ZonePart
  readonly startCol: number
  readonly endCol: number
}

/** One fitted physical line plus its per-line cell attribution. */
interface FittedRow {
  readonly lines: readonly string[]
  readonly runs: ReadonlyArray<ReadonlyArray<CellRun>>
}

/** The footer composer. */
export class FooterComposer {
  private readonly registry: FooterItemRegistry

  constructor(registry: FooterItemRegistry) {
    this.registry = registry
  }

  /** Render the layout + instruction into the final footer text. */
  render(options: FooterComposerOptions): string {
    return this.compose(options).text
  }

  /** Compose the layout + instruction in ONE layout pass: the exact final
   * text plus the painted, fully visible first-party click targets. The
   * hits are read-only presentation geometry, NOT a capability or business
   * grant; the release owner re-checks availability before acting. */
  compose(options: FooterComposerOptions): FooterPaintProjection {
    const { snapshot, layout, context, instruction } = options
    // The width normalizes ONCE to a finite integer ≥ 1: the app caller
    // clamps the terminal width already, but the composer is exported —
    // a direct caller handing 0/-1/NaN/Infinity gets the width-1 surface,
    // never an ill-fitted one.
    const width = Number.isFinite(options.width) ? Math.max(1, Math.floor(options.width)) : 1
    // The budget normalizes with the same defense AND is pinned to the
    // composer's hard capability ceiling — even a caller override
    // (physicalLineBudget) can never exceed perRow ≤ 2 / total ≤ 4
    // (plan 2026-08-31 §6.1): the surface decides how many of the 4
    // available lines it grants, not how many exist.
    const budget = options.physicalLineBudget ?? DEFAULT_PHYSICAL_LINE_BUDGET
    // A surface may grant ZERO lines (its pinned chrome alone already
    // fills the viewport): the composer then renders NOTHING at all —
    // not even the Host instruction. Once the chrome alone overflows, no
    // footer line can avoid the clip, and painting one would exceed the
    // granted budget; the composer must agree with its Text component
    // (zero rows). The surface owns this decision (TuiApp computes
    // total = min(capacity, available rows), which floors at 0) — and it
    // is signaled by EXACTLY 0. Negative totals are INVALID caller input
    // (arithmetic underflow, a buggy caller): they must not silently
    // hide the Host instruction, so they flow through the regular
    // normalization like every other finite junk value (floor 1).
    if (budget.total === 0) return { text: '', hits: [] }
    const total = Math.min(FOOTER_MAX_PHYSICAL_LINES,
      normalizePositiveInt(budget.total, FOOTER_MAX_PHYSICAL_LINES))
    const perRow = Math.min(total, FOOTER_MAX_PHYSICAL_LINES_PER_ROW,
      normalizePositiveInt(budget.perRow, FOOTER_MAX_PHYSICAL_LINES_PER_ROW))
    // The instruction's rendered text resolves ONCE: an instruction that
    // renders nothing VISIBLE (empty spans, whitespace/blank SGR-only
    // text) is indistinguishable from an ABSENT one — it reserves no
    // budget line and paints none (the Text component renders such
    // content as zero rows; the composer must agree with its component).
    const instructionText = instruction === undefined ? undefined : renderInstruction(instruction)
    const hasInstruction = instructionText !== undefined
      && stripSgr(instructionText).trim() !== ''
    // 1. Resolve every LOGICAL row once (rendered zones + preferred form
    // + demand). An EMPTY row (every item unavailable) never enters the
    // budget at all.
    const resolved = layout.rows.map((row, rowIndex) => this.resolveRow(row, snapshot, context, width, rowIndex))
    const renderable = resolved.filter(row => !row.isEmpty)
    // 2. Sequential allocation (plan §8): every renderable row earns its
    // BASELINE physical line first (while the budget lasts); the leftover
    // then buys a second line for rows that demand one, in layout order,
    // capped at perRow. A layout wider than the budget drops its tail
    // rows. The instruction never participates in this budget: it only
    // replaces a row that the normal layout already produced.
    const allowances: number[] = []
    let remaining = total
    for (let index = 0; index < renderable.length; index += 1) {
      const baseline = Math.min(1, remaining)
      allowances.push(baseline)
      remaining -= baseline
    }
    for (let index = 0; index < renderable.length && remaining > 0; index += 1) {
      const demand = renderable[index]!.demand
      if (demand <= 1) continue
      const extra = Math.min(demand - 1, perRow - 1, remaining)
      allowances[index]! += extra
      remaining -= extra
    }
    // 3. Render every row within its allowance, in layout order. Only the
    // lines that actually reach the final text earn hits, so the physical
    // row number always describes a line the user can see.
    const physical: string[] = []
    const hits: FooterPaintedItemHit[] = []
    let renderIndex = 0
    for (const row of resolved) {
      if (row.isEmpty) continue
      const allowance = allowances[renderIndex]!
      renderIndex += 1
      const fitted = this.fitLogicalRow(row, width, allowance)
      for (let lineIndex = 0; lineIndex < fitted.lines.length; lineIndex += 1) {
        const physicalLine = fitted.lines[lineIndex]!
        if (physicalLine === '') continue
        const physicalRow = physical.length
        physical.push(physicalLine)
        this.collectHits(fitted.runs[lineIndex]!, physicalRow, width, hits)
      }
    }
    // 4. The instruction: replace the last EXISTING physical row for its
    // lifetime, so the Footer height never changes. Hits on that row are
    // gone (the instruction is not clickable). An otherwise row-less
    // Footer with a positive budget paints the one-line safety exception
    // (the ONLY case where an instruction changes the height from 0 to 1).
    let instructionRow: number | undefined
    if (hasInstruction) {
      const instructionLine = renderInstructionLine(instructionText!, width)
      if (physical.length > 0) {
        instructionRow = physical.length - 1
        physical[instructionRow] = instructionLine
      } else {
        physical.push(instructionLine)
        instructionRow = 0
      }
    }
    // The legacy footer's final pass dims every NORMAL physical row; the
    // instruction row keeps its own text/textStrong contrast.
    return {
      text: physical.map((row, index) => index === instructionRow ? row : color.textDim(row)).join('\n'),
      hits: instructionRow === undefined ? hits : hits.filter(hit => hit.row !== instructionRow),
    }
  }

  /** Publish the visible runs of a placement that owns a FIRST-PARTY click
   * action. A truncated/dropped part publishes nothing. */
  private collectHits(
    runs: ReadonlyArray<CellRun>,
    row: number,
    width: number,
    hits: FooterPaintedItemHit[],
  ): void {
    for (const run of runs) {
      const id = run.part.item.clickId
      if (id === undefined || !run.part.complete) continue
      if (run.endCol <= run.startCol || run.startCol < 0 || run.endCol > width) continue
      hits.push({
        id,
        placement: run.part.item.placement,
        row,
        startCol: run.startCol,
        endCol: run.endCol,
      })
    }
  }

  /** Resolve one LOGICAL row (plan §6.2/§6.3): render its zones exactly
   * once, classify it (empty / right-zone single-line / left-only wrap
   * candidate) and measure its preferred physical-line demand. */
  private resolveRow(
    row: FooterRowLayout,
    snapshot: StatusSnapshot,
    context: FooterRenderContext,
    width: number,
    layoutRowIndex: number,
  ): ResolvedRow {
    const left = this.renderZone(row.left, snapshot, context, layoutRowIndex, 'left')
    const right = this.renderZone(row.right, snapshot, context, layoutRowIndex, 'right')
    // The separator's semantic tone applies to its text (the plan §8
    // separator tone — the outer dim pass still colors untoned parts).
    const separator = row.separator === undefined
      ? '  '
      : styleTone(row.separator.text, row.separator.tone)
    if (left.length === 0 && right.length === 0) {
      return { left, right, separator, rightLine: undefined, demand: 0, isEmpty: true }
    }
    // NO right zone: the left zone joins in LAYOUT ORDER — never fitted
    // to the width up front (the legacy contract: an over-wide row WRAPS
    // within its physical-line budget; an early fitZone would truncate it
    // to one line).
    if (right.length === 0) {
      const leftOnly = left.map(item => item.text).join(separator)
      return {
        left,
        right,
        separator,
        rightLine: undefined,
        demand: wrapTextWithAnsi(leftOnly, width).length,
        isEmpty: false,
      }
    }
    // With a right zone: the row keeps its single-line fitZone contract
    // (plan §6.4) — its demand is always exactly 1.
    return {
      left,
      right,
      separator,
      rightLine: this.renderRightRow(left, right, separator, width),
      demand: 1,
      isEmpty: false,
    }
  }

  /** Fit one logical row into a physical-line allowance (plan §6.2): 0 →
   * the row drops (the global budget is exhausted); a right-zone row stays
   * its single fitted line; a left-only row wraps into 1..maxPhysicalLines
   * through the compact → drop → truncate discipline. The returned runs are
   * the per-physical-line cell attribution of the surviving parts. */
  private fitLogicalRow(row: ResolvedRow, width: number, maxPhysicalLines: number): FittedRow {
    if (row.isEmpty || maxPhysicalLines < 1) return { lines: [], runs: [] }
    const rightLine = row.rightLine
    if (rightLine !== undefined) {
      return { lines: [rightLine.text], runs: [this.attributeRightLine(rightLine, row.separator, width)] }
    }
    return this.wrapFitRow(row.left, row.separator, width, maxPhysicalLines)
  }

  /** A left-only row wraps into 1..maxPhysicalLines physical lines (plan
   * §6.2): the preferred form first; when it wraps past the cap the zone
   * goes through fitZone's compact → drop → truncate discipline against a
   * MULTI-LINE CELL budget — never a slice of the wrapped lines (a slice
   * would discard content by string position instead of semantic
   * importance). Word-boundary wrap waste may need the cell budget to
   * shrink a few times; the EXPLICIT floor below (cells 1) turns any
   * residual overflow into a single ANSI-safe '…' row, so termination
   * never depends on fitZone/wrap internals staying well-behaved. */
  private wrapFitRow(items: ZoneItem[], separator: string, width: number, maxPhysicalLines: number): FittedRow {
    const preferredParts = items.map(item => ({ item, text: item.text, complete: item.complete }))
    const preferred = wrapTextWithAnsi(joinParts(preferredParts, separator), width)
    if (preferred.length <= maxPhysicalLines) return this.attributeWrapped(preferredParts, separator, preferred)
    let cells = width * maxPhysicalLines
    for (;;) {
      const fitted = this.fitZone(items, separator, cells)
      const wrapped = wrapTextWithAnsi(fitted.text, width)
      if (wrapped.length <= maxPhysicalLines) return this.attributeWrapped(fitted.parts, separator, wrapped)
      if (cells <= 1) {
        // Finite lower bound: one cell can only ever wrap to one line, so
        // this branch is the loop's guaranteed exit — belt and braces for
        // the termination argument even if future wrap/fit behavior drifts.
        // The ellipsis row is not a fully visible placement: no hits.
        return { lines: [capRowWithEllipsis(wrapped[0] ?? '', width)], runs: [[]] }
      }
      cells = Math.max(1, cells - Math.max(1, wrapped.length - maxPhysicalLines))
    }
  }

  /** Attribute one wrapped left-only row: map every visible grapheme of the
   * ACTUAL wrapped lines back to its source part in strict source order.
   * Only layout whitespace the wrapper itself drops may be skipped; any
   * other mismatch fails CLOSED for the whole row (no guessed spans). */
  private attributeWrapped(
    parts: readonly ZonePart[],
    separator: string,
    lines: readonly string[],
  ): FittedRow {
    const runs = attributeWrappedLines(parts, separator, lines)
    return { lines, runs: runs ?? lines.map(() => []) }
  }

  /** Attribute a right-zone row's single fitted line from its surviving
   * parts: the left half starts at column 0, the right half is flush right
   * (its real width positions it), and the gap/gap-adjacent cells belong to
   * no placement. */
  private attributeRightLine(fitted: FittedRightLine, separator: string, width: number): CellRun[] {
    const runs: CellRun[] = []
    const separatorWidth = visibleWidth(separator)
    let col = 0
    for (let index = 0; index < fitted.leftParts.length; index += 1) {
      if (index > 0) col += separatorWidth
      const part = fitted.leftParts[index]!
      const partWidth = visibleWidth(part.text)
      runs.push({ part, startCol: col, endCol: col + partWidth })
      col += partWidth
    }
    let rightCol = width - fitted.rightWidth
    for (let index = 0; index < fitted.rightParts.length; index += 1) {
      if (index > 0) rightCol += separatorWidth
      const part = fitted.rightParts[index]!
      const partWidth = visibleWidth(part.text)
      runs.push({ part, startCol: rightCol, endCol: rightCol + partWidth })
      rightCol += partWidth
    }
    return runs
  }

  /** The right-zone row's single-line contract (plan §6.4 — unchanged):
   * the right zone reserves its IDEAL width first; the left zone fits the
   * remaining width; the right zone re-fits the leftover room and drops
   * entirely when even one cell is left (never a negative gap, never
   * across the terminal width). An unavailable left zone must not drag
   * right items to the left edge — a right zone stays flush right. The
   * returned parts are exactly the text the final line joins. */
  private renderRightRow(left: ZoneItem[], right: ZoneItem[], separator: string, width: number): FittedRightLine {
    if (left.length === 0) {
      const fitted = this.fitZone(right, separator, width)
      const fittedWidth = visibleWidth(fitted.text)
      const gap = ' '.repeat(Math.max(0, width - fittedWidth))
      return {
        text: `${gap}${fitted.text}`,
        leftParts: [],
        rightParts: fitted.parts,
        rightWidth: fittedWidth,
      }
    }
    const rightFull = right.map(item => item.text).join(separator)
    const rightWidth = visibleWidth(rightFull)
    const minGap = 1
    const leftBudget = Math.max(1, width - rightWidth - minGap)
    const leftFitted = this.fitZone(left, separator, leftBudget)
    const leftWidth = visibleWidth(leftFitted.text)
    const rightRoom = Math.max(0, width - leftWidth - minGap)
    if (rightRoom < 1) {
      return { text: leftFitted.text, leftParts: leftFitted.parts, rightParts: [], rightWidth: 0 }
    }
    // The right zone fits through the SAME item-level compact → drop →
    // truncate discipline as the left (the review finding: a whole-string
    // truncate cut the RIGHTMOST item even when a LOWER-importance item
    // was the better victim — e.g. `version(10) focus(120)` on a narrow
    // screen must drop version, never the pinned focus).
    const finalRight = this.fitZone(right, separator, rightRoom)
    const finalRightWidth = visibleWidth(finalRight.text)
    const gap = ' '.repeat(Math.max(0, width - leftWidth - finalRightWidth))
    return {
      text: `${leftFitted.text}${gap}${finalRight.text}`,
      leftParts: leftFitted.parts,
      rightParts: finalRight.parts,
      rightWidth: finalRightWidth,
    }
  }

  /** Resolve one zone's item refs into rendered items (unknown ids and
   * throwing items are skipped — error isolation). The ref's layout
   * overrides apply: a semantic tone replaces the item's own tones, and
   * prefix/suffix wrap the rendered text (plain — the outer dim pass
   * colors them). */
  private renderZone(
    refs: readonly FooterItemRef[],
    snapshot: StatusSnapshot,
    context: FooterRenderContext,
    layoutRowIndex: number,
    side: 'left' | 'right',
  ): ZoneItem[] {
    const items: ZoneItem[] = []
    for (const ref of refs) {
      const def = this.registry.get(ref.id)
      if (def === undefined) continue
      const formatSegment = (segment: FooterSegment): string => {
        const override = ref.tone === undefined || ref.tone === 'auto' ? undefined : ref.tone
        const rendered = renderSpans(segment.spans, override)
        return `${ref.prefix ?? ''}${rendered}${ref.suffix ?? ''}`
      }
      let segment: FooterSegment | null = null
      try {
        segment = def.render(snapshot, ref, 'preferred', context)
      } catch {
        segment = null
      }
      if (segment === null) continue
      const text = formatSegment(segment)
      if (text === '') continue
      const renderAt = (density: FooterDensity): string => {
        if (density === 'preferred') return text
        let next: FooterSegment | null
        try {
          next = def.render(snapshot, ref, density, context)
        } catch {
          next = null
        }
        return next === null ? '' : formatSegment(next)
      }
      const index = items.length
      items.push({
        ref,
        def,
        text,
        importance: ref.importance ?? def.defaultImportance,
        minWidth: segment.minWidth ?? def.minWidth,
        index,
        layoutRowIndex,
        side,
        clickId: footerClickIdOf(def),
        placement: `${layoutRowIndex}:${side}:${index}`,
        complete: true,
        renderAt,
      })
    }
    return items
  }

  /** Fit a zone into a width budget: compact → drop → truncate (plan
   * §9.2–§9.4). Deterministic: importance ASC, then reverse layout order
   * as the tie-break. The returned text is byte-identical to the legacy
   * join; the parts carry the SAME surviving texts (and mark a truncated
   * victim incomplete) for click provenance. */
  private fitZone(items: ZoneItem[], separator: string, budget: number): FittedZone {
    const totalOf = (list: readonly ZoneItem[]): number =>
      list.reduce((sum, item, index) => sum + visibleWidth(item.text) + (index === 0 ? 0 : visibleWidth(separator)), 0)
    const partsOf = (list: readonly ZoneItem[]): ZonePart[] =>
      list.map(item => ({ item, text: item.text, complete: item.complete }))
    if (totalOf(items) <= budget) {
      return { text: items.map(item => item.text).join(separator), parts: partsOf(items) }
    }
    let kept = items
    // 1. compact: re-render the LOWEST-importance items at the compact
    // density first (an item whose compact form is shorter helps the
    // budget; a compact form that is not shorter is discarded).
    const byImportance = [...kept].sort((a, b) =>
      a.importance - b.importance || b.index - a.index)
    for (const victim of byImportance) {
      if (totalOf(kept) <= budget) break
      const compact = victim.renderAt('compact')
      if (compact !== '' && compact !== victim.text && visibleWidth(compact) < visibleWidth(victim.text)) {
        victim.text = compact
      }
    }
    if (totalOf(kept) <= budget) {
      return { text: kept.map(item => item.text).join(separator), parts: partsOf(kept) }
    }
    // 2. drop: remove the lowest-importance items (order preserved)...
    for (const victim of byImportance) {
      if (kept.length === 1) break
      const without = kept.filter(item => item !== victim)
      if (totalOf(without) <= budget) {
        kept = without
        break
      }
      if (totalOf(without) < totalOf(kept)) kept = without
    }
    // 3. drop the tail (order preserved)...
    while (totalOf(kept) > budget && kept.length > 1) kept = kept.slice(0, -1)
    // 4. ...then truncate the last kept item ANSI-safely; an item with a
    // declared minWidth is never truncated below it — it is dropped
    // instead (the FooterSegmentOutlet contract).
    if (totalOf(kept) > budget && kept.length > 0) {
      const last = kept[kept.length - 1]!
      const prefix = kept.slice(0, -1)
      const prefixWidth = totalOf(prefix)
      const room = Math.max(1, budget - prefixWidth - (prefix.length === 0 ? 0 : visibleWidth(separator)))
      if (last.minWidth !== undefined && room < last.minWidth) {
        kept = kept.slice(0, -1)
      } else {
        last.text = truncateToWidth(last.text, room, '…')
        // A truncated placement is NOT a fully visible click target.
        last.complete = false
      }
    }
    return { text: kept.map(item => item.text).join(separator), parts: partsOf(kept) }
  }
}

/** The FIRST-PARTY click identity of one item definition — OBJECT
 * IDENTITY only, never the text or the user-visible `ref.id`: a custom,
 * extension or user item that happens to share the `model`/`tasks` id (or
 * the same words) stays inert. */
function footerClickIdOf(def: FooterItemDefinition): FooterClickId | undefined {
  if (def === modelItem) return 'model'
  if (def === tasksItem) return 'tasks'
  return undefined
}

const footerGraphemeSegmenter = getGraphemeSegmenter()

/** Split one rendered part into its visible graphemes (tab normalization
 * matches both the Text component and visibleWidth; ANSI/OSC carries no
 * cell and is stripped). */
function visibleGraphemes(text: string): string[] {
  const stripped = stripTerminalSequences(text.replace(/\t/g, '   '))
  const graphemes: string[] = []
  for (const { segment } of footerGraphemeSegmenter.segment(stripped)) graphemes.push(segment)
  return graphemes
}

function joinParts(parts: readonly ZonePart[], separator: string): string {
  return parts.map(part => part.text).join(separator)
}

/** Whitespace the wrap contract itself may drop (trailing spaces, the
 * space at a wrap boundary, literal newlines). */
function isDroppableLayoutWhitespace(char: string): boolean {
  return char === '\n' || char === '\r' || char.trim() === ''
}

/** Attribute the ACTUAL wrapped lines back to the source parts in strict
 * source order. Returns undefined when any visible grapheme cannot be
 * matched one-to-one (unknown ANSI expansion, width drift, reordering) —
 * the caller then publishes NO hit for this row instead of guessing. */
function attributeWrappedLines(
  parts: readonly ZonePart[],
  separator: string,
  lines: readonly string[],
): CellRun[][] | undefined {
  const source: Array<{ readonly char: string; readonly part: ZonePart | undefined }> = []
  for (let index = 0; index < parts.length; index += 1) {
    if (index > 0) {
      for (const char of visibleGraphemes(separator)) source.push({ char, part: undefined })
    }
    for (const char of visibleGraphemes(parts[index]!.text)) source.push({ char, part: parts[index]! })
  }
  let cursor = 0
  const attributed: CellRun[][] = []
  for (const line of lines) {
    const runs: CellRun[] = []
    let col = 0
    for (const char of visibleGraphemes(line)) {
      while (cursor < source.length
        && source[cursor]!.char !== char
        && isDroppableLayoutWhitespace(source[cursor]!.char)) {
        cursor += 1
      }
      const matched = source[cursor]
      if (matched === undefined || matched.char !== char) return undefined
      const charWidth = Math.max(0, visibleWidth(char))
      if (matched.part !== undefined && charWidth > 0) {
        const last = runs[runs.length - 1]
        if (last !== undefined && last.part === matched.part && last.endCol === col) {
          runs[runs.length - 1] = { part: matched.part, startCol: last.startCol, endCol: col + charWidth }
        } else {
          runs.push({ part: matched.part, startCol: col, endCol: col + charWidth })
        }
      }
      col += charWidth
      cursor += 1
    }
    attributed.push(runs)
  }
  // Only wrapper-trimmed whitespace may remain unattributed.
  while (cursor < source.length && isDroppableLayoutWhitespace(source[cursor]!.char)) cursor += 1
  return cursor === source.length ? attributed : undefined
}

/** Render the instruction's spans into one line. */
function renderInstruction(instruction: FooterInstructionLike): string {
  return renderSpans(instruction.text)
}

/** Render the Host instruction as ONE physical row: wrapped to the width
 * and capped to one line so the replacement can never change the Footer
 * height. The caller passes the ALREADY-RENDERED instruction text (empty
 * text never reaches this point). */
function renderInstructionLine(rendered: string, width: number): string {
  const wrapped = wrapTextWithAnsi(rendered, width)
  return wrapped.length > 1 ? capRowWithEllipsis(wrapped[0]!, width) : wrapped[0]!
}

/** M5: merge the Host instruction onto a COMMAND surface (the command owns
 * the Status Surface; the instruction is never user-hideable).
 *
 * Both branches use the SAME visible rule: compose the rows this branch
 * would paint WITHOUT an instruction, then replace the LAST existing row
 * with the one-line instruction. That keeps the command surface's height
 * stable exactly like the native composer.
 *
 * Without a budget the LEGACY command contract applies: the caller's rows
 * pass through byte-identically when no instruction is active; with an
 * instruction the last row is replaced (an empty row set paints the single
 * instruction row).
 *
 * WITH a surface budget (PR #57 review) the command surface consumes the
 * same effective total as the native composer: `rows.slice(0, total)` are
 * the command's own visible rows, then the instruction replaces the last
 * one. A zero-grant surface renders nothing at all; an empty command row
 * set with a positive budget paints the single-line instruction safety
 * exception. */
export function mergeCommandSurface(
  rows: readonly string[],
  instruction: FooterInstructionLike | undefined,
  width: number,
  budget?: Pick<FooterPhysicalLineBudget, 'total'>,
): string {
  // NO budget = the legacy command contract, byte-identical when no
  // instruction is active: the caller's width passes through EXACTLY as
  // before (no normalization — the legacy path predates the budget work
  // and its edge-width behavior is pinned by tests).
  if (budget === undefined) {
    if (instruction === undefined) return rows.join('\n')
    const legacyInstruction = renderInstruction(instruction)
    if (stripSgr(legacyInstruction).trim() === '') return rows.join('\n')
    const legacyWrapped = wrapTextWithAnsi(legacyInstruction, width)
    const legacyRow = legacyWrapped.length > 1 ? capRowWithEllipsis(legacyWrapped[0]!, width) : legacyWrapped[0]!
    if (rows.length === 0) return legacyRow
    return [...rows.slice(0, -1), legacyRow].join('\n')
  }
  // A SUPPLIED budget normalizes its inputs ALWAYS — even a non-finite
  // total falls back to the hard capacity instead of bypassing the
  // budget: exactly 0 is the only zero-grant value, everything else
  // normalizes (floor 1) and clamps to the capability; the width
  // becomes a finite integer >= 1 so degenerate widths still bound
  // every row.
  const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1
  if (budget.total === 0) return ''
  const total = Math.min(FOOTER_MAX_PHYSICAL_LINES, normalizePositiveInt(budget.total, FOOTER_MAX_PHYSICAL_LINES))
  const truncate = (row: string): string => truncateToWidth(row, w, '…')
  const base = rows.slice(0, total).map(truncate)
  // An INVISIBLE instruction (empty/whitespace/blank-SGR spans) is
  // treated as absent, exactly like the native composer.
  const instructionText = instruction === undefined ? undefined : renderInstruction(instruction)
  const hasInstruction = instructionText !== undefined && stripSgr(instructionText).trim() !== ''
  if (!hasInstruction) return base.join('\n')
  const wrapped = wrapTextWithAnsi(instructionText!, w)
  const instructionRow = wrapped.length > 1 ? capRowWithEllipsis(wrapped[0]!, w) : wrapped[0]!
  if (base.length === 0) return instructionRow
  return [...base.slice(0, -1), instructionRow].join('\n')
}

/** Strip SGR sequences — params may be `;`- or colon-separated (e.g.
 * `38:2::R:G:B`); the composer only ever emits SGR — used to test whether
 * an instruction carries visible content. */
function stripSgr(text: string): string {
  return text.replace(/\x1b\[[0-9;:]*m/g, '')
}

/** Force a visible `…` on a wrapped row that still has hidden content
 * behind it (the legacy capRowWithEllipsis). At width 1 the ellipsis
 * alone fills the row (the legacy `max(1, width-1)` produced a 2-cell
 * row — the marker must never overflow). */
function capRowWithEllipsis(row: string, width: number): string {
  return `${truncateToWidth(row, Math.max(0, width - 1), '')}…`
}

/** Render footer spans through the host's semantic color helpers. An
 * optional tone override replaces every span's own tone (the layout's
 * semantic tone override); emphasis still applies ON TOP of the override
 * (strong = bold + the effective color, dim = the effective color,
 * italic = italic + the effective color). */
export function renderSpans(spans: readonly FooterSpan[], toneOverride?: FooterTone): string {
  return spans.map(span => {
    const text = span.text
    const effective = toneOverride ?? span.tone
    switch (span.emphasis) {
      case 'strong': return color.textStrong(text, effective)
      case 'dim': return color.textDim(text, effective)
      case 'italic': return color.italic(text, effective)
      default: return styleTone(text, effective)
    }
  }).join('')
}

function styleTone(text: string, tone: FooterTone | undefined): string {
  switch (tone) {
    case 'primary': return color.primary(text)
    case 'accent': return color.accent(text)
    case 'textStrong': return color.textStrong(text)
    case 'textDim': return color.textDim(text)
    case 'textMuted': return color.textMuted(text)
    case 'border': return color.border(text)
    case 'success': return color.success(text)
    case 'warning': return color.warning(text)
    case 'error': return color.error(text)
    case 'roleUser': return color.roleUser(text)
    case 'shellMode': return color.shellMode(text)
    // The explicit text tone applies the text token (the legacy
    // color.text badge); an ABSENT tone leaves the span uncolored so the
    // composer's final dim pass colors it (the legacy plain parts).
    case 'text': return color.text(text)
    default: return text
  }
}
