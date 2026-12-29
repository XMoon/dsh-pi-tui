/**
 * The ONE ordered Assistant body for published visuals.
 *
 * It renders the planner's single `text | visual` sequence inside the existing
 * `BulletedComponent` owner: Markdown segments keep live width-aware PiTui
 * `Markdown` instances, charts use the existing `ChartBody`, SVGs use the
 * existing admission facts + `SvgThumbnail`, and every non-text ContentBlock is
 * materialized at its original position through the host's existing renderer.
 * It never paints its own Agent bullet, never creates a second transcript row
 * and never re-derives publication authority.
 *
 * Empty text pieces are skipped as paint nodes but their position in the
 * sequence is preserved because the visual components are appended from the
 * ordered plan, not paired by compressed text indexes.
 * @module @xmoon76/dsh-pi-tui/tui/components/transcript/visual-assistant-body
 */

import {
  bindSelectionRowMetadata,
  getSelectionRowMetadata,
  type Component,
  type MarkdownOptions,
  type MarkdownTheme,
  type RowSelectionMeta,
} from '@xmoon76/pi-tui'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  PlacementPiece,
  SharedDefinitionsContext,
  VisualPiece,
} from '../../../domain/visual/placement.ts'
import {
  VisualFigureComponent,
  type VisualFigureActionHit,
  type VisualFigureOptions,
} from './visual-figure.ts'
import { SharedDefinitionsMarkdown } from './shared-definitions-markdown.ts'

/** Rendering dependencies supplied by the host renderer. */
export interface VisualAssistantBodyOptions {
  readonly pieces: readonly PlacementPiece[]
  readonly definitions: readonly SharedDefinitionsContext[]
  readonly blocks: readonly ContentBlock[]
  readonly theme: MarkdownTheme
  readonly markdownOptions: MarkdownOptions
  /** Paint function for chart/SVG body text (the existing tool-card convention). */
  readonly paint: (text: string) => string
  /** Repaint when an SVG raster settles. */
  readonly requestRender: () => void
  /**
   * Build the per-piece figure inputs: the exact authorized publication, the
   * live selection predicate and the Copy/View intent callbacks. The body owns
   * the ordered composition; the host owns every business effect.
   */
  readonly figure: (piece: VisualPiece) => VisualFigureOptions
  /**
   * Materialize one non-text ContentBlock at its original position through the
   * host's EXISTING renderer (image/file/fallback and occurrence bookkeeping).
   * Returning undefined means the block has no Assistant-body presentation
   * (reasoning / tool-call).
   */
  readonly nonText: (block: ContentBlock, blockIndex: number) => Component | undefined
}

/** One figure's painted hit geometry, in Assistant-body row coordinates. */
export interface VisualAssistantPaintedHits {
  readonly ref: string
  readonly top: number
  readonly height: number
  readonly actions: readonly VisualFigureActionHit[]
  readonly thumbnailBody?: {
    readonly startRow: number
    readonly endRow: number
    readonly endCol: number
    /** Figure-relative left edge when it is not the bullet indent (Direct SIXEL). */
    readonly startCol?: number
  }
}

/** One figure's stable layout entry from the LAST render: the actual figure
 *  object (so SIXEL hit state can be queried live later), its painted top and
 *  its action-row snapshot. `thumbnailBody` is never frozen here. */
interface PaintedFigureEntry {
  readonly figure: VisualFigureComponent
  readonly ref: string
  readonly top: number
  readonly height: number
  readonly actions: readonly VisualFigureActionHit[]
}

/** The ordered Assistant body: no bullet, no row identity of its own. */
export class VisualAssistantBody implements Component {
  private readonly children: Component[] = []
  /** Figures in their ACTUAL painted order (the placement plan's `pieces`
   *  order, tail included). Selection order follows this, never the
   *  publication list, which is authority order only. */
  private readonly figureOrder: VisualFigureComponent[] = []
  /** The hit geometry of the LAST render (width-fenced like every painted hit).
   *  Only the stable row layout is stored; each figure's live pixel body is
   *  queried at hit time. */
  private paintedFigures: { readonly width: number; readonly entries: readonly PaintedFigureEntry[] } | undefined

  constructor(options: VisualAssistantBodyOptions) {
    const prefixByBlock = new Map<number, string>()
    for (const definition of options.definitions) {
      for (const blockIndex of definition.blockIndexes) prefixByBlock.set(blockIndex, definition.prefix)
    }
    const piecesByBlock = new Map<number, PlacementPiece[]>()
    const tail: VisualPiece[] = []
    for (const piece of options.pieces) {
      if (piece.kind === 'visual' && piece.blockIndex === null) {
        tail.push(piece)
        continue
      }
      if (piece.blockIndex === null) continue
      const existing = piecesByBlock.get(piece.blockIndex)
      if (existing === undefined) piecesByBlock.set(piece.blockIndex, [piece])
      else existing.push(piece)
    }
    // Adjacent text blocks are ONE Markdown document in the original
    // renderAssistantDisplaySequence (a bold span or a fenced code block may
    // cross a ContentBlock boundary). Merge every text piece until a real
    // Visual or a visible non-text component breaks the run; skipped
    // reasoning/tool-call blocks do not break it. The planner's blockIndex and
    // source spans stay authoritative; only the PAINT document is merged.
    let textBuffer = ''
    let textPrefix = ''
    const flushText = (): void => {
      if (textBuffer === '') return
      this.children.push(new SharedDefinitionsMarkdown({
        body: textBuffer,
        definitions: textPrefix,
        theme: options.theme,
        markdownOptions: options.markdownOptions,
      }))
      textBuffer = ''
      textPrefix = ''
    }
    const appendText = (source: string, blockIndex: number): void => {
      if (textBuffer === '') textPrefix = prefixByBlock.get(blockIndex) ?? ''
      textBuffer += source
    }
    for (const [blockIndex, block] of options.blocks.entries()) {
      if (block.type === 'text') {
        const pieces = piecesByBlock.get(blockIndex)
        if (pieces === undefined || pieces.length === 0) {
          appendText(block.text, blockIndex)
          continue
        }
        for (const piece of pieces) {
          if (piece.kind === 'text') {
            appendText(piece.source, blockIndex)
            continue
          }
          flushText()
          this.children.push(...this.visualComponents(piece, options))
        }
        continue
      }
      const component = options.nonText(block, blockIndex)
      if (component !== undefined) {
        flushText()
        this.children.push(component)
      }
    }
    flushText()
    for (const piece of tail) this.children.push(...this.visualComponents(piece, options))
  }

  private visualComponents(piece: VisualPiece, options: VisualAssistantBodyOptions): Component[] {
    const figure = new VisualFigureComponent(options.figure(piece))
    this.figureOrder.push(figure)
    return [figure]
  }

  /** The published-visual refs in their ACTUAL display order (the placement
   *  plan's figure sequence, tail included). The selection cycle consumes this
   *  order; the publication list is authorization order only. */
  visualRefs(): readonly string[] {
    return this.figureOrder.map(figure => figure.ref)
  }

  /**
   * The figure hit geometry of the LAST paint at `width` (Assistant-body row
   * coordinates), or an empty list when the body has not rendered at that
   * width. The row map and the release click both read this one projection.
   *
   * Only the STABLE layout (top/height/actions) comes from the last render:
   * each figure's live `thumbnailBody` is queried from the SAME figure object
   * now, so a SIXEL raster that committed after the render is visible without
   * another component render. Kitty keeps its render-time snapshot.
   * @param width - the content width the body was last rendered at.
   * @returns the painted figure cells.
   */
  paintedVisualHits(width: number): readonly VisualAssistantPaintedHits[] {
    const painted = this.paintedFigures
    if (painted === undefined || painted.width !== width) return []
    return painted.entries.map(entry => {
      const live = entry.figure.paintedHitMap(width)
      const thumbnailBody = live?.thumbnailBody
      return {
        ref: entry.ref,
        top: entry.top,
        height: entry.height,
        actions: entry.actions,
        ...(thumbnailBody === undefined ? {} : { thumbnailBody }),
      }
    })
  }

  invalidate(): void {
    for (const child of this.children) child.invalidate?.()
  }

  dispose(): void {
    for (const child of this.children) child.dispose?.()
  }

  render(width: number): string[] {
    const lines: string[] = []
    const metadata: RowSelectionMeta[] = []
    let hasMetadata = false
    const entries: PaintedFigureEntry[] = []
    for (const child of this.children) {
      if (child instanceof VisualFigureComponent) {
        const childLines = child.render(width)
        const painted = child.paintedHitMap(width)
        if (painted !== undefined) {
          // Snapshot ONLY the stable row layout. The pixel body is queried
          // live by `paintedVisualHits` because a SIXEL raster is committed
          // AFTER this render (the Screen materializes it).
          entries.push({
            figure: child,
            ref: child.ref,
            top: lines.length,
            height: painted.height,
            actions: painted.actions,
          })
        }
        const figureMetadata = getSelectionRowMetadata(childLines)
        if (figureMetadata !== undefined) hasMetadata = true
        for (let index = 0; index < childLines.length; index++) {
          const row = figureMetadata?.[index]
          metadata.push(
            row === undefined
              ? { kind: 'layout', spans: [], joinBefore: undefined, owner: this, row: lines.length }
              : { ...row, owner: this, row: lines.length },
          )
          lines.push(childLines[index]!)
        }
        continue
      }
      const childLines = child.render(width)
      const childMetadata = getSelectionRowMetadata(childLines)
      if (childMetadata !== undefined) hasMetadata = true
      for (let index = 0; index < childLines.length; index++) {
        const row = childMetadata?.[index]
        metadata.push(
          row === undefined
            ? { kind: 'legacy', spans: [], joinBefore: undefined, owner: this, row: lines.length }
            : { ...row, owner: this, row: lines.length },
        )
        lines.push(childLines[index]!)
      }
    }
    this.paintedFigures = { width, entries }
    if (hasMetadata) bindSelectionRowMetadata(lines, metadata)
    return lines
  }
}

/**
 * The outer frame of one visual Assistant message. The Host's existing
 * interrupted / delivered-files wrappers are plain Containers without disposal,
 * so the frame keeps the owned visual body reachable and releases its SVG
 * listener when the message component cache replaces or drops the row.
 */
export class VisualAssistantDisposalFrame implements Component {
  private readonly content: Component
  private readonly owned: Component

  constructor(content: Component, owned: Component) {
    this.content = content
    this.owned = owned
  }

  invalidate(): void {
    this.content.invalidate?.()
  }

  dispose(): void {
    this.owned.dispose?.()
  }

  render(width: number): readonly string[] {
    return this.content.render(width)
  }
}
