/**
 * Shared geometry for the Settings dual-pane specialist pages.
 *
 * The helper is pure: it derives a list width from the child body width while
 * preserving the current narrow/medium floors and the detail pane's readable
 * minimum. It also owns the readable caps for wrapped detail facts/prose.
 *
 * @module @xmoon76/dsh-pi-tui/tui/presentation/dual-pane-layout
 */

export const DUAL_PANE_GUTTER = 2
export const DETAIL_READABLE_MAX_WIDTH = 88
export const DETAIL_PROSE_MAX_WIDTH = 96

export interface ElasticDualListOptions {
  readonly minListWidth: number
  readonly maxListWidth: number
  readonly minDetailWidth: number
  readonly ratio?: number
  readonly gutter?: number
}

/**
 * Compute the Settings dual-pane list column width:
 * - keep the existing narrow/medium minimum and reserve `minDetailWidth`;
 * - widen proportionally on wide terminals up to `maxListWidth`;
 * - fall back to a safe half-width on extreme narrow synthetic widths.
 */
export function elasticDualListWidth(bodyWidth: number, options: ElasticDualListOptions): number {
  const gutter = options.gutter ?? DUAL_PANE_GUTTER
  const available = Math.max(1, bodyWidth - gutter)
  const ratio = options.ratio ?? 0.42
  const desired = Math.floor(available * ratio)
  const maxByDetail = Math.max(
    Math.min(options.minListWidth, Math.floor(available / 2)),
    available - options.minDetailWidth,
  )
  const target = Math.min(options.maxListWidth, Math.max(options.minListWidth, desired))
  return Math.max(1, Math.min(target, maxByDetail, available))
}
