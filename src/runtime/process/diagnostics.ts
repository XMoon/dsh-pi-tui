/**
 * Structured process diagnostics for the TUI.
 *
 * The TUI cannot rely on `ctx.logger` for human-visible troubleshooting:
 * no dsh server-side package registers a logger exporter, so those lines
 * only fill cordis's in-memory buffer. This module owns a dedicated
 * diagnostics channel instead — one line per event, written to a role-scoped
 * log file (info by default) and, while the process has not established a
 * protected interactive terminal scope, to stderr (warn/error by default,
 * matching the legacy `[tui]` fd-2 lines).
 *
 * Configuration (env):
 * - `DSH_PI_TUI_LOG` — exact log file path, or `off`/empty to disable the
 *   ordinary file sink. Unset uses the role default:
 *   `$DSH_HOME/logs/pi-tui-runtime/<direct|client|host>/runtime-<pid>.log`.
 * - `DSH_PI_TUI_LOG_LEVEL` — one of debug/info/warn/error (default `info`).
 *
 * The file sink is LAZY: constructing a channel never creates a directory or
 * file; the first record that passes the file threshold opens it in append
 * mode (`0o600` for the role default, the platform default for an explicit
 * path). A failed open or write terminates that sink for the rest of the channel.
 *
 * Interactive terminal protection: `acquireDiagnosticScope()` claims the ONE
 * process-level scope (shared across HMR module generations through a
 * `Symbol.for` slot). While the real fd 2 is a TTY, the scope owns the
 * console.warn/error interception: diagnostics are appended to the scope's
 * role file instead of corrupting the renderer/editor-owned terminal. Records
 * that cannot be persisted (log off, level filtered, IO failure, disposed
 * sink) are retained in ONE bounded pending buffer and written once the last
 * real owner releases the terminal. When fd 2 is legitimately redirected the
 * scope does not intercept anything.
 *
 * Writes are best-effort and never throw; a failed file open/write disables
 * the sink and reports one sanitized sink-loss record with its errno code.
 * @module @xmoon76/dsh-pi-tui/runtime/process/diagnostics
 */

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isatty } from 'node:tty'
import { formatWithOptions } from 'node:util'
import { copySafe } from '../../domain/terminal/copy-safe.ts'
import { safeErrorMessage } from './errors.ts'

/** Diagnostic severity, ascending. */
export type DiagLevel = 'debug' | 'info' | 'warn' | 'error'

/** The process role that owns the ordinary runtime log directory. */
export type DiagRole = 'direct' | 'client' | 'host'

const LEVEL_RANK: Record<DiagLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }

/** One line sink. Implementations must never throw. */
export interface DiagSink {
  write(line: string): void
}

export interface DiagOptions {
  /** Threshold for the file sink; lines below it are dropped. Default `info`. */
  fileLevel?: DiagLevel
  /** Threshold for the stderr sink; `off` disables it. Default `warn`. */
  stderrLevel?: DiagLevel | 'off'
  /**
   * Log file path. `undefined` means "no file was configured" (a protected
   * scope may lend its role writer); `null` explicitly disables the file and
   * forbids borrowing. Absent behaves like `undefined`.
   */
  filePath?: string | null
  /** Creation mode for a new role-default file (`0o600`); explicit paths keep
   *  the platform default open semantics. */
  fileMode?: number
  /** Extra sinks (tests). */
  sinks?: DiagSink[]
  /** Injectable clock. */
  now?: () => Date
}

export interface Diag {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>, terminal?: boolean): void
  /** Release the file handle, if one is open. */
  dispose(): void
}

/** `2026-08-15T10:00:00.000+08:00` — local wall time with the zone offset. */
function formatDiagTime(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const offset = `${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `.${pad(date.getMilliseconds(), 3)}${offset}`
}

/** Render a single field value for the `k=v` line format. */
function formatField(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    // The JSON path failed (e.g. a circular object); the fallback must
    // never throw either (a hostile toString/toPrimitive yields a fixed
    // placeholder) — "writes are best-effort and never throw" holds.
    return safeErrorMessage(value)
  }
}

/** The dsh home directory (`$DSH_HOME`, defaulting to `~/.dsh`). */
export function dshHome(env: NodeJS.ProcessEnv): string {
  const explicit = env.DSH_HOME
  if (explicit !== undefined && explicit !== '') return explicit
  return join(homedir(), '.dsh')
}

/** Resolve the configured log target, if the ordinary file is enabled. */
function diagLogTarget(env: NodeJS.ProcessEnv, role: DiagRole): { readonly path: string, readonly isDefault: boolean } | undefined {
  const configured = env.DSH_PI_TUI_LOG
  if (configured === 'off' || configured === '') return undefined
  if (configured !== undefined) return { path: configured, isDefault: false }
  return {
    path: join(dshHome(env), 'logs', 'pi-tui-runtime', role, `runtime-${process.pid}.log`),
    isDefault: true,
  }
}

/** Resolve the effective file level from `DSH_PI_TUI_LOG_LEVEL`. */
function diagLevelFromEnv(env: NodeJS.ProcessEnv): DiagLevel {
  const configured = env.DSH_PI_TUI_LOG_LEVEL
  if (configured === 'debug' || configured === 'info' || configured === 'warn' || configured === 'error') return configured
  return 'info'
}

/** Create the diagnostics channel from the process environment for one role. */
export function diagFromEnv(env: NodeJS.ProcessEnv, role: DiagRole): Diag {
  const target = diagLogTarget(env, role)
  return createDiag({
    fileLevel: diagLevelFromEnv(env),
    // `null` is explicit-off (never borrow another writer); a missing target
    // is the same observable behavior for this channel but keeps the
    // distinction for a future caller.
    filePath: target?.path ?? null,
    ...(target?.isDefault === true ? { fileMode: 0o600 } : {}),
  })
}

type FileSinkWriteResult =
  | { readonly outcome: 'written' }
  | { readonly outcome: 'unavailable' }
  | { readonly outcome: 'failed'; readonly code: string }

/** One lazy append file. Never throws; failures are terminal for the sink. */
interface FileSink {
  write(line: string): FileSinkWriteResult
  close(): void
}

function errnoCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/u.test(code) ? code : 'UNKNOWN'
}

function createFileSink(path: string, fileMode: number | undefined): FileSink {
  let handle: number | undefined
  let terminal = false
  return {
    write(line: string): FileSinkWriteResult {
      if (terminal) return { outcome: 'unavailable' }
      if (handle === undefined) {
        try {
          mkdirSync(dirname(path), { recursive: true })
          handle = openSync(path, 'a', fileMode)
        } catch (error) {
          // Disable the sink without retrying; the owner reports one loss
          // record carrying only the sanitized errno code.
          terminal = true
          return { outcome: 'failed', code: errnoCode(error) }
        }
      }
      try {
        const bytes = Buffer.byteLength(line, 'utf8')
        const written = writeSync(handle, line)
        if (written !== bytes) throw new Error('short diagnostics write')
        return { outcome: 'written' }
      } catch (error) {
        try {
          closeSync(handle)
        } catch {
          // Nothing left to close.
        }
        handle = undefined
        terminal = true
        return { outcome: 'failed', code: errnoCode(error) }
      }
    },
    close(): void {
      terminal = true
      if (handle === undefined) return
      try {
        closeSync(handle)
      } catch {
        // A closed descriptor is not a failure.
      }
      handle = undefined
    },
  }
}

// ── Protected interactive terminal scope ──────────────────────────────────

/** Process-wide scope slot. A `Symbol.for` key survives ESM cache eviction
 *  (HMR): a new module generation must observe the SAME terminal ownership,
 *  not install a second console owner. */
const SCOPE_KEY = Symbol.for('@xmoon76/dsh-pi-tui/runtime-diagnostic-scope')

/** Pending budget: process-wide, shared by diagnostics and human/fatal lines. */
const PENDING_TOTAL_BYTES = 64 * 1024
const PENDING_RECORD_BYTES = 4 * 1024
/** Ordinary/profile records may use at most this much of the shared buffer;
 *  the remainder is reserved for necessary human/fatal lines. */
const PENDING_NORMAL_BYTES = 48 * 1024

const TRUNCATION_MARK = ' [truncated]'

interface PendingEntry {
  readonly fd: 1 | 2
  readonly text: string
}

interface DiagnosticScope {
  role: DiagRole
  refs: number
  abandoned: boolean
  /** The configured ordinary-file threshold, resolved once at acquisition.
   *  Profile records are the explicit exception and bypass it. */
  readonly fileLevel: DiagLevel
  readonly stdoutTty: boolean
  readonly stderrTty: boolean
  readonly originalError: (...args: unknown[]) => void
  readonly originalWarn: (...args: unknown[]) => void
  errorWrapper?: (...args: unknown[]) => void
  warnWrapper?: (...args: unknown[]) => void
  readonly sink: FileSink | undefined
  sinkLossReported: boolean
  readonly pending: PendingEntry[]
  pendingNormalBytes: number
  pendingBytes: number
  omitted: number
}

function scopeSlot(): DiagnosticScope | undefined {
  return (globalThis as unknown as Record<symbol, DiagnosticScope | undefined>)[SCOPE_KEY]
}

function setScopeSlot(scope: DiagnosticScope | undefined): void {
  const target = globalThis as unknown as Record<symbol, DiagnosticScope | undefined>
  if (scope === undefined) delete target[SCOPE_KEY]
  else target[SCOPE_KEY] = scope
}

/** Current live scope, if any. */
function activeScope(): DiagnosticScope | undefined {
  return scopeSlot()
}

/** The role of the live interactive scope, if one exists. */
export function currentDiagnosticRole(): DiagRole | undefined {
  return scopeSlot()?.role
}

/** Largest UTF-8 prefix of `text` that fits `limit` bytes. */
function utf8Boundary(text: string, limit: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= limit) return text
  const prefix = buf.subarray(0, limit)
  let end = prefix.length
  let continuations = 0
  while (end > 0 && (prefix[end - 1]! & 0xc0) === 0x80) {
    end -= 1
    continuations += 1
  }
  if (end === 0) return ''
  const lead = prefix[end - 1]!
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  const complete = expected === 1 || continuations >= expected - 1
  return prefix.subarray(0, complete ? prefix.length : end - 1).toString('utf8')
}

/** Cap one pending record at `limit` bytes, keeping UTF-8 valid. */
function capRecord(text: string, limit = PENDING_RECORD_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  const markerBytes = Buffer.byteLength(TRUNCATION_MARK, 'utf8')
  return utf8Boundary(text, limit - markerBytes) + TRUNCATION_MARK
}

/** Project one diagnostic line as a single fixed line (no raw protocol). */
function projectDiagnostic(line: string): string {
  const body = line.endsWith('\n') ? line.slice(0, -1) : line
  // Reserve the LF the record itself carries: the per-record bound is the
  // complete pending entry, separator included.
  return `${capRecord(copySafe(body), PENDING_RECORD_BYTES - 1)}\n`
}

/** Project a controlled human line/multi-line hint, preserving its line breaks
 *  while keeping every line free of terminal control bytes. */
function projectHuman(text: string): string {
  const projected = text.split('\n').map(line => copySafe(line)).join('\n')
  return capRecord(projected)
}

function queuePending(scope: DiagnosticScope, fd: 1 | 2, text: string, human: boolean): void {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (human) {
    if (scope.pendingBytes + bytes > PENDING_TOTAL_BYTES) {
      scope.omitted += 1
      return
    }
    scope.pendingBytes += bytes
  } else {
    if (scope.pendingNormalBytes + bytes > PENDING_NORMAL_BYTES || scope.pendingBytes + bytes > PENDING_TOTAL_BYTES) {
      scope.omitted += 1
      return
    }
    scope.pendingNormalBytes += bytes
    scope.pendingBytes += bytes
  }
  scope.pending.push({ fd, text })
}

/** Best-effort direct write to one physical descriptor (bypasses streams). */
function writeFd(fd: 1 | 2, text: string): void {
  try {
    writeSync(fd, text)
  } catch {
    // The terminal may already be gone; nothing lower exists.
  }
}

function flushPending(scope: DiagnosticScope): void {
  for (const entry of scope.pending) writeFd(entry.fd, entry.text)
  scope.pending.length = 0
  scope.pendingNormalBytes = 0
  scope.pendingBytes = 0
  if (scope.omitted > 0) {
    writeFd(2, `[tui] ${formatDiagTime(new Date())} WARN ${scope.omitted} diagnostic record(s) omitted (pending budget exceeded)\n`)
    scope.omitted = 0
  }
}

function sinkLossRecord(code: string): string {
  return `[tui] ${formatDiagTime(new Date())} WARN diag file sink disabled (${code})\n`
}

/** Append one record to the scope's role file. `level` is the ordinary file
 *  level the record must pass; `undefined` is the explicit profile bypass.
 *  Returns false when the record could not be persisted (the caller decides
 *  pending vs. drop). */
function writeScopeRecord(scope: DiagnosticScope, line: string, level?: DiagLevel): boolean {
  if (scope.sink === undefined) return false
  if (level !== undefined && LEVEL_RANK[level] < LEVEL_RANK[scope.fileLevel]) return false
  const result = scope.sink.write(line)
  if (result.outcome === 'written') return true
  if (result.outcome === 'failed' && !scope.sinkLossReported) {
    scope.sinkLossReported = true
    if (!scope.abandoned) queuePending(scope, 2, projectDiagnostic(sinkLossRecord(result.code)), false)
  }
  return false
}

function restoreConsole(scope: DiagnosticScope): void {
  if (!scope.stderrTty) return
  if (scope.errorWrapper !== undefined && console.error === scope.errorWrapper) console.error = scope.originalError
  if (scope.warnWrapper !== undefined && console.warn === scope.warnWrapper) console.warn = scope.originalWarn
}

function formatConsoleRecord(level: 'WARN' | 'ERROR', args: readonly unknown[]): string {
  let message: string
  try {
    message = formatWithOptions({ colors: false }, ...args)
  } catch {
    // Formatting is a trusted boundary: hostile getters/toString must never
    // turn a diagnostic into a business failure.
    message = args.map(arg => safeErrorMessage(arg)).join(' ')
  }
  return `[tui] ${formatDiagTime(new Date())} ${level} ${message}\n`
}

function recordConsole(scope: DiagnosticScope, level: 'WARN' | 'ERROR', args: readonly unknown[]): void {
  const line = formatConsoleRecord(level, args)
  if (writeScopeRecord(scope, line, level === 'ERROR' ? 'error' : 'warn')) return
  // console.warn/error wrote to fd 2 before the protection existed: with no
  // complete file record the diagnostic is necessary and waits for release.
  // After an unproven release the physical terminal is fenced for the rest of
  // the process, so that unsafe delivery is dropped rather than replayed.
  if (scope.abandoned) return
  queuePending(scope, 2, projectDiagnostic(line), false)
}

function installConsoleWrappers(scope: DiagnosticScope): void {
  const errorWrapper = (...args: unknown[]): void => {
    const live = scopeSlot()
    if (live !== undefined && live.stderrTty) {
      // The wrapper remains the ONE console owner while the scope exists. An
      // abandoned scope still persists eligible records; recordConsole drops
      // only the unsafe terminal delivery/replay.
      recordConsole(live, 'ERROR', args)
      return
    }
    scope.originalError.apply(console, args)
  }
  const warnWrapper = (...args: unknown[]): void => {
    const live = scopeSlot()
    if (live !== undefined && live.stderrTty) {
      recordConsole(live, 'WARN', args)
      return
    }
    scope.originalWarn.apply(console, args)
  }
  scope.errorWrapper = errorWrapper
  scope.warnWrapper = warnWrapper
  console.error = errorWrapper
  console.warn = warnWrapper
}

function releaseScope(scope: DiagnosticScope): void {
  scope.refs -= 1
  if (scope.refs > 0) return
  // A failed/unproven renderer release fenced EITHER real terminal descriptor:
  // the sole scope and its role writer stay alive until the process dies, so a
  // stdout-only launch (`2>file`) is protected exactly like an all-TTY one.
  // This is the one protection meaning; there is no second "keep lease" mode.
  // Only when BOTH descriptors are redirected may the scope release normally
  // (still without replaying the abandoned pending buffer).
  if (scope.abandoned && (scope.stdoutTty || scope.stderrTty)) return
  if (scopeSlot() === scope) setScopeSlot(undefined)
  // Restore the console BEFORE the buffered bytes reach the physical fd: the
  // pending flush is a raw write, never a second console call.
  restoreConsole(scope)
  if (!scope.abandoned) flushPending(scope)
  scope.sink?.close()
}

/**
 * Claim one reference on the process-level interactive terminal scope.
 *
 * The first claimant resolves the role log target and, only when the real
 * fd 2 is a TTY, installs the console.warn/error interception. Every returned
 * release is one-shot; the LAST release restores the console and writes any
 * buffered necessary reports to the original descriptors.
 */
export function acquireDiagnosticScope(role: DiagRole, env: NodeJS.ProcessEnv): () => void {
  let scope = scopeSlot()
  if (scope === undefined) {
    const target = diagLogTarget(env, role)
    scope = {
      role,
      refs: 0,
      abandoned: false,
      fileLevel: diagLevelFromEnv(env),
      stdoutTty: isatty(1),
      stderrTty: isatty(2),
      originalError: console.error,
      originalWarn: console.warn,
      sink: target === undefined ? undefined : createFileSink(target.path, target.isDefault ? 0o600 : undefined),
      sinkLossReported: false,
      pending: [],
      pendingNormalBytes: 0,
      pendingBytes: 0,
      omitted: 0,
    }
    if (scope.stderrTty) installConsoleWrappers(scope)
    setScopeSlot(scope)
  }
  scope.refs += 1
  const claimed = scope
  let released = false
  return () => {
    if (released) return
    released = true
    releaseScope(claimed)
  }
}

/** Borrow ONE release reference from the live scope (the external editor holds
 *  the terminal while it runs). `undefined` when no scope is active. */
export function borrowDiagnosticScope(): (() => void) | undefined {
  const scope = scopeSlot()
  if (scope === undefined) return undefined
  scope.refs += 1
  let released = false
  return () => {
    if (released) return
    released = true
    releaseScope(scope)
  }
}

/** The renderer/TTY release was not proven: fence the physical terminal for
 *  the rest of the process. An eligible ordinary writer keeps persisting; a
 *  redirected fd keeps its original path; pending records are never replayed. */
export function abandonDiagnosticScope(): void {
  const scope = scopeSlot()
  if (scope !== undefined) scope.abandoned = true
}

/** Route one necessary human line to its original target descriptor. While the
 *  target descriptor is a protected TTY the line is buffered for the final
 *  release; a legitimately redirected descriptor keeps the immediate writer. */
export function routeTerminalOutput(fd: 1 | 2, text: string, write: (text: string) => void): void {
  const scope = scopeSlot()
  const protectedTty = scope !== undefined && (fd === 1 ? scope.stdoutTty : scope.stderrTty)
  if (!protectedTty) {
    // A legitimate redirect is not a terminal-delivery risk; it keeps its
    // original writer even when the renderer release was unproven.
    write(text)
    return
  }
  if (scope.abandoned) {
    // The physical terminal release was not proven: never write into a
    // terminal another owner may still hold, even for a late human line.
    return
  }
  queuePending(scope, fd, projectHuman(text), true)
}

/** Route one opt-in profiling line. Profiles are their own admission: while a
 *  protected terminal exists the raw line goes to the role file (bypassing the
 *  ordinary file level); otherwise the caller's original writer is unchanged. */
export function reportProfile(line: string, original: (line: string) => void): void {
  const scope = scopeSlot()
  if (scope === undefined || !scope.stderrTty) {
    original(line)
    return
  }
  const record = line.endsWith('\n') ? line : `${line}\n`
  // Profile is its own admission: it bypasses the ordinary file level, but it
  // is still never replayed into an unproven physical terminal.
  if (writeScopeRecord(scope, record)) return
  if (scope.abandoned) return
  queuePending(scope, 2, projectDiagnostic(record), false)
}

/** Create one diagnostics channel. Writes are best-effort, never throw. */
export function createDiag(options: DiagOptions = {}): Diag {
  const fileLevel = options.fileLevel ?? 'info'
  const stderrLevel = options.stderrLevel ?? 'warn'
  const now = options.now ?? (() => new Date())
  const sinks: DiagSink[] = [...(options.sinks ?? [])]
  const sink = typeof options.filePath === 'string' ? createFileSink(options.filePath, options.fileMode) : undefined
  let lossReported = false

  const reportSinkLoss = (code: string): void => {
    const line = sinkLossRecord(code)
    const scope = activeScope()
    if (scope !== undefined && scope.stderrTty) {
      if (scope.abandoned) return
      queuePending(scope, 2, projectDiagnostic(line), false)
      return
    }
    writeFd(2, line)
  }

  const emit = (level: DiagLevel, message: string, fields: Record<string, unknown> | undefined, terminal = false): void => {
    const stamp = formatDiagTime(now())
    const suffix = fields === undefined ? '' : ` ${Object.entries(fields).map(([key, value]) => `${key}=${formatField(value)}`).join(' ')}`
    const line = `[tui] ${stamp} ${level.toUpperCase()} ${message}${suffix}\n`
    for (const custom of sinks) {
      try {
        custom.write(line)
      } catch {
        // A failing custom sink must not take the TUI down.
      }
    }
    let fileWritten = false
    if (sink !== undefined && LEVEL_RANK[level] >= LEVEL_RANK[fileLevel]) {
      const result = sink.write(line)
      fileWritten = result.outcome === 'written'
      if (result.outcome === 'failed' && !lossReported) {
        lossReported = true
        reportSinkLoss(result.code)
      }
    }
    const needsStderr = stderrLevel !== 'off' && LEVEL_RANK[level] >= LEVEL_RANK[stderrLevel]
    const scope = activeScope()
    if (scope !== undefined && scope.stderrTty) {
      if (terminal) {
        // The explicit fatal/human report survives a successful file write:
        // the user must still see the real failure line once the terminal is
        // actually released. An unproven release drops that unsafe delivery.
        if (!scope.abandoned) queuePending(scope, 2, projectHuman(line), true)
        return
      }
      if (fileWritten) return
      // A diag configured WITHOUT a file originally wrote only to stderr:
      // while protected it may borrow the scope's env writer once. The scope
      // applies its configured level; profile is the only explicit bypass.
      // An explicit off (`filePath: null`) never borrows ("off stays off").
      if (needsStderr && options.filePath === undefined) {
        if (writeScopeRecord(scope, line, level)) return
      }
      // A safe file write above is still attempted after abandonment; only the
      // unsafe pending replay is suppressed.
      if (needsStderr && !scope.abandoned) queuePending(scope, 2, projectDiagnostic(line), false)
      return
    }
    if (needsStderr) writeFd(2, line)
  }

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields, terminal) => emit('error', message, fields, terminal === true),
    dispose: () => {
      sink?.close()
    },
  }
}
