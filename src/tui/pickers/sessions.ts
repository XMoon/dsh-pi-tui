/** Shared Session Browser display projections. */

import { sanitizedPhysicalLine } from '../presentation/lines.ts'
export {
  findSessionMatch,
  sanitizeSessionSearchInput,
  SESSION_SEARCH_QUERY_MAX_CHARS,
  sessionRowMatchesQuery,
  shortSessionId,
} from '../../domain/session/browser.ts'

/** kimicode-style workspace key: the last two path segments, or a placeholder.
 * The cwd is a Host/persistence boundary value — the group header is
 * rendered straight to the terminal, so the output is sanitized here (the
 * single group-derivation point covers the browse AND search views). */
export function workspaceKey(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return '(no workspace)'
  return sanitizeTerminalText(cwd.split('/').slice(-2).join('/'))
}

/** Compact relative age of a session ("now", "2m", "3h", "5d", "3mo", "1y"). */
export function formatSessionAge(createdAt: number, now: number = Date.now()): string {
  const diff = now - createdAt
  if (diff < 0) return 'now'
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return 'now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  return `${Math.floor(months / 12)}y`
}

/** One session as the picker renders it. */
export interface SessionPickerRow {
  /** Full session id (the picker's value). */
  id: string
  /** Host-authoritative activity/order timestamp. */
  updatedAt: number
  /** Source-specific creation hint; Remote rows may not provide it. */
  createdAt?: number
  /** Latest session title, absent until the background title read lands. */
  title?: string
  /** Absolute working directory, for the workspace group. */
  cwd?: string
  /** Effective agent preset id, when the row has been enriched. Initial
   * lightweight picker rows may omit it while projection replay is pending. */
  preset?: string
  /** The parent Session id: retained subagent ancestry, or historical
   * ordinary-fork metadata from before rc.1's independent-fork semantics. */
  parentSession?: string
  /** Subagent children carry the `sub` marker. */
  origin?: 'subagent' | 'side' | 'rewind'
  /** Whether the session is currently loaded in the session store. */
  live: boolean
}

/** Strip terminal control characters from untrusted text before it enters
 * the picker presentation. The shared presentation projection removes every
 * complete ANSI/OSC/APC sequence (including C1 8-bit forms and unterminated
 * tails), then every remaining C0 control, DEL and C1 control, and folds the
 * result onto exactly one physical row: the picker writes descriptions
 * straight to the terminal, and a terminal decoding UTF-8 interprets C1 code
 * points as control sequences, not text. Host snippets may carry persisted
 * control bytes (message/tool output) — a raw ESC/OSC would be interpreted,
 * not displayed. */
export function sanitizeTerminalText(value: string): string {
  return sanitizedPhysicalLine(value)
}

/** Project the Session Browser's persisted error onto its shared one-row
 * status/notice text. The raw-log suffix stays in diagnostics, not on screen. */
export function sessionBrowserErrorNotice(kind: 'search' | 'projection', message: string): string {
  const safe = sanitizeTerminalText(message).replace(/\s+\(raw log: .*\)$/u, '')
  const unknownEvent = /contains event type "([^"]+)"/u.exec(safe)?.[1]
  return unknownEvent === undefined
    ? `${kind === 'search' ? 'Search failed' : 'Session details unavailable'}: ${safe}`
    : `unknown event ${unknownEvent}`
}
