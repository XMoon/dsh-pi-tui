/**
 * `/auto-resume` — the PiTui-only entry into the optional official Host
 * Session auto-resume decision overlay.
 *
 * The command is sessionless and argument-free. It reads the current semantic
 * port snapshot; an unavailable snapshot re-probes once through `refresh()`
 * (covering a bundle hot-enabled via /plugins). It never creates a Session,
 * never submits a prompt and never opens an empty overlay: unavailable and
 * empty states are single informational notices.
 *
 * @module @xmoon76/dsh-pi-tui/tui/commands/auto-resume
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { RegisterTuiCommand, TuiCommandRunner } from '../../commands.ts'
import type { TuiApp } from '../../tui-app.ts'
import type { SessionScope } from '../../app/session/scope.ts'
import type { SessionSwitchOutcome } from '../../app/session/runtime.ts'
import type { SessionAutoResumePort } from '../../runtime/session-auto-resume-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import { sanitizeDisplayText } from '../presentation/terminal-text.ts'

type AutoResumeCommandRunner = Pick<
  TuiCommandRunner,
  | 'sessionAutoResume'
  | 'activeSide'
  | 'sidechatControl'
  | 'diag'
  | 'currentSessionId'
  | 'signal'
  | 'captureSessionScope'
  | 'supersedeFirstActivation'
  | 'switchSessionOutcome'
  | 'switchSession'
>

export interface AutoResumeCommandDeps {
  readonly app: TuiApp
  readonly runner: AutoResumeCommandRunner
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly registerTuiCommand: RegisterTuiCommand
}

export function registerAutoResumeCommand(deps: AutoResumeCommandDeps): void {
  const { app, runner, notify, registerTuiCommand } = deps
  const port: SessionAutoResumePort = runner.sessionAutoResume

  const switchSessionOutcome = (sessionId: string, scope: SessionScope): Promise<SessionSwitchOutcome> => {
    if (runner.switchSessionOutcome !== undefined) return runner.switchSessionOutcome(sessionId, scope)
    return runner.switchSession(sessionId, scope).then(
      error => error === undefined
        ? { kind: 'committed' as const, sessionId }
        : { kind: 'failed' as const, message: error },
    )
  }

  const openSession = (sessionId: string): void => {
    if (runner.activeSide?.() !== undefined) {
      runner.sidechatControl?.exitSideToMain({ restoreMainDraft: false })
    }
    const scope = runner.captureSessionScope()
    runner.supersedeFirstActivation?.('navigation')
    app.closeAutoResumeOverlay()
    runOwned('auto-resume open session', () => switchSessionOutcome(sessionId, scope), {
      diag: runner.diag,
      sessionId: () => sessionId,
      isCancellation: () => runner.signal.aborted,
      onResult: (outcome) => {
        if (outcome.kind === 'failed' || outcome.kind === 'indeterminate') {
          notify(sanitizeDisplayText(outcome.message), 'error')
        }
      },
      onError: (error) => {
        notify(`auto-resume open session failed: ${sanitizeDisplayText(safeErrorMessage(error))}`, 'error')
      },
    })
  }

  registerTuiCommand({
    name: 'auto-resume',
    description: 'Review and manage interrupted session auto-resume',
    handler: async (invocation): Promise<CommandResult> => {
      if (invocation.rawInput.trim() !== '') {
        return { kind: 'error', text: '/auto-resume does not take arguments.' }
      }
      let snapshot = port.getSnapshot()
      if (snapshot.availability === 'unavailable') {
        snapshot = await port.refresh(invocation.signal)
      }
      if (invocation.signal.aborted) return { kind: 'success' }
      if (snapshot.availability === 'unavailable') {
        notify('Session auto-resume is not enabled on the Host. Enable @deepseek-ai/dsh-session-auto-resume via /plugins.', 'info')
        return { kind: 'success' }
      }
      const { view } = snapshot
      if (view === null || (view.items.length === 0 && view.earlierRuns.length === 0)) {
        notify('No interrupted sessions or unclosed auto-resume reports.', 'info')
        return { kind: 'success' }
      }
      return app.openAutoResumeOverlay({ port, openSession })
    },
  })
}
