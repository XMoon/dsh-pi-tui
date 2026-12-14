/**
 * The TUI exit contract: latch the exit request, dispose/restore the Client
 * surface, print the resume-hint policy, then request the launcher's `appExit`.
 * Pure and injectable so the resolve/reject/hang paths are testable without a
 * Cordis context.
 *
 * Zero-unhandled guarantee: the exit root is a terminal lifecycle boundary
 * — every step (cleanup, hint, exit) and every error observation is
 * individually protected, so no throw can skip a later step, leak a rejection,
 * or leave the process running with a stopped TUI.
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/exit
 */

import { safeErrorMessage } from '../../runtime/process/errors.ts'

/**
 * The fixed daemon-Client detach block printed AFTER the terminal restores.
 * It states only what this Client can observe: the Host was not stopped by this
 * action, the REAL effective profile and Session (when one exists) and the
 * management commands. It never claims a Host state, PID or Turn outcome.
 * @param facts - the exact profile/session facts and the verified-stop flag.
 * @returns the complete multi-line hint.
 */
export function formatDaemonDetachHint(facts: {
  readonly profile: string
  readonly sessionId: string
  readonly workStopped: boolean
  /**
   * M6 compatible-cross-build UX: whether THIS Client authenticated a Host
   * under the same protocol/DSH runtime but a different PiTui build.
   */
  readonly compatibleOtherBuild?: boolean
}): string {
  const profile = shellQuote(facts.profile)
  const lines = [
    'Disconnected from dsh-pi-tui (daemon client).',
    'The daemon Host was not stopped by this action.',
    ...(facts.workStopped ? ['Current work: stopped.'] : []),
  ]
  if (facts.compatibleOtherBuild === true) {
    lines.push(
      `Note: This Client used a compatible Host with a different PiTui build. To adopt the installed Host build when work is idle: dsh --profile ${profile} daemon restart`,
    )
  }
  const sessionId = facts.sessionId.trim()
  if (sessionId !== '') {
    lines.push('', 'Resume this session:', `  dsh --profile ${profile} --session ${shellQuote(sessionId)}`)
  }
  lines.push(
    '',
    'Manage the daemon:',
    `  dsh --profile ${profile} daemon status`,
    `  dsh --profile ${profile} daemon logs`,
    `  dsh --profile ${profile} daemon stop`,
  )
  return lines.join('\n')
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** Diagnostics sink used by the exit controller (subset of Diag). */
export interface ExitDiagLike {
  info(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

/** Injectable dependencies of {@link createExitController}. */
export interface ExitControllerDeps {
  /** The runner diagnostics channel. */
  diag: ExitDiagLike
  /**
   * Idempotent Client-surface teardown (abort lifecycle, stop TUI / release
   * renderer tty). Awaited before the resume hint and `appExit`, so no exit
   * byte or successor renderer can race the terminal still owned by the
   * previous renderer.
   */
  cleanup(): void | Promise<void>
  /** Print the resume hint to stdout (after the terminal restores). */
  hint(message: string): void
  /** The interactive-quit resume hint, or undefined without a session. */
  resumeHint(): string | undefined
  /** Process exit (the launcher's `appExit`). */
  exit(code: number): void
}

/** Best-effort diagnostics write: a throwing diag can never break the
 * exit state machine. */
function safeDiag(diag: ExitDiagLike, level: 'info' | 'error', message: string, fields?: Record<string, unknown>): void {
  try {
    if (level === 'info') diag.info(message, fields)
    else diag.error(message, fields)
  } catch {
    // No lower sink.
  }
}

/**
 * The ONE exit orchestration shared by every exit entry (Ctrl+C, Ctrl+D,
 * `/exit`, `/quit`): latch once → dispose/restore the Client surface →
 * resume-hint policy → request `appExit`. Idempotent: later requests while one
 * is in flight (or after it finished) are no-ops.
 */
export function createExitController(deps: ExitControllerDeps): {
  requestExit(): void
} {
  let started = false
  const requestExit = (): void => {
    if (started) return
    started = true
    void (async () => { // allowlist: exit lifecycle root — see AGENTS.md
      safeDiag(deps.diag, 'info', 'exit', { code: 0 })
      try {
        await deps.cleanup()
      } catch (cleanupError) {
        safeDiag(deps.diag, 'error', 'cleanup failed', { error: safeErrorMessage(cleanupError) })
      }
      try {
        const resume = deps.resumeHint()
        if (resume !== undefined) deps.hint(resume)
      } catch {
        // A throwing hint cannot skip the exit.
      }
      try {
        deps.exit(0)
      } catch {
        // The last step; there is no lower sink.
      }
    })()
  }
  return { requestExit }
}
