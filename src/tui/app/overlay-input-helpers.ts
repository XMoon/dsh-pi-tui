/**
 * Overlay and input helpers: editor input-event normalization, overlay option
 * mapping, blocking-presentation rollback, abort bindings, terminal command
 * extraction and local-shell presentation strings. Owned by the TUI surface
 * (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/overlay-input-helpers
 */

import type { OverlayOptions } from '@xmoon76/pi-tui'
import { normalizeInputEvent } from '../../extension/internal/input-events.ts'
import type { EditorInputEvent, TuiOverlayOptions } from '../../extension/public-types.ts'
import { runSyncDisposalStepsWithPrimary } from '../../runtime/process/disposal.ts'
import { cancellationError } from '../../runtime/process/tasks.ts'
import { DELIVERED_FILES_TEXT_SELECTION_INSETS } from '../../tui/deliverables/overlay-size.ts'
import { APP_KEYBINDINGS } from '../../tui/keybindings/definitions.ts'
import { formatKeyId } from '../../tui/keybindings/hints.ts'
import type { LeaderStateMachine } from '../../tui/keybindings/leader.ts'
import { parseCallPreview } from '../../tui/transcript/tool-presentation.ts'
import type { QuestionState, TuiQuestionAnswer } from './types.ts'

/**
 * P1-5: normalize raw terminal input into a SEMANTIC editor input event
 * (the ONLY input shape a plugin editor ever sees — never raw terminal
 * bytes). Terminal protocol decoding (legacy + Kitty CSI-u +
 * modifyOtherKeys encodings) happens HERE in the host; a plugin editor
 * behaves identically on every terminal.
 *
 * Classification:
 * - bracketed paste (`\x1b[200~...\x1b[201~`, the fork re-wraps pastes
 *   this way) → `{ kind: 'paste', text }`;
 * - one key press (parseKey resolves legacy/CSI-u/modifyOtherKeys) →
 *   `{ kind: 'key', key: NormalizedKey }`;
 * - a plain printable run (multi-char chunk that is not a single key) →
 *   `{ kind: 'text', text }`;
 * - anything else (unparseable control sequences) → undefined (the host
 *   keeps it; a plugin editor never sees it).
 */
export function editorInputEventOf(data: string): EditorInputEvent | undefined {
  // Phase 2: ONE shared classification (extension/internal/input-events.ts)
  // serves the editor channel, the advanced captures and the advanced
  // interactive components — never two decoders that can drift.
  return normalizeInputEvent(data)
}

/** Map the public overlay options onto the host's mount options. */
export function overlayOptionsOf(options: TuiOverlayOptions): OverlayOptions {
  return {
    ...(options.width === undefined ? {} : { width: options.width }),
    ...(options.minWidth === undefined ? {} : { minWidth: options.minWidth }),
    ...(options.maxHeight === undefined ? {} : { maxHeight: options.maxHeight }),
    ...(options.anchor === undefined ? {} : { anchor: options.anchor }),
    ...(options.offsetX === undefined ? {} : { offsetX: options.offsetX }),
    ...(options.offsetY === undefined ? {} : { offsetY: options.offsetY }),
    ...(options.row === undefined ? {} : { row: options.row }),
    ...(options.col === undefined ? {} : { col: options.col }),
    ...(options.margin === undefined ? {} : { margin: options.margin }),
    nonCapturing: options.nonCapturing === true,
  }
}

/**
 * Phase 3A / PR-B: roll back the blocking owner of a presentation whose
 * optional-tenant park threw, then propagate the PRIMARY failure — the
 * failure is aggregated with a rollback failure, the same contract
 * `runSyncDisposalSteps` uses. The owner must never stay half-committed: a
 * stale caller cleanup failure would otherwise leave an unpresented Question
 * / Save / Approval blocking every later request.
 * @param primary - the failure that truncated the park.
 * @param steps - the owner's rollback obligations.
 */
export function rollbackBlockingPresentation(primary: unknown, steps: readonly (() => void)[]): never {
  // Collect the rollback failures the SAME way every other disposal batch
  // does — ONE entry per thrown value, in step order — and keep BOTH the
  // primary failure and every rollback value by IDENTITY. A user-thrown
  // `AggregateError` is a single thrown value and is never flattened into its
  // `.errors` (that would replace what the caller actually threw).
  runSyncDisposalStepsWithPrimary('blocking presentation rollback', primary, steps)
}

/**
 * Phase 3A / PR-B: release one failed interactive state's `abort` binding.
 * That state is about to leave every owner slot (its presentation never
 * happened), so this rollback is the LAST chance to unbind the caller's
 * signal: nothing else would ever settle it, and the final disposal must not
 * inherit a live listener.
 */
export function releaseAbortBinding(state: { onAbort?: () => void; signal?: AbortSignal }): void {
  if (state.onAbort !== undefined && state.signal !== undefined) {
    state.signal.removeEventListener('abort', state.onAbort)
  }
}

/** The bash/pwsh command from the raw args ('' when not a terminal call). */
export function terminalCommand(name: string, argsRaw: string): string {
  const call = parseCallPreview(name, argsRaw)
  return call?.kind === 'bash' ? call.command : ''
}

/** The shell prompt token for a terminal tool (pwsh renders `PS> `). */
export function shellPrompt(name: string): string {
  return name === 'pwsh' ? 'PS> ' : '$ '
}

/** The ONE settled fact the folded shell card paints: an authoritative
 * terminal marker when present, otherwise the first diagnostic line. */
export function localShellOutcomeSummary(body: string, status: 'running' | 'ok' | 'error'): string {
  const lines = body.split('\n').map(line => line.trim()).filter(line => line !== '')
  const marker = [...lines].reverse().find(line => /^\[(?:exit \d+|signal [A-Z0-9_]+|timed out)\]$/u.test(line)
    || line === 'sandbox denied'
    || line === 'stdout truncated'
    || line === 'stderr truncated')
  if (marker !== undefined) return marker
  if (status === 'error') return lines[0] ?? ''
  return lines.at(-1) ?? ''
}

/** Whether the expanded body carries more than the single summary fact. */
export function localShellHasHiddenBody(body: string, summary: string): boolean {
  const meaningful = body.split('\n').map(line => line.trim()).filter(line => line !== '')
  return meaningful.length > 1 || meaningful.some(line => line !== summary)
}

/** The M6 which-key hint: the pending leader sequence and its
 * completions (the footer wraps/truncates long lists). */
export function leaderHint(leader: LeaderStateMachine): string {
  const completions = leader.leaderBindings
    .map(binding => `${formatKeyId(binding.key)}: ${APP_KEYBINDINGS[binding.action]?.description ?? binding.action}`)
  return `Leader: waiting for key — ${completions.join(' · ')} (Esc cancels)`
}

/**
 * The ONE overlay-options assembly of the Delivered files modal: the frozen
 * geometry plus the text-selection opt-in. Every mount path (initial mount,
 * fullscreen remount and resize rebind) goes through THIS function so a
 * projection can never be repainted without the opt-in, and no OTHER overlay
 * can acquire it by accident (dsh-pi-tui divergence X068).
 */
export function deliveredFilesOverlayOptions(
  size: { width: number; maxHeight: number; margin: number | undefined },
): OverlayOptions {
  return {
    width: size.width,
    maxHeight: size.maxHeight,
    textSelectionInsets: DELIVERED_FILES_TEXT_SELECTION_INSETS,

  }
}

/** Resolve or reject the settled promise (exactly once, by construction). */
export function settle(state: QuestionState, answers: TuiQuestionAnswer[] | undefined): void {
  if (answers === undefined) {
    state.reject(cancellationError('question flow cancelled'))
  } else {
    state.resolve(answers)
  }
}
