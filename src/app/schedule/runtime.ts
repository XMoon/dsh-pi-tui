/**
 * The Schedule workspace composition entry (S5-PR4): the ONE place that joins
 * the selected backend's Host Schedule port and Session reader with the
 * mounted PiTui surface's screen lease.
 *
 * The controller is created PER OPEN (`/schedule` → one controller → one
 * `TuiApp.openScheduleWorkspace` lease) and disposed when that lease closes.
 * The panel is opened FIRST and the first Host read starts after it, so the
 * workspace paints its loading state instead of waiting on a Host list. No
 * Session is created, no prompt is submitted and no Host write happens before
 * an explicit user intent.
 *
 * @module @xmoon76/dsh-pi-tui/app/schedule/runtime
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { SessionScope } from '../session/scope.ts'
import type { SubmissionComposerPort } from '../submission/composer-port.ts'
import type { SessionSwitchOutcome } from '../session/runtime.ts'
import type { SchedulePort } from '../../runtime/schedule-port.ts'
import type { SessionReader } from '../../runtime/session-reader-port.ts'
import type { TuiApp } from '../../tui-app.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { ScheduleWorkspaceController, type ScheduleOwnedRunner } from './workspace-controller.ts'

/** The composition inputs of ONE `/schedule` open. */
export interface ScheduleWorkspaceOpenDeps {
  readonly port: SchedulePort
  readonly sessionReader: SessionReader
  /** The mounted PiTui surface, or `undefined` while another renderer owns the terminal. */
  readonly app: () => TuiApp | undefined
  /** The app-owned owned-task entry (its diagnostics stay attached). */
  readonly runOwned: ScheduleOwnedRunner
  /** Capture the current Session scope synchronously before any roster read. */
  readonly captureSessionSwitch: () => (sessionId: string) => Promise<SessionSwitchOutcome>
  /** Prefill the live main composer AFTER the `/schedule` lease is released. */
  readonly prefillComposer?: (prompt: string) => void
}

/** The one captured-scope switch closure used by the Schedule composition. */
export function captureScheduleSessionSwitch(
  captureScope: () => SessionScope,
  switchSessionOutcome: (sessionId: string, expectedScope: SessionScope) => Promise<SessionSwitchOutcome>,
): () => (sessionId: string) => Promise<SessionSwitchOutcome> {
  return () => {
    const scope = captureScope()
    return sessionId => switchSessionOutcome(sessionId, scope)
  }
}

/** The ONE statement of the renderer gap. */
const RENDERER_UNAVAILABLE = 'The schedule workspace is available in the Pi-TUI renderer only.'

/**
 * Open one Schedule workspace over the selected backend. The command handler
 * returns a REAL error when no PiTui surface is mounted (TSP reaches its own
 * capability refusal earlier), and success once the loading panel is leased.
 */
export function openScheduleWorkspace(deps: ScheduleWorkspaceOpenDeps): CommandResult {
  const app = deps.app()
  if (app === undefined) return { kind: 'error', text: RENDERER_UNAVAILABLE }
  let handle: ReturnType<TuiApp['openScheduleWorkspace']> | undefined
  let closed = false
  const controller = new ScheduleWorkspaceController({
    port: deps.port,
    sessionReader: deps.sessionReader,
    runOwned: deps.runOwned,
    captureSessionSwitch: deps.captureSessionSwitch,
    closeWorkspace: () => { handle?.close() },
  })
  try {
    const openedHandle = app.openScheduleWorkspace({
      snapshot: () => controller.snapshot(),
      dispatch: intent => controller.dispatch(intent),
      // The lease is gone for ANY reason (user Esc, blocking owner, session
      // switch, app teardown): the controller stops publishing and drops its
      // subscriptions. A dispatched Host write is never cancelled here.
      onClose: () => {
        closed = true
        controller.dispose()
      },
      onUseRecommendation: (prompt) => {
        if (closed || handle === undefined) return
        handle.close()
        if (!closed) return
        deps.prefillComposer?.(prompt)
      },
    })
    handle = openedHandle
    // The subscription is owned by this open; `controller.dispose()` (from the
    // lease's onClose) clears every listener, so it cannot outlive the screen.
    controller.subscribe(() => openedHandle.update(controller.snapshot()))
    // The panel is leased and paints its loading state; the first authoritative
    // read starts only now, inside the same failure-cleanup boundary.
    controller.open()
  } catch (error) {
    // A refused lease (another workspace owns the terminal, a blocking modal is
    // open) or a failed subscription is a real, displayable refusal: close any
    // lease that mounted so it cannot leave a permanent loading panel behind.
    try {
      handle?.close()
    } finally {
      controller.dispose()
    }
    return { kind: 'error', text: safeErrorMessage(error) }
  }
  return { kind: 'success' }
}

/** Append a recommendation prompt to the live main composer draft without
 *  silently overwriting text the user has not sent yet. */
export function prefillScheduleComposer(
  composer: Pick<SubmissionComposerPort, 'getDraft' | 'setEditorText' | 'mainDraft'>,
  prompt: string,
): void {
  const existing = composer.mainDraft?.() ?? composer.getDraft()
  composer.setEditorText(existing.trim() === '' ? prompt : `${existing}\n\n${prompt}`)
}
