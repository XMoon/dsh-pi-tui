/**
 * Shared elapsed-duration formatting for Task Center / Session Hub rows.
 *
 * @module @xmoon76/dsh-pi-tui/tui/presentation/format-elapsed
 */

/** Render elapsed seconds as `2s`, `1m5s`, or `1h2m`. */
export function formatElapsed(elapsed: number | undefined): string {
  if (elapsed === undefined || !Number.isFinite(elapsed)) return ''
  const total = Math.max(0, Math.floor(elapsed))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  if (hours > 0) return `${hours}h${minutes}m`
  if (minutes > 0) return `${minutes}m${seconds}s`
  return `${seconds}s`
}
