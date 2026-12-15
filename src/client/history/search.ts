/**
 * Ctrl+R input-history search — shared renderer-neutral seam types and limits.
 *
 * The Daemon Client searches the Host-owned accepted-history seat through its
 * private Remote. This module owns only the shared surface contract: the scope
 * vocabulary, request/result shape and timing/result limits consumed by the
 * PiTui History panel and the TSP History card. The optional local
 * `HistorySearchSource` seam remains a narrow UI input for isolated panel
 * tests; no Client history-file search implementation lives here.
 *
 * @module @xmoon76/dsh-pi-tui/client/history/search
 */

/** The three scope categories (`/sessions` vocabulary). */
export type HistoryScope = 'session' | 'current' | 'all'

/** Search debounce for the History seat. */
export const HISTORY_SEARCH_DEBOUNCE_MS = 75

/** Row cap handed to a search source. */
export const HISTORY_SEARCH_RESULT_LIMIT = 200

/** One search invocation. */
export interface HistorySearchRequest {
  scope: HistoryScope
  /** The live working directory used by the current-directory scope. */
  cwd: string
  /** The session identity the `session` scope filters by. */
  sessionId?: string
  /** Case-insensitive literal substring filter; `''` browses every row. */
  query: string
  /** Row cap. */
  limit: number
  signal?: AbortSignal
}

/** One matched row the History surface renders. */
export interface HistorySearchResult {
  /** Stable identity for the row within its source. */
  id: string
  content: string
  /** The row's event-time directory, or `null` when unknown. */
  cwd: string | null
  /** Acceptance timestamp, or `null` for legacy rows without one. */
  ts: number | null
  sessionId?: string
  sourceFile: string
  /** The row's first content byte in its source (legacy identity field). */
  sourceByteOffset: number
}

/** One bounded search page. */
export interface HistorySearchPage {
  results: HistorySearchResult[]
  /** True when every candidate was covered — no older history remains. */
  exhausted: boolean
}

/** The optional narrow search seam consumed by the shared History surface. */
export interface HistorySearchSource {
  search(request: HistorySearchRequest): Promise<HistorySearchPage>
}
