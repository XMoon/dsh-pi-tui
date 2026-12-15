/**
 * Ctrl+R history search — the replaceable search-source seam (plan §10).
 *
 * Scope semantics:
 * - `'session'` — EVERY `*.jsonl` under `$DSH_HOME/user-history/` (a Session
 *   outlives the working directory it was submitted from, so its rows live in
 *   several per-cwd files). ONLY v2 rows whose `sessionId` equals
 *   `request.sessionId` are eligible. v1 rows and v2 rows without (or with a
 *   different) sessionId are EXCLUDED — never guessed: legacy data has no
 *   reliable session proof. A matching row's real directory is
 *   `record.cwd` when it validates against the file, else the SAME file's
 *   trusted proof (Rule 1/2); with no proof the row is still returned with
 *   `cwd: null` — never the request cwd, which is only the open-time
 *   directory. With `request.sessionId === undefined` nothing matches
 *   (defensive: the panel only defaults to this scope when a live session
 *   identity exists).
 * - `'current'` — ONE file: `$DSH_HOME/user-history/<md5(cwd)>.jsonl`. Every
 *   row (v1 AND v2) is displayable: legacy rows inherit `request.cwd` (the
 *   file is keyed by that cwd, so the effective cwd is known — plan §6.1).
 * - `'all'` — every `*.jsonl` under `$DSH_HOME/user-history/` (`.tmp`/`.lock`
 *   and non-JSONL names ignored; corrupt or vanished files degrade to empty —
 *   plan §11.2/§40). Files are scanned in mtime-DESC order (the most recently
 *   active workspace first — plan §7/§8); cwd is resolved per file:
 *   1. a v2 row whose cwd VALIDATES against the file (`historyFilePath(home,
 *      cwd) === file`) proves the hash, and its cwd inherits to the file's v1
 *      rows (Rule 1);
 *   2. a known-cwd map (`md5(cwd) → cwd`, fed by the session browser) recovers
 *      the hash (Rule 2);
 *   3. rows whose cwd stays unknown are EXCLUDED (Rule 3) — never a
 *      fabricated cwd, and the detail pane would otherwise lie.
 *
 * Bounded recent-first scanning (the perf contract):
 * - Every call scans at most `scanLimit` PHYSICAL lines across all files
 *   (a GLOBAL budget, never per-file), reading each file from EOF backwards
 *   through the reverse JSONL reader (history-reverse-reader.ts) — the
 *   canonical file is never read whole.
 * - The result is a {@link HistorySearchPage}: the matches NEW to this call's
 *   window, plus a {@link HistorySearchContinuation} when older history
 *   remains. A continuation resumes exactly where the call stopped (no
 *   re-scan of the covered suffix) and carries the dedupe state, so pages
 *   never duplicate rows. Reaching `scanLimit` does NOT mean exhausted.
 *   The panel currently renders only `page.results`; "Search older" is a
 *   later UI phase on this contract.
 * - Legacy cwd coverage may degrade with the window: the file proof comes
 *   from `knownCwds` (upfront) or a validating v2 row observed INSIDE the
 *   scanned window. Rows whose proof lies outside the window are omitted
 *   from `All directories` — an intentional coverage trade-off; v2 cwd hash
 *   validation itself stays strict and unchanged.
 *
 * Matching: case-insensitive literal substring over content; `''` matches
 * everything (an empty-query Ctrl+R is a recent-history browser, and may
 * stop early once this call has collected `limit` new unique results).
 *
 * Ordering: newest-first by ts; legacy (v1) rows have NO timestamp (never
 * fabricated) and sort AFTER every timed row, then by file asc + newest row
 * first within the file (deterministic — plan §7/§12).
 *
 * Dedupe: session/current → by `content`; all → by `${cwd}\0${content}` (a
 * prompt in two directories stays two rows — plan §13). The NEWEST occurrence
 * wins (compareResults is the beats predicate, applied incrementally).
 *
 * Cancellation: the search observes the AbortSignal between files, per
 * batch and inside the reader; an abort returns an empty page. The panel
 * ALSO guards by generation, so a stale response can never overwrite a
 * fresher query (plan §14).
 *
 * Future-proof: the panel consumes ONLY {@link HistorySearchSource} — a
 * SQLite/FTS backend may replace the file implementation without touching
 * the UI (plan §54).
 * @module @xmoon76/dsh-pi-tui/client/history/search
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { historyFilePath, parseHistoryRecordLine, type ParsedHistoryRecord } from './store.ts'
import { INPUT_RECALL_LIMIT } from './recall-scope.ts'
import { readJsonlReverseBatch, ReverseJsonlRevisionError, type ReverseJsonlCursor } from './reverse-reader.ts'

/** The three scope categories (`/sessions` vocabulary). */
export type HistoryScope = 'session' | 'current' | 'all'

/** Search debounce (local filesystem — plan §15: 50–100ms). */
export const HISTORY_SEARCH_DEBOUNCE_MS = 75

/** Row cap handed to the source (plan §52: 100–200 results, never 5000). */
export const HISTORY_SEARCH_RESULT_LIMIT = 200

/** Global per-call scan budget in physical JSONL lines (plan §4.2: 5000).
 * A call stops scanning once this many lines were materialized across ALL
 * files — the default window, not a permanent search boundary (a
 * continuation can keep going). */
export const HISTORY_SEARCH_SCAN_LIMIT = 5000

/** Reverse-reader chunk size in bytes (plan §5: 64KiB). */
export const HISTORY_SEARCH_READ_CHUNK_BYTES = 64 * 1024

/** One search invocation. */
export interface HistorySearchRequest {
  scope: HistoryScope
  /** The live working directory (the current/session-scope file key). */
  cwd: string
  /** The session identity the `session` scope filters by (v2 rows whose
   * `sessionId` matches). Ignored by the other scopes; `undefined` with
   * the session scope matches nothing (defensive). */
  sessionId?: string
  /** The filter; `''` matches every row (recent-history browse). */
  query: string
  /** Row cap. */
  limit: number
  signal?: AbortSignal
}

/** One matched row the panel renders. */
export interface HistorySearchResult {
  /** Stable identity (`${sourceFile}:${sourceByteOffset}` — the byte
   * offset of the row's first content byte, stable for append-only files
   * without any forward scan). */
  id: string
  content: string
  /** NULL when the row's file has no trusted cwd proof: `all`-scope rows are
   * then EXCLUDED (Rule 3), while `session`-scope rows keep the content and
   * show no directory — never the open-time request cwd. */
  cwd: string | null
  /** NULL for legacy (v1) rows — never fabricated. */
  ts: number | null
  sessionId?: string
  sourceFile: string
  /** The row's first content byte in the file (the reverse reader's
   * identity — no forward scan is ever needed for it). */
  sourceByteOffset: number
}

/** One bounded search page: the matches NEW to this call's window, plus the
 * resume state when older history remains. */
export interface HistorySearchPage {
  /** The matches found in this call's window that were not already in the
   * dedupe state, sorted by {@link compareResults} and sliced to the
   * request limit. */
  results: HistorySearchResult[]
  /** Present iff `exhausted` is false: pass it back to `search()` to
   * continue into older history without re-scanning the covered suffix. */
  continuation?: HistorySearchContinuation
  /** True when every candidate file was scanned to EOF — no older history
   * remains. Reaching the scan budget is NOT exhausted. */
  exhausted: boolean
}

/** The opaque resume state of a bounded search. Owned by the source: the
 * caller stores it and hands it back verbatim. */
export interface HistorySearchContinuation {
  /** The request context this continuation belongs to (a mismatched
   * continuation is a typed error, never silently reused). */
  readonly scope: HistoryScope
  readonly cwd: string
  /** The session identity the continuation's `session` scope filters by
   * (a session-A continuation reused under session B is a typed error —
   * the dedupe state and scan position were built for session A). */
  readonly sessionId?: string
  readonly query: string
  readonly limit: number
  /** The files not yet fully scanned, in scan order (the first one is the
   * partially-scanned current file; fully-scanned files are never kept). */
  readonly files: readonly HistoryFileCandidate[]
  /** The reverse-reader cursor for the first file, when it was partially
   * scanned (undefined when the next file starts fresh). */
  readonly cursor: ReverseJsonlCursor | undefined
  /** The dedupe state accumulated so far (key → newest occurrence). */
  readonly seen: ReadonlyMap<string, HistorySearchResult>
  /** The current file's cwd proof (Rule 1/2), carried so a proof formed in
   * an earlier page still applies to older rows of the same file. */
  readonly fileProof: string | null
  /** The current file's rows held pending (all scope, unresolved cwd),
   * carried so a proof found on a LATER page still recovers them. */
  readonly pending: readonly HistorySearchPendingRow[]
  /** Matches found in the covered window beyond the page's result limit —
   * the next page reports them before scanning further, so no match is
   * ever lost across pages. */
  readonly overflow: readonly HistorySearchResult[]
}

/** One all-scope row held pending while its file's cwd proof is unknown. */
export interface HistorySearchPendingRow {
  record: ParsedHistoryRecord
  byteStart: number
}

/** The search seam the panel consumes. */
export interface HistorySearchSource {
  search(
    request: HistorySearchRequest,
    continuation?: HistorySearchContinuation,
  ): Promise<HistorySearchPage>
}

/** The cold-session recall seed: the same Client-local history files, filtered
 *  to ONE session, with NO content dedupe and NO cwd metadata. */
export interface SessionRecallSeed {
  /** Newest-first by stored ts; source rows are NOT content-deduped. */
  readonly entries: readonly string[]
  /** Same length, positionally aligned; undefined for old v2 records. */
  readonly writeIds: readonly (string | undefined)[]
}

/** The narrow cold-read capability the Session presentation consumes. */
export interface SessionRecallReader {
  /** Read this Session's recall rows across every Client history file. */
  readSessionRecall(sessionId: string, signal?: AbortSignal): Promise<SessionRecallSeed>
}

/** A cold session-recall read diagnostic (per-file failures are isolated; a
 *  global enumeration failure is reported and thrown). */
export interface HistorySourceDiagnostic {
  readonly kind: 'session-recall-partial-file' | 'session-recall-global-failure'
  readonly file?: string
  readonly error: string
}

/** Thrown when the history directory itself cannot be enumerated: the caller
 *  must fall back to the current cwd file instead of treating it as empty. */
export class HistorySessionRecallReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HistorySessionRecallReadError'
  }
}

/** One candidate history file with its stat metadata (mtime drives the
 * scan order; the final result order never uses it). */
export interface HistoryFileCandidate {
  path: string
  mtimeMs: number
  size: number
}

/** Per-call work accounting (test-only instrumentation — proves the scan
 * is bounded without wall-clock benchmarks). */
export interface HistorySearchDebugStats {
  /** Files whose content scan was entered. */
  filesVisited: number
  /** Physical JSONL lines materialized (blank/corrupt/valid alike). */
  physicalLinesScanned: number
  /** Bytes actually read from disk. */
  bytesRead: number
}

/** Thrown when a continuation is reused with a different request context —
 * the dedupe state and scan position would silently produce wrong results. */
export class HistorySearchContinuationError extends Error {
  constructor() {
    super('history search continuation does not match the request (scope/cwd/sessionId/query/limit)')
    this.name = 'HistorySearchContinuationError'
  }
}

/** Thrown when a file SHRANK or was rewritten under a continuation cursor —
 * the byte positions can no longer be trusted. This is NOT a per-file skip:
 * silently reporting exhausted would drop the remaining rows. The caller
 * must start a fresh search. (Append-only growth is tolerated and never
 * throws — the continuation continues by its old snapshot boundary.) */
export class HistorySearchContinuationStaleError extends Error {
  constructor() {
    super('history search continuation is stale (a file changed under its cursor); start a fresh search')
    this.name = 'HistorySearchContinuationStaleError'
  }
}

/** Constructor options for the file-backed source. */
export interface FileHistorySearchSourceOptions {
  /** `$DSH_HOME`. */
  dshHome: string
  /**
   * Rule 2 legacy recovery: `md5(cwd) → cwd` for cwds known elsewhere.
   * May be a RESOLVER — the all-scope search calls it on EVERY search, so
   * cwds learned after construction (a session created/switched later) are
   * immediately recoverable, never a startup snapshot.
   */
  knownCwds?: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string>)
  /** Bounded concurrency for the all-scope STAT phase (plan §12: 8/16;
   * default 8). The content scan itself is SERIAL — recent-first with one
   * global budget, so concurrency can never overscan it. */
  concurrency?: number
  /** Global per-call scan budget in physical lines (default
   * {@link HISTORY_SEARCH_SCAN_LIMIT}). */
  scanLimit?: number
  /** Reverse-reader chunk size in bytes (default
   * {@link HISTORY_SEARCH_READ_CHUNK_BYTES}). */
  readChunkBytes?: number
  /** Optional mutable stats sink, reset and filled on every search call
   * (test-only instrumentation). */
  stats?: HistorySearchDebugStats
  /** Optional cold-read diagnostics: a per-file failure is isolated but
   * recorded, a global enumeration failure is recorded and thrown. */
  diagnostics?: (event: HistorySourceDiagnostic) => void
}

/**
 * The default search source over the canonical JSONL store
 * (`$DSH_HOME/user-history/<md5(cwd)>.jsonl`, history.ts layout).
 */
export class FileHistorySearchSource implements HistorySearchSource, SessionRecallReader {
  private readonly dshHome: string
  private readonly knownCwds: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string>)
  private readonly concurrency: number
  private readonly scanLimit: number
  private readonly readChunkBytes: number
  private readonly stats: HistorySearchDebugStats | undefined
  private readonly diagnostics: ((event: HistorySourceDiagnostic) => void) | undefined

  constructor(options: FileHistorySearchSourceOptions) {
    this.dshHome = options.dshHome
    this.knownCwds = options.knownCwds ?? new Map<string, string>()
    this.concurrency = Math.max(1, options.concurrency ?? 8)
    this.scanLimit = Math.max(1, options.scanLimit ?? HISTORY_SEARCH_SCAN_LIMIT)
    this.readChunkBytes = Math.max(1, options.readChunkBytes ?? HISTORY_SEARCH_READ_CHUNK_BYTES)
    this.stats = options.stats
    this.diagnostics = options.diagnostics
  }

  async search(
    request: HistorySearchRequest,
    continuation?: HistorySearchContinuation,
  ): Promise<HistorySearchPage> {
    if (continuation !== undefined) this.validateContinuation(request, continuation)
    const scope = request.scope
    const files = continuation !== undefined
      ? [...continuation.files]
      : scope === 'current'
        // The current-scope file is known by path; its stat happens inside
        // the reader (mtime/size are only used for multi-file ordering).
        ? [{ path: historyFilePath(this.dshHome, request.cwd), mtimeMs: 0, size: 0 }]
        // The session scope scans EVERY history file: one Session can span
        // several working directories and therefore several JSONL files.
        : await this.listAllFiles()
    const stats = this.stats
    if (stats !== undefined) {
      stats.filesVisited = 0
      stats.physicalLinesScanned = 0
      stats.bytesRead = 0
    }
    // The dedupe state: restored from the continuation (so pages never
    // duplicate rows) or fresh. `newKeys` tracks the keys added by THIS
    // call; `carriedOverflow` are the matches a previous page sliced away
    // — this page reports them before its own new matches, so no match is
    // ever lost across pages.
    const map = continuation !== undefined
      ? new Map(continuation.seen)
      : new Map<string, HistorySearchResult>()
    // Keys added OR replaced by this call (a Set: a key replaced several
    // times within one call is reported once, with its current value).
    const newKeys = new Set<string>()
    const carriedOverflow = continuation?.overflow ?? []
    let cursor: ReverseJsonlCursor | undefined = continuation?.cursor
    // The revision check applies only when the cursor crosses a SEARCH
    // boundary (a continuation from an earlier call). Intra-search batches
    // share the first batch's snapshot: a concurrent append between them
    // must not abort the scan (the plan's snapshot contract — the scan
    // only moves backwards from the snapshot size).
    let verifyRevision = continuation !== undefined
    let scanned = 0
    let fileIndex = 0
    // Per-file cwd state, restored from the continuation for the partially
    // scanned file: the proof may have formed in an earlier page, and rows
    // held pending must survive until the proof forms or the file ends.
    let pending: HistorySearchPendingRow[] = continuation !== undefined ? [...continuation.pending] : []
    let fileProof: string | null = continuation !== undefined
      ? continuation.fileProof
      : scope === 'all' || scope === 'session' ? this.knownCwdFor(files[0]?.path ?? '') : null
    if (continuation !== undefined && scope === 'all' && fileProof === null) {
      // The knownCwds resolver is read on EVERY search (never a startup
      // snapshot): a cwd learned between pages must apply to the first
      // continuation file immediately — whether it holds pending rows from
      // an earlier page (flush them with the fresh proof) or is a fresh
      // file the previous page finished at the budget boundary (its rows
      // need the proof from the very first line).
      const first = files[0]
      if (first !== undefined) {
        const known = this.knownCwdFor(first.path)
        if (known !== null) {
          fileProof = known
          if (pending.length > 0) {
            for (const held of pending) {
              if (!matchesQuery(held.record.content, request.query)) continue
              this.mergeResult(map, newKeys, this.buildResult(first.path, held.record, fileProof, held.byteStart), scope)
            }
            pending = []
          }
        }
      }
    }
    outer:
    while (fileIndex < files.length) {
      if (request.signal?.aborted) return emptyPage()
      // Empty-query early exit: this call already has enough reportable
      // results (carried overflow + new keys — per call, so a continuation
      // page never stalls on the already-full dedupe state).
      if (request.query === '' && carriedOverflow.length + newKeys.size >= request.limit) break
      const file = files[fileIndex]!
      if (fileIndex > 0) {
        // A fresh file: reset the per-file cwd state.
        pending = []
        fileProof = scope === 'all' || scope === 'session' ? this.knownCwdFor(file.path) : null
      }
      if (stats !== undefined) stats.filesVisited += 1
      // All-scope rows whose cwd is not yet provable are held pending:
      // the proof may form later in the window (Rule 1), and only rows
      // still unresolved at the file's end are excluded (Rule 3).
      let fileDone = false
      try {
        for (;;) {
          if (request.signal?.aborted) return emptyPage()
          const remaining = this.scanLimit - scanned
          if (remaining <= 0) break
          const batch = await readJsonlReverseBatch(file.path, {
            cursor,
            maxRows: Math.min(128, remaining),
            chunkBytes: this.readChunkBytes,
            signal: request.signal,
            verifyRevision,
          })
          verifyRevision = false
          if (stats !== undefined) {
            stats.bytesRead += batch.bytesRead
            stats.physicalLinesScanned += batch.lines.length
          }
          for (const line of batch.lines) {
            // A physical line consumes the budget BEFORE parsing — blank
            // and corrupt lines can never cause unbounded scanning.
            scanned += 1
            const record = parseHistoryRecordLine(line.text)
            if (record === null) continue
            fileProof = this.consumeRecord(
              request, file.path, record, line.byteStart, fileProof, pending, map, newKeys,
            )
          }
          if (batch.eof) {
            cursor = undefined
            fileDone = true
            break
          }
          cursor = batch.nextCursor
          if (request.query === '' && carriedOverflow.length + newKeys.size >= request.limit) break outer
        }
      } catch (error) {
        if (isAbortError(error)) return emptyPage()
        if (error instanceof ReverseJsonlRevisionError) {
          // A file shrank or was rewritten under a continuation cursor:
          // the byte positions are gone. This is NOT a per-file skip —
          // treating it as fileDone would silently report exhausted and
          // drop the remaining rows. The caller must start a fresh search.
          throw new HistorySearchContinuationStaleError()
        }
        // Any other per-file failure (vanished file, read error) skips the
        // rest of this file; rows already collected stay.
        cursor = undefined
        fileDone = true
      }
      if (fileDone) {
        // The file is fully scanned (or skipped): the continuation must
        // not include it — a fresh scan would re-read it from EOF.
        fileIndex += 1
        pending = []
        fileProof = null
        if (scanned >= this.scanLimit) break
        continue
      }
      if (scanned >= this.scanLimit) break
      fileIndex += 1
    }
    if (request.signal?.aborted) return emptyPage()
    // The page reports the carried overflow plus this call's new matches,
    // sorted and sliced to the limit; the tail becomes the next page's
    // overflow (drained by ts, so "Search older" never skips a match).
    // The combined set is deduped by key (newest wins): a key replaced by
    // a newer occurrence found on this page is reported with the NEW
    // value, and a superseded occurrence carried in the overflow is
    // dropped — the merged pages, re-deduped, equal the full-scan result.
    const combined = [...carriedOverflow, ...[...newKeys].map(key => map.get(key)!)]
      .sort(compareResults)
    const deduped: HistorySearchResult[] = []
    const combinedKeys = new Set<string>()
    for (const row of combined) {
      const key = dedupeKey(scope, row)
      if (combinedKeys.has(key)) continue
      combinedKeys.add(key)
      deduped.push(row)
    }
    const results = deduped.slice(0, request.limit)
    const overflow = deduped.slice(request.limit)
    const exhausted = fileIndex >= files.length && overflow.length === 0
    return {
      results,
      continuation: exhausted ? undefined : {
        scope: request.scope,
        cwd: request.cwd,
        sessionId: request.sessionId,
        query: request.query,
        limit: request.limit,
        files: files.slice(fileIndex),
        cursor,
        seen: map,
        fileProof,
        pending,
        overflow,
      },
      exhausted,
    }
  }

  /**
   * Read ONE Session's editor-recall seed from every Client history file.
   *
   * This is the COLD HYDRATION reader — not `search()`:
   * - no content dedupe (the editor kernel owns its adjacent-duplicate rule);
   * - no `HISTORY_SEARCH_SCAN_LIMIT` (a search window is not a recall window):
   *   every file is scanned to EOF so the globally newest 100 rows are correct,
   *   in bounded reverse-reader batches and with only the top 100 rows kept;
   * - only valid v2 rows whose `sessionId` matches exactly; v1/sessionless/
   *   other-session/corrupt rows never participate.
   *
   * Ordering is the history order: ts DESC (`ts === null` last), sourceFile
   * ASC, byteOffset DESC. `writeIds` stay positionally aligned with `entries`.
   * A per-file read failure is isolated and reported; a global enumeration
   * failure is reported and thrown so the caller can fall back instead of
   * presenting an empty history as success. A missing history directory is
   * legitimately empty.
   */
  async readSessionRecall(sessionId: string, signal?: AbortSignal): Promise<SessionRecallSeed> {
    if (signal?.aborted) throw abortError()
    const files = await this.listAllFilesForRecall(signal)
    const top: RecallCandidate[] = []
    const consider = (candidate: RecallCandidate): void => {
      // Binary insert into the bounded newest-first set: the first position
      // whose row the candidate BEATS; anything at/after the 100th row is
      // outside the recall window.
      let low = 0
      let high = top.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (compareRecallCandidates(candidate, top[middle]!) < 0) high = middle
        else low = middle + 1
      }
      if (low >= INPUT_RECALL_LIMIT) return
      top.splice(low, 0, candidate)
      if (top.length > INPUT_RECALL_LIMIT) top.pop()
    }
    for (const file of files) {
      if (signal?.aborted) throw abortError()
      let cursor: ReverseJsonlCursor | undefined
      let verifyRevision = false
      try {
        for (;;) {
          if (signal?.aborted) throw abortError()
          const batch = await readJsonlReverseBatch(file.path, {
            cursor,
            maxRows: 128,
            chunkBytes: this.readChunkBytes,
            signal,
            verifyRevision,
          })
          verifyRevision = false
          for (const line of batch.lines) {
            const record = parseHistoryRecordLine(line.text)
            if (record === null || record.version !== 2 || record.sessionId !== sessionId) continue
            consider({ record, file: file.path, byteStart: line.byteStart })
          }
          if (batch.eof) break
          cursor = batch.nextCursor
        }
      } catch (error) {
        if (isAbortError(error)) throw error
        // Per-file isolation: keep the rows already collected, record the
        // partial read, continue with the remaining files.
        this.diagnose({
          kind: 'session-recall-partial-file',
          file: file.path,
          error: describeError(error),
        })
      }
    }
    if (signal?.aborted) throw abortError()
    return {
      entries: top.map(candidate => candidate.record.content),
      writeIds: top.map(candidate => candidate.record.writeId),
    }
  }

  private diagnose(event: HistorySourceDiagnostic): void {
    this.diagnostics?.(event)
  }

  /** Enumerate the cold-recall candidate files: a missing history directory is
   *  legitimately empty; any other enumeration failure is reported and thrown
   *  (never disguised as "no history"). A vanished individual file is a
   *  recorded partial read, not a global failure. */
  private async listAllFilesForRecall(signal?: AbortSignal): Promise<HistoryFileCandidate[]> {
    if (signal?.aborted) throw abortError()
    let names: string[]
    try {
      names = await readdir(join(this.dshHome, 'user-history'))
    } catch (error) {
      if (isNotFoundError(error)) return []
      this.diagnose({ kind: 'session-recall-global-failure', error: describeError(error) })
      throw new HistorySessionRecallReadError(
        `cannot enumerate the client history directory: ${describeError(error)}`,
      )
    }
    const candidates = names
      .filter(name => name.endsWith('.jsonl') && !name.endsWith('.tmp') && !name.endsWith('.lock'))
      .map(name => join(this.dshHome, 'user-history', name))
    const stats = await mapBounded(candidates, this.concurrency, async (path) => {
      if (signal?.aborted) throw abortError()
      try {
        const info = await stat(path)
        if (!info.isFile()) throw new Error('history entry is not a regular file')
        return { path, mtimeMs: info.mtimeMs, size: info.size }
      } catch (error) {
        this.diagnose({ kind: 'session-recall-partial-file', file: path, error: describeError(error) })
        return null
      }
    })
    return stats
      .filter((candidate): candidate is HistoryFileCandidate => candidate !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
  }

  /** Every candidate file in the `all` scope, stat'd with bounded
   * concurrency and ordered mtime DESC (most recently active first), then
   * path ASC as the deterministic tie-breaker. A file that fails to stat
   * (vanished) is dropped. */
  private async listAllFiles(): Promise<HistoryFileCandidate[]> {
    try {
      const names = await readdir(join(this.dshHome, 'user-history'))
      const candidates = names
        .filter(name => name.endsWith('.jsonl') && !name.endsWith('.tmp') && !name.endsWith('.lock'))
        .map(name => join(this.dshHome, 'user-history', name))
      const stats = await mapBounded(candidates, this.concurrency, async (path) => {
        try {
          const info = await stat(path)
          if (!info.isFile()) return null
          return { path, mtimeMs: info.mtimeMs, size: info.size }
        } catch {
          return null
        }
      })
      return stats
        .filter((candidate): candidate is HistoryFileCandidate => candidate !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
    } catch {
      return []
    }
  }

  /** Rule 2 cwd proof from the known-cwd map, validated against the file
   * (a stale map entry never fabricates a cwd). */
  private knownCwdFor(file: string): string | null {
    const hash = file.slice(file.lastIndexOf('/') + 1).replace(/\.jsonl$/, '')
    const known = typeof this.knownCwds === 'function' ? this.knownCwds() : this.knownCwds
    const fromKnown = known.get(hash)
    if (fromKnown !== undefined && historyFilePath(this.dshHome, fromKnown) === file) return fromKnown
    return null
  }

  /** Route ONE parsed row into the result state and return the (possibly
   * updated) file proof.
   *
   * File proof (Rules 1/2) is the SAME for every multi-file scope: a v2 row
   * whose `cwd` validates against the file it lives in proves the file's hash,
   * and the known-cwd map recovers a legacy-only file. The proof is
   * file-scoped, so a row of ANOTHER Session may prove the file even though it
   * can never enter the session results.
   *
   * Session scope: ONLY v2 rows whose `sessionId` matches the request are
   * eligible — v1 rows and v2 rows without (or with a different) sessionId
   * are excluded, never guessed (legacy data has no reliable session
   * proof). A matching row's real directory is its own validating `cwd`,
   * else the SAME file's trusted proof, else `null` (the content stays
   * searchable; the open-time request cwd is never presented as the row's
   * directory). A session row is never held pending for a later proof — the
   * all-scope legacy recovery is deliberately not extended here.
   *
   * All scope: untrusted metadata degrades to the file-level proof; a row
   * whose file is still unresolved is held pending — excluded only when the
   * file ends without a proof (Rule 3). Current scope: every row belongs to
   * the request cwd's own file, so it inherits `request.cwd`. */
  private consumeRecord(
    request: HistorySearchRequest,
    file: string,
    record: ParsedHistoryRecord,
    byteStart: number,
    fileProof: string | null,
    pending: HistorySearchPendingRow[],
    map: Map<string, HistorySearchResult>,
    newKeys: Set<string>,
  ): string | null {
    // Rule 1: a v2 row validates its file's hash. This proof is file-scoped
    // and serves BOTH multi-file scopes; it says nothing about which Session
    // the row belongs to.
    const validatesFile = record.version === 2 && record.cwd !== null
      && historyFilePath(this.dshHome, record.cwd) === file
    if (validatesFile && (request.scope === 'all' || request.scope === 'session') && fileProof === null) {
      fileProof = record.cwd
      if (request.scope === 'all') {
        // The proof forms NOW: flush the pending rows with it.
        for (const held of pending) {
          if (!matchesQuery(held.record.content, request.query)) continue
          this.mergeResult(map, newKeys, this.buildResult(file, held.record, fileProof, held.byteStart), request.scope)
        }
        pending.length = 0
      }
    }
    if (request.scope === 'session') {
      if (request.sessionId === undefined) return fileProof
      if (record.version !== 2 || record.sessionId !== request.sessionId) return fileProof
      if (!matchesQuery(record.content, request.query)) return fileProof
      const cwd = validatesFile ? record.cwd : fileProof
      this.mergeResult(map, newKeys, this.buildResult(file, record, cwd, byteStart), request.scope)
      return fileProof
    }
    if (validatesFile) {
      if (!matchesQuery(record.content, request.query)) return fileProof
      this.mergeResult(map, newKeys, this.buildResult(file, record, record.cwd, byteStart), request.scope)
      return fileProof
    }
    if (request.scope === 'current') {
      if (!matchesQuery(record.content, request.query)) return fileProof
      this.mergeResult(map, newKeys, this.buildResult(file, record, request.cwd, byteStart), request.scope)
      return fileProof
    }
    // All scope: v1 or an untrusted v2 cwd.
    if (fileProof !== null) {
      if (!matchesQuery(record.content, request.query)) return fileProof
      this.mergeResult(map, newKeys, this.buildResult(file, record, fileProof, byteStart), request.scope)
      return fileProof
    }
    pending.push({ record, byteStart })
    return fileProof
  }

  private buildResult(file: string, record: ParsedHistoryRecord, cwd: string | null, byteStart: number): HistorySearchResult {
    const result: HistorySearchResult = {
      id: `${file}:${byteStart}`,
      content: record.content,
      cwd,
      ts: record.ts,
      sourceFile: file,
      sourceByteOffset: byteStart,
    }
    if (record.sessionId !== undefined) result.sessionId = record.sessionId
    return result
  }

  /** Incremental dedupe: keep the NEWEST occurrence per key (compareResults
   * is the beats predicate — the same winner the final sort would pick).
   * A key is reported when it first enters the map AND when a later page
   * finds a newer occurrence (the replacement is re-reported with its new
   * value, so the merged pages, re-deduped, equal the full-scan result). */
  private mergeResult(
    map: Map<string, HistorySearchResult>,
    newKeys: Set<string>,
    result: HistorySearchResult,
    scope: HistoryScope,
  ): void {
    const key = dedupeKey(scope, result)
    const existing = map.get(key)
    if (existing === undefined) {
      map.set(key, result)
      newKeys.add(key)
    } else if (compareResults(result, existing) < 0) {
      map.set(key, result)
      newKeys.add(key)
    }
  }

  /** A continuation belongs to exactly one request context: reusing it
   * with a different scope/cwd/sessionId/query/limit would silently produce
   * wrong results (the dedupe state and scan position were built for the
   * old context). */
  private validateContinuation(request: HistorySearchRequest, continuation: HistorySearchContinuation): void {
    if (continuation.scope !== request.scope
      || continuation.cwd !== request.cwd
      || continuation.sessionId !== request.sessionId
      || continuation.query !== request.query
      || continuation.limit !== request.limit) {
      throw new HistorySearchContinuationError()
    }
  }
}

/** One candidate of the cold session-recall read. */
interface RecallCandidate {
  readonly record: ParsedHistoryRecord
  readonly file: string
  readonly byteStart: number
}

/** The session-recall order: ts DESC (unknown ts last), file ASC, byte
 *  offset DESC — the same history order as the Ctrl+R result comparison. */
function compareRecallCandidates(left: RecallCandidate, right: RecallCandidate): number {
  const byTs = compareTimestamps(left.record.ts, right.record.ts)
  if (byTs !== 0) return byTs
  const byFile = left.file.localeCompare(right.file)
  if (byFile !== 0) return byFile
  return right.byteStart - left.byteStart
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** Case-insensitive literal substring (`''` matches everything). */
function matchesQuery(content: string, query: string): boolean {
  if (query === '') return true
  return content.toLowerCase().includes(query.toLowerCase())
}

/** The dedupe key: the session/current scopes dedupe by content (one row
 * per prompt — the newest wins); the all scope keys by (cwd, content) so a
 * prompt in two directories stays two rows. */
function dedupeKey(scope: HistoryScope, result: HistorySearchResult): string {
  return scope === 'all' ? `${result.cwd ?? ''}\0${result.content}` : result.content
}

/** Newest-first by ts (legacy rows — ts NULL — sort after every timed row),
 * then file ASC, then newest row first within the file (deterministic). */
function compareResults(left: HistorySearchResult, right: HistorySearchResult): number {
  const byTs = compareTimestamps(left.ts, right.ts)
  if (byTs !== 0) return byTs
  const byFile = left.sourceFile.localeCompare(right.sourceFile)
  if (byFile !== 0) return byFile
  return right.sourceByteOffset - left.sourceByteOffset
}

/** Total timestamp order: a real finite `ts` (including negative epochs)
 *  always sorts before an unknown one; unknown timestamps tie with each
 *  other. `ts ?? -1` would misplace a legitimate `ts < -1` after NULL. */
function compareTimestamps(left: number | null, right: number | null): number {
  if (left === null && right === null) return 0
  if (left === null) return 1
  if (right === null) return -1
  return right - left
}

/** The abort contract: an aborted search resolves an empty page (the panel
 * drops it by generation anyway). */
function emptyPage(): HistorySearchPage {
  return { results: [], exhausted: false }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** Run `fn` over `items` with at most `concurrency` calls in flight,
 * preserving the input order of the results. */
async function mapBounded<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!)
    }
  })
  await Promise.all(workers)
  return results
}
