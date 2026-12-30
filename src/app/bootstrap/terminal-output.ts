/**
 * The composition's ONE physical-terminal output gate.
 *
 * The application layer never owns the terminal. Whoever took it — the PiTui
 * `ProcessTerminal`, or the TSP SDK session — owns every byte on stdout, so the
 * three application-side terminal writers must be gated by ONE policy instead of
 * scattering `if (tsp)` through the owners:
 *
 * - the window title (`OSC 0`, `tui/terminal/title.ts`),
 * - the completion notification (`OSC 9` / `OSC 777`, the notification
 *   presentation's writer),
 * - the focus-reporting mode (`CSI ? 1004 h/l`, the same presentation: the exit
 *   cleanup disables the mode through it).
 *
 * The composition suspends this gate for every non-application owner:
 * - a TSP attempt from the moment the connector starts until the SDK honestly
 *   declines and PiTui takes over (teardown keeps it suspended once cleaned up);
 * - a PiTui exclusive terminal handoff (external editor / attach) and a
 *   completed PiTui stop/dispose, driven by TuiApp's ownership notification.
 *   A PiTui ownership-true notification resumes application writes only while
 *   the surface is live and PiTui (not TSP) owns the tty.
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/terminal-output
 */

/** The ONE gate for the application-side terminal writers. */
export interface TerminalOutputGate {
  /** A non-application owner (TSP attempt or PiTui exclusive handoff/stop) owns the tty. */
  suspend(): void
  /** Live PiTui owns the tty: application-side terminal writes resume. */
  resume(): void
  /** Whether the application may write terminal control sequences right now. */
  applicationOwnsTerminal(): boolean
}

/** Create the gate. It starts permissive: PiTui is the default owner. */
export function createTerminalOutputGate(): TerminalOutputGate {
  let suspended = false
  return {
    suspend: () => { suspended = true },
    resume: () => { suspended = false },
    applicationOwnsTerminal: () => !suspended,
  }
}
