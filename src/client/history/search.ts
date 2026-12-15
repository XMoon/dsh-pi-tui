/**
 * Ctrl+R input-history search — the shared display Scope vocabulary.
 *
 * The accepted-history rows, requests, pages and authority live in the Remote
 * history seat contract and protocol; both the PiTui History panel and the TSP
 * History card use this same scope vocabulary for presentation only.
 *
 * @module @xmoon76/dsh-pi-tui/client/history/search
 */

/** The three scope categories (`/sessions` vocabulary). */
export type HistoryScope = 'session' | 'current' | 'all'
