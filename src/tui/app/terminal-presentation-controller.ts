/**
 * Terminal presentation controller: owns the TuiApp's terminal progress/cwd
 * presentation state (`terminalProgress*`, `terminalProgressMode`,
 * `terminalPresentationActive`, `terminalCwdDesired`, `ternTerminal`,
 * `onProgramStatus`) and the OSC 7 / OSC 9;4 / OSC 7501 projection protocol.
 * Owned by the TUI surface (`src/tui-app.ts` facade).
 *
 * The host (TuiApp) supplies only the narrow read-only facts the protocol
 * needs, read live at call time; the finalized terminal sink is passed by
 * reference in the config and never owned here. Controller methods are
 * synchronous and add no subscriptions or timers.
 * @module @xmoon76/dsh-pi-tui/tui/app/terminal-presentation-controller
 */

import type { Terminal, TerminalProgressState } from '@xmoon76/pi-tui'
import type { CompactionPhase } from '../../app/surface/compaction-presentation.ts'
import type { RunPhase } from '../../domain/status/types.ts'
import {
  DEFAULT_TERMINAL_PROGRESS_MODE,
  emitsOsc7501,
  emitsOsc94,
  type TerminalProgressMode,
  type TerminalProgressOutcome,
} from '../../domain/terminal-progress/settings.ts'
import {
  deriveProgramStatus,
  programStatusSequence,
  sameProgramStatus,
  type ProgramStatus,
} from '../terminal/program-status.ts'
import { ternCwdSequence, ternProgressState } from '../terminal/tern.ts'

/** The narrow read-only host facts the terminal presentation protocol needs.
 *  Every query is a live call: the controller caches none of them and never
 *  invokes one at construction time. */
export interface TerminalPresentationHost {
  /** Live disposal latch (`TuiApp.disposed`). Never cached. */
  isDisposed(): boolean
  /** Live authoritative status phase (`statusStore.snapshot().activity.phase`),
   *  read at call time — including each omitted default-parameter evaluation
   *  (never at construction). */
  currentPhase(): RunPhase
  /** Live compaction phase (`TuiApp.compactionPhase`). */
  compactionPhase(): CompactionPhase
  /** Raw Task Center running activity; `undefined` while `taskSummaryRich` is
   *  false. The controller applies `terminalProgressTaskSuspended` itself. */
  taskActivity(): { readonly runningJobs: number; readonly runningAgents: number } | undefined
  /** Modal-wait fact: `activeQuestions?.agentInputWait === true ||
   *  approvals.activeAgentInputWait() === true`. */
  agentInputWaitActive(): boolean
}

/** Immutable construction inputs. */
export interface TerminalPresentationConfig {
  /** The finalized TUI terminal sink; methods are invoked on this object so
   *  the implementation's own receiver is preserved. */
  readonly terminal: Terminal
  readonly ternTerminal: boolean
  readonly initialProgressActive: boolean
  readonly initialMode: TerminalProgressMode
  readonly onProgramStatus?: (status: ProgramStatus) => void
}

export class TerminalPresentationController {
  /**
   * The authoritative main-Agent RUNNING truth (OSC 9;4 — plan §6). It is the
   * fence that keeps a retired/child Agent from ever showing progress, and one
   * of the inputs {@link convergeTerminalPresentation} folds (main Agent
   * running, unsuspended compaction and Task Center active work via
   * {@link effectiveTerminalProgressActive}). Presentation state only, never a
   * second Agent lifecycle authority: it survives a stop() because
   * ProcessTerminal.stop() clears the physical indicator and its keepalive,
   * and every TuiApp-owned screen (re)start re-asserts the effective value.
   */
  private terminalProgressActive = false
  /** Presentation-only fail-closed fences: set on Remote connection loss /
   *  progress-stream failure so stale pre-outage Task/Compaction facts never
   *  pin OSC 9;4 / 7501 to `working` or poison Herdr on requalification. Each
   *  clears automatically on its next authoritative setter commit. */
  private terminalProgressTaskSuspended = false
  private terminalProgressCompactionSuspended = false
  /**
   * The optional READ-ONLY logical-status observer (an external Pane reporter).
   * It receives the already-derived main-Agent status after a fact commit and
   * is never consulted by the physical terminal writers.
   */
  private readonly onProgramStatus: ((status: ProgramStatus) => void) | undefined
  /**
   * The already-SETTLED outcome of the current main-Agent running interval, as
   * proven by the application evidence fold before this commit. It only
   * qualifies the non-running presentation (`idle`/`done`/`error`) and is
   * deliberately NOT a second Agent-state authority: the running truth stays
   * {@link terminalProgressActive} and the classification stays upstream.
   */
  private terminalProgressOutcome: TerminalProgressOutcome = 'idle'
  /**
   * The EFFECTIVE terminal progress state (OSC 9;4 — plan §9). For a Tern
   * terminal it is the main-running truth narrowed to an Agent-BLOCKING wait:
   * `paused` requires a wait phase AND the lifecycle-owned `agentInputWait`
   * fact, never the phase alone (a Client-local dialog or a CONTINUED
   * late-answer form stays `indeterminate`). Every other terminal only ever sees
   * the PR #230 clear/indeterminate pair. This field is the LAST PHYSICAL 9;4
   * value, so deduping on it keeps the byte stream and the phase-driven
   * reconcile write-free when nothing effective changed.
   */
  private terminalProgressState: TerminalProgressState = 'clear'
  /**
   * The LAST PHYSICAL OSC 7501 root record (including `blocked.kind`). Exactly
   * one cache for the second protocol: the writer compares the full semantic
   * record so a `blocked` kind switch or a settled `done` -> `idle` owner
   * rebind is never mistaken for a repeat. It is terminal-presentation state,
   * never Host/Session data.
   */
  private terminalProgramStatus: ProgramStatus = { state: 'clear' }
  /**
   * The persisted "Terminal progress" protocol selection (default
   * {@link DEFAULT_TERMINAL_PROGRESS_MODE}). A presentation SELECTION over the
   * effective state, never a second Agent-state authority: a deselected
   * protocol is retired with one clear (and OSC 9;4 keepalive stops through the
   * terminal's own clear), while the selected protocols always project the
   * current truth.
   */
  private terminalProgressMode: TerminalProgressMode = DEFAULT_TERMINAL_PROGRESS_MODE
  /**
   * Whether the shared ProcessTerminal is currently OWNED for presentation by
   * this TuiApp (started, not suspended/stopped). A suspended screen must
   * never receive terminal control bytes: while `$EDITOR` — or any other
   * process — owns the PTY, a progress write and its 1 s keepalive would
   * interleave with that process's output. `setTerminalProgress` therefore
   * only folds the desired state while this is false; every screen (re)start
   * re-asserts it.
   */
  private terminalPresentationActive = false
  /**
   * Per-protocol PHYSICAL write counters (plan §4.4 / STOP-10). Each
   * `applyTerminalProgress94` / `applyProgramStatus` increments its own counter
   * when it actually emits a record.
   *
   * A FORCED assert is qualified by the counters captured when its force was
   * granted: the force stays valid until a newer operation has PHYSICALLY
   * asserted THAT protocol — an operation merely occurring (a phase projection
   * that writes nothing) must not consume the force, or a mandatory acquisition
   * cleanup clear would be skipped. Conversely, once a newer operation did
   * assert the protocol, the stale force is void and the write falls back to the
   * semantic dedupe, so a duplicate active record can never be emitted.
   * Mandatory RETIREMENTS are never gated by these counters.
   */
  private terminalProgress94Writes = 0
  private terminalProgramWrites = 0
  /**
   * Tern terminal identity (plan §3.1), read once from the injected option.
   * Tern is the only terminal that receives the OSC 7 cwd projection; a
   * non-Tern surface never writes it.
   */
  private readonly ternTerminal: boolean
  /**
   * The DESIRED terminal-local cwd (OSC 7 — plan §4.4). Presentation state
   * only, never a second workspace/cwd authority: the status owner chooses
   * the eligible terminal-local fact, and this field only remembers what the
   * TUI must (re)assert. `undefined` means "unknown" — there is no truthful
   * OSC 7 sequence for it, so nothing is written and no Client cwd or `/` is
   * ever substituted.
   */
  private terminalCwdDesired: string | undefined

  private readonly host: TerminalPresentationHost
  private readonly terminal: Terminal

  /** Stores the host/config references only: construction precedes the host's
   *  status-store assignment, so no host query, terminal write or observer
   *  callback may run here. */
  constructor(host: TerminalPresentationHost, config: TerminalPresentationConfig) {
    this.host = host
    this.terminal = config.terminal
    this.ternTerminal = config.ternTerminal
    this.terminalProgressActive = config.initialProgressActive
    this.terminalProgressMode = config.initialMode
    this.onProgramStatus = config.onProgramStatus
  }

  /**
   * Project the terminal-LOCAL Session cwd onto the Tern pane as OSC 7 (plan
   * §4.3/§4.4). The status owner chooses the eligible fact (Direct Session
   * header cwd, else the Direct launch cwd; never a Remote Host cwd) and
   * passes `undefined` when it is unknown — this method is presentation state
   * only and never invents a substitute cwd.
   *
   * Non-Tern terminals are a no-op. A repeated cwd is deduped; an equal
   * `undefined` is inert. While the TuiApp does NOT own the terminal
   * (stopped, or suspended for the external editor) only the desired cwd is
   * folded — nothing is written — and the next screen start re-asserts it.
   */
  setTerminalCwd(cwd: string | undefined): void {
    if (!this.ternTerminal) return
    if (this.terminalCwdDesired === cwd) return
    this.terminalCwdDesired = cwd
    if (!this.terminalPresentationActive) return
    this.writeTerminalCwd(cwd)
  }

  /**
   * Write one OSC 7 cwd sequence through the injected terminal. An unknown or
   * unusable cwd emits nothing (`ternCwdSequence` rejects it), and a
   * synchronous terminal-write failure is contained like the progress write.
   */
  private writeTerminalCwd(cwd: string | undefined): void {
    if (cwd === undefined) return
    const sequence = ternCwdSequence(cwd)
    if (sequence === undefined) return
    try {
      this.terminal.write(sequence)
    } catch {
      // Terminal presentation only: the semantic session lifecycle continues.
    }
  }

  /**
   * Re-assert the DESIRED cwd after a TuiApp-owned screen (re)start (plan
   * §4.6). OSC 7 has no "clear" value and the pane must keep following the
   * committed Session across a fullscreen swap, an `$EDITOR` round-trip and a
   * plain stop()/start(): every enter re-asserts the latest known cwd exactly
   * once.
   */
  private restoreTerminalCwd(): void {
    if (this.terminalCwdDesired === undefined) return
    this.writeTerminalCwd(this.terminalCwdDesired)
  }

  /**
   * Project the authoritative main-Agent running truth and the ALREADY SETTLED
   * outcome of the current interval onto the terminal's native presentation
   * (plan §4.4). This writer holds the main-Agent truth only — background
   * compaction and Task Center active work enter through
   * `TuiApp.setCompactionPhase` / `TuiApp.setTaskSummary`. The terminal
   * protocols — OSC 9;4 plus its keepalive, and the OSC 7501 record — stay
   * owned by the injected `Terminal` and this writer; the application evidence
   * fold owns the OUTCOME decision, so this method never classifies a turn
   * itself.
   *
   * ONE atomic commit: `active` and `outcome` are the two halves of one
   * semantic presentation. `active=true` forces the stale settled outcome back
   * to `idle`; `active=false` accepts the proven outcome (or defaults to
   * `idle` on a retire path with no settlement evidence). A repeated
   * `(active, outcome)` pair is a no-op — repeated `agent/status` transitions
   * must never churn the indicator, and an owner rebind that changes only the
   * outcome (a retained `done` -> `idle`) is NEVER swallowed by an
   * active-boolean-only comparison.
   *
   * While the TuiApp does NOT own the terminal (stopped, or suspended for the
   * external editor) the desired state is still folded from the live inputs —
   * a running → idle → running sequence inside the `$EDITOR` round-trip is
   * correct — but nothing is written; the next screen start re-asserts it.
   */
  setTerminalProgress(active: boolean, outcome?: TerminalProgressOutcome): void {
    const settled = active ? 'idle' : (outcome ?? 'idle')
    if (this.terminalProgressActive === active && this.terminalProgressOutcome === settled) return
    this.terminalProgressActive = active
    this.terminalProgressOutcome = settled
    this.publishProgramStatus()
    this.convergeTerminalPresentation(false)
  }

  /**
   * Atomically fail-close terminal progress after a Remote connection loss
   * or progress-stream failure: retires main `(active, outcome)` to
   * `(false, 'idle')` AND suspends stale background task/compaction truths
   * in ONE commit (no stuck `working`, no transient `done`/`error` flash,
   * and no Task Browser teardown).
   */
  failClosedTerminalProgress(): void {
    const changed = this.terminalProgressActive
      || this.terminalProgressOutcome !== 'idle'
      || !this.terminalProgressTaskSuspended
      || !this.terminalProgressCompactionSuspended
    if (!changed) return
    this.terminalProgressTaskSuspended = true
    this.terminalProgressCompactionSuspended = true
    this.terminalProgressActive = false
    this.terminalProgressOutcome = 'idle'
    this.publishProgramStatus()
    this.convergeTerminalPresentation(false)
  }

  /** Clear the Task Center fail-closed suspension at its authoritative summary
   *  commit (`TuiApp.setTaskSummary`). */
  clearTaskSuspension(): void {
    this.terminalProgressTaskSuspended = false
  }

  /** Clear the compaction fail-closed suspension at its authoritative phase
   *  commit (`TuiApp.setCompactionPhase`); returns whether it was suspended
   *  (read-then-clear so the caller knows whether to re-project). */
  clearCompactionSuspension(): boolean {
    const wasSuspended = this.terminalProgressCompactionSuspended
    this.terminalProgressCompactionSuspended = false
    return wasSuspended
  }

  /**
   * The protocol selection this surface really applies right now (the same
   * field {@link setTerminalProgressMode} writes). Read-only: the Settings
   * workspace's live fact is pulled from this owner, never cached beside it.
   */
  currentTerminalProgressMode(): TerminalProgressMode {
    return this.terminalProgressMode
  }

  /**
   * Apply the persisted "Terminal progress" protocol selection live. The same
   * mode is a no-op. A real transition performs the plan's FORCED actions in
   * the fixed order — retirements first (9;4 then 7501), then the newly enabled
   * protocols' current state (9;4 then 7501) — and finishes by converging
   * whatever the transition did not cover (disabled residue under the newest
   * mode, or a desired state that moved while the transition ran). While the
   * TUI does not own the terminal only the selection is folded.
   *
   * Reentrancy: this transition owns the per-protocol physical-write tokens it
   * captured. A newer operation that PHYSICALLY asserts a protocol consumes
   * that protocol's force (the stale assert falls back to the semantic dedupe),
   * while a merely-occurring operation that writes nothing cannot cancel a
   * required retirement or a mandatory acquisition cleanup. A released
   * ownership / `dispose` stops the remaining writes outright.
   */
  setTerminalProgressMode(mode: TerminalProgressMode): void {
    if (this.terminalProgressMode === mode) return
    const previous = this.terminalProgressMode
    this.terminalProgressMode = mode
    const osc94Token = this.terminalProgress94Writes
    const programToken = this.terminalProgramWrites
    if (!this.ownsTerminalPresentation()) return
    const dropped94 = emitsOsc94(previous) && !emitsOsc94(mode)
    const dropped7501 = emitsOsc7501(previous) && !emitsOsc7501(mode)
    const enabled94 = !emitsOsc94(previous) && emitsOsc94(mode)
    const enabled7501 = !emitsOsc7501(previous) && emitsOsc7501(mode)
    // 1. Retire the dropped protocols (9;4 first) — the plan's mandatory
    //    cleanup, emitted even when the protocol already looks clear. It is
    //    deliberately NOT gated by the physical-write tokens; it IS re-scoped
    //    to the CURRENT selection, so a newer operation that re-selected the
    //    protocol makes this stale retirement unnecessary (convergence then
    //    asserts the newest mode's truth instead of clearing it).
    if (dropped94 && !emitsOsc94(this.terminalProgressMode)) {
      this.applyTerminalProgress94('clear')
      if (!this.ownsTerminalPresentation()) return
    }
    if (dropped7501 && !emitsOsc7501(this.terminalProgressMode)) {
      this.applyProgramStatus({ state: 'clear' })
      if (!this.ownsTerminalPresentation()) return
    }
    // 2. Assert each newly enabled protocol's current truth (9;4 first). The
    //    assert is re-scoped to the CURRENT selection (read at write time): a
    //    nested mode change that disabled the protocol must never receive an
    //    active record, and the trailing convergence retires its residue
    //    instead. It is FORCED only while no newer operation has physically
    //    asserted that protocol; otherwise the dedupe decides.
    if (enabled94 && emitsOsc94(this.terminalProgressMode)) {
      const state = this.effectiveTerminalProgressState()
      if (this.terminalProgress94Writes === osc94Token || this.terminalProgressState !== state) {
        this.applyTerminalProgress94(state)
      }
      if (!this.ownsTerminalPresentation()) return
    }
    if (enabled7501 && emitsOsc7501(this.terminalProgressMode)) {
      const program = this.effectiveProgramStatus()
      if (this.terminalProgramWrites === programToken || !sameProgramStatus(this.terminalProgramStatus, program)) {
        this.applyProgramStatus(program)
      }
      if (!this.ownsTerminalPresentation()) return
    }
    this.convergeTerminalPresentation(false)
  }

  /**
   * Project the committed activity fact onto the optional read-only logical
   * status observer, then converge every selected terminal protocol.
   *
   * The activity phase and the effective active-work truth are inputs of BOTH
   * projections: a wait that opens or settles while the main Agent keeps
   * running moves the Tern pane state AND the OSC 7501 blocked record
   * immediately, and a Task summary / compaction change moves the 9;4 state
   * too. Convergence reads the phase from the store at WRITE time (the caller's
   * commit is synchronous), so a re-entrant write that moves the phase again
   * also invalidates this projection's remaining branches. Every selected
   * protocol converges here; a non-Tern terminal without OSC 7501 still needs
   * the 9;4 convergence, and the per-protocol dedupe keeps repeated inputs
   * inert.
   */
  projectActivityProjection(): void {
    this.publishProgramStatus()
    if (
      emitsOsc94(this.terminalProgressMode)
      || this.ternTerminal
      || emitsOsc7501(this.terminalProgressMode)
    ) {
      this.convergeTerminalPresentation(false)
    }
  }

  /**
   * Converge the terminal presentation to the CURRENT desired state, protocol
   * by protocol (plan §4.4). Every input — the mode, the running truth, the
   * settled outcome, the canonical phase and the Agent-wait fact — is read at
   * WRITE time, and each protocol is compared against its own LAST PHYSICAL
   * value. Therefore:
   *
   * - a protocol the mode does not select is RETIRED (residue left by an
   *   interrupted transition or a previous owner is cleared);
   * - an enabled protocol writes only what actually changed, so a repeated
   *   status/phase commit is physically inert;
   * - a synchronous sink re-entering this owner during the 9;4 write can never
   *   be overwritten by a stale 7501 decision: ownership is re-checked and the
   *   7501 branch folds the newest inputs and the newest mode.
   *
   * `force` asserts both protocols once (a terminal acquisition must overwrite
   * a pane painted by another owner). It is qualified per protocol by the write
   * tokens supplied by the ACQUISITION (captured before any of its writes,
   * including the OSC 7 cwd write): once a newer operation has PHYSICALLY
   * asserted that protocol, the stale force is void and that protocol falls
   * back to the dedupe — while a physically-inert nested projection leaves the
   * force intact so a mandatory cleanup clear is never skipped.
   */
  private convergeTerminalPresentation(
    force: boolean,
    tokens?: { readonly osc94: number; readonly program: number },
  ): void {
    const osc94Token = tokens?.osc94 ?? this.terminalProgress94Writes
    const programToken = tokens?.program ?? this.terminalProgramWrites
    if (!this.ownsTerminalPresentation()) return
    // OSC 9;4 first (plan §2 fixed order). A deselected protocol's retired
    // value is the normal clear, so convergence also cleans up residue.
    const state = emitsOsc94(this.terminalProgressMode)
      ? this.effectiveTerminalProgressState()
      : 'clear'
    const forced94 = force && this.terminalProgress94Writes === osc94Token
    if (forced94 || this.terminalProgressState !== state) this.applyTerminalProgress94(state)
    // A synchronous sink may have released presentation ownership (stop /
    // suspend / dispose); re-check before the second protocol.
    if (!this.ownsTerminalPresentation()) return
    const program: ProgramStatus = emitsOsc7501(this.terminalProgressMode)
      ? this.effectiveProgramStatus()
      : { state: 'clear' }
    const forced7501 = force && this.terminalProgramWrites === programToken
    if (forced7501 || !sameProgramStatus(this.terminalProgramStatus, program)) {
      this.applyProgramStatus(program)
    }
  }

  /** Whether this app currently owns the terminal for presentation: not
   *  stopped/suspended and not finally disposed. Every forced/multi-write path
   *  re-checks this, so a synchronous sink that hands the PTY away or disposes
   *  the app can never receive a further record. */
  private ownsTerminalPresentation(): boolean {
    return this.terminalPresentationActive && !this.host.isDisposed()
  }

  /** Whether the app currently owns terminal presentation for the cwd/progress
   *  projections: the RAW `terminalPresentationActive` latch, deliberately not
   *  filtered by disposal. `ownsTerminalPresentation()` is the writer fence
   *  (it also checks `isDisposed()`), but the SIXEL observation bind and the
   *  transcript-search eligibility check have always read the raw latch. */
  isPresentationActive(): boolean {
    return this.terminalPresentationActive
  }

  /**
   * The effective terminal-progress active truth: the main Agent running
   * truth, an unsuspended in-flight compaction (including standalone idle
   * compaction), or the unsuspended Task Center's active work. The main
   * Agent's proven outcome stays in `terminalProgressOutcome` and is exposed
   * again only when this is false.
   */
  private effectiveTerminalProgressActive(): boolean {
    const compactionActive = !this.terminalProgressCompactionSuspended
      && this.host.compactionPhase() !== 'idle'
    const activity = this.host.taskActivity()
    const taskActive = !this.terminalProgressTaskSuspended
      && activity !== undefined
      && (activity.runningJobs > 0 || activity.runningAgents > 0)
    return this.terminalProgressActive || compactionActive || taskActive
  }

  /**
   * The effective pane state for the current inputs: the effective active-work
   * truth (main running + compaction + Task Center active work) for every
   * ordinary terminal, refined for Tern by the canonical phase AND the
   * lifecycle-owned `agentInputWait` fact. `blocked`/`paused` still require
   * the main Agent itself to be running AND blocked on the presented wait. The
   * canonical `RunPhase` only says "a question/approval is on screen": a
   * Client-local flow (`/login` authorization, a plugin confirm) and a
   * CONTINUED late-answer form whose Agent already continued leave the pane
   * working while the Agent keeps running. Pure.
   */
  private effectiveTerminalProgressState(
    phase: RunPhase = this.host.currentPhase(),
  ): TerminalProgressState {
    const active = this.effectiveTerminalProgressActive()
    if (!this.ternTerminal) return active ? 'indeterminate' : 'clear'
    return ternProgressState(active, phase, this.terminalProgressActive && this.host.agentInputWaitActive())
  }

  /**
   * The effective OSC 7501 record for the current inputs: the effective
   * active-work truth (main running + compaction + Task Center active work),
   * the canonical phase, the lifecycle-owned `agentInputWait` fact (gated by
   * the main Agent's own running truth) and the already-settled outcome. Pure
   * projection — the classification stays with the application evidence fold.
   */
  private effectiveProgramStatus(
    phase: RunPhase = this.host.currentPhase(),
  ): ProgramStatus {
    return deriveProgramStatus(
      this.effectiveTerminalProgressActive(),
      phase,
      this.terminalProgressActive && this.host.agentInputWaitActive(),
      this.terminalProgressOutcome,
    )
  }

  /**
   * Hand the CURRENT logical program status to the optional READ-ONLY
   * observer (H1 Herdr). This is the ONLY observation point: it reuses the
   * exact derivation {@link convergeTerminalPresentation} writes physically, so
   * the external report is independent of the selected terminal protocol and
   * of PTY ownership. It never caches a second status.
   */
  private publishProgramStatus(): void {
    if (this.host.isDisposed()) return
    this.onProgramStatus?.(this.effectiveProgramStatus())
  }

  /**
   * Claim terminal presentation ownership for the cwd/progress projections.
   * Called immediately after EVERY TuiApp-owned screen start (plan §4.6/§7).
   *
   * EVERY acquisition asserts the current FINAL desired presentation (the
   * running truth refined by the canonical phase and settled outcome, see
   * {@link convergeTerminalPresentation}) — not just the first one. The
   * indicator is terminal-side state that outlives an ownership window and can
   * be changed while this TuiApp does not own the terminal: Tern marks a pane
   * "running" while a foreground command runs (and `dsh` itself is such a
   * command), and during an `$EDITOR` round-trip the editor — or a crashed
   * process, before this one — can leave protocol state behind. Re-asserting on
   * each acquisition makes the presentation authoritative for the whole
   * ownership window, exactly as `CSI ? 1004` focus reporting is asserted at
   * mount and released on every exit; the writes stay on ownership boundaries
   * only, never on the status/repaint hot path.
   *
   * A protocol the mode does NOT select is still retired with ONE cleanup clear
   * here: residue from a previous owner must not survive into this surface, and
   * a cleanup clear is not "enabling" that protocol's working state. OSC 9;4 is
   * asserted before OSC 7501. A synchronous sink that re-enters this owner
   * (e.g. a custom Terminal whose 9;4 write calls `stop()`) supersedes this
   * acquisition: convergence re-checks ownership and folds the newest inputs,
   * so no further record is leaked into a terminal this app no longer owns.
   */
  enterTerminalPresentation(): void {
    this.terminalPresentationActive = true
    // The acquisition's force qualification starts HERE, before the OSC 7 cwd
    // write: a synchronous sink on that write may settle a status, and the
    // acquisition must not re-assert a record that newer operation already
    // physically emitted.
    const tokens = { osc94: this.terminalProgress94Writes, program: this.terminalProgramWrites }
    this.restoreTerminalCwd()
    // Assert the final state from the live inputs directly (PR #231): an
    // acquisition must assert the final state on the very first write, so a
    // state observed before the mount — or one left behind by another terminal
    // owner — never needs a corrective second write.
    this.convergeTerminalPresentation(true, tokens)
    // H1: every terminal (re)acquisition republishes the CURRENT logical fact
    // to the read-only observer. A stop()/start() round trip (an `$EDITOR`
    // excursion, a fullscreen swap) may have moved the logical status while the
    // PTY was not owned; the observer's own three-state dedupe keeps this
    // physically inert when nothing changed.
    this.publishProgramStatus()
  }

  /**
   * Relinquish terminal presentation ownership BEFORE any screen stops. From
   * here on `setTerminalProgress` only folds the desired state, so a stopped
   * or `$EDITOR`-suspended terminal never receives progress bytes; the
   * terminal's own `stop()` owns the physical OSC 9;4 clear.
   *
   * OSC 7501 is retired with ONE clear here whenever the last physical record
   * is not already clear, because the record outlives the PTY: a live
   * `working`/`blocked` must never leak into `$EDITOR`, the next screen or a
   * successor process — including residue left by a transition that a
   * synchronous sink interrupted. The one exception is the FINAL disposal of a
   * proven `done`/`error` — the protocol's retainable completion record, which
   * survives process exit. The `disposed` latch is the real terminal-owner
   * lifetime discriminator; "stop() was called" alone is not.
   */
  leaveTerminalPresentation(): void {
    const wasActive = this.terminalPresentationActive
    this.terminalPresentationActive = false
    if (!wasActive) return
    const finalReport = this.terminalProgramStatus
    if (finalReport.state === 'clear') return
    if (this.host.isDisposed() && (finalReport.state === 'done' || finalReport.state === 'error')) return
    this.applyProgramStatus({ state: 'clear' })
  }

  /** Commit one OSC 9;4 physical state: cache it, count the physical assert,
   *  then write it. */
  private applyTerminalProgress94(state: TerminalProgressState): void {
    this.terminalProgressState = state
    this.terminalProgress94Writes += 1
    this.writeTerminalProgress(state)
  }

  /** Commit one OSC 7501 physical record: cache it, count the physical assert,
   *  then write it. */
  private applyProgramStatus(report: ProgramStatus): void {
    this.terminalProgramStatus = report
    this.terminalProgramWrites += 1
    this.writeProgramStatus(report)
  }

  /**
   * Write one effective progress state through the injected terminal. Tern is
   * the only owner of the richer stateful projection (plan §9.3); a terminal
   * that does not implement it fails SOFT to the boolean contract — a paused
   * wait degrades to the working indicator, never to a raw escape write — and
   * a synchronous write failure is contained (the async stream error is
   * already contained by the runner's guarded stdout listener).
   */
  private writeTerminalProgress(state: TerminalProgressState): void {
    try {
      if (this.ternTerminal && this.terminal.setProgressState !== undefined) {
        this.terminal.setProgressState(state)
        return
      }
      this.terminal.setProgress(state !== 'clear')
    } catch {
      // Terminal presentation only: the semantic agent lifecycle continues.
    }
  }

  /**
   * Write one OSC 7501 record through the injected terminal. The protocol has
   * no keepalive and no stateful terminal-side projection: exactly one byte
   * sequence per semantic change, and a synchronous write failure is contained
   * (the async stream error is already contained by the runner's guarded
   * stdout listener).
   */
  private writeProgramStatus(report: ProgramStatus): void {
    try {
      this.terminal.write(programStatusSequence(report))
    } catch {
      // Terminal presentation only: the semantic agent lifecycle continues.
    }
  }
}
