/**
 * `/terminals` — the PiTui-only entry into the Session terminal manager
 * overlay.
 *
 * The command is sessionless and argument-free. It never creates a Session:
 * without a live Session it gives an informational notice and returns. Attach
 * runs through the app's exclusive-terminal primitive so it shares the exact
 * surface suspension/latch contract with `$EDITOR`.
 *
 * @module @xmoon76/dsh-pi-tui/tui/commands/terminals
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { RegisterTuiCommand, TuiCommandRunner } from '../../commands.ts'
import type { TuiApp } from '../../tui-app.ts'
import type { TerminalPort } from '../../runtime/terminal-port.ts'
import { runTerminalAttach } from '../terminal/attach-session.ts'
import type {
  TerminalsAttachOutcome,
  TerminalsOverlayOpenOptions,
} from '../components/terminals-overlay.ts'
import {
  fullscreenOnlyCompanionRouter,
  type CompanionOpenRouter,
  type CompanionTargetSpec,
} from '../../app/companion/open-router.ts'

type TerminalsCommandRunner = Pick<TuiCommandRunner, 'terminal' | 'currentSessionId'>

export interface TerminalsCommandDeps {
  readonly app: TuiApp
  readonly runner: TerminalsCommandRunner
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly registerTuiCommand: RegisterTuiCommand
  readonly companionRouter?: CompanionOpenRouter
}

export function registerTerminalsCommand(deps: TerminalsCommandDeps): void {
  const { app, runner, notify, registerTuiCommand } = deps
  const port: TerminalPort = runner.terminal
  const router = deps.companionRouter ?? fullscreenOnlyCompanionRouter

  registerTuiCommand({
    name: 'terminals',
    description: 'Manage session terminals',
    handler: async (invocation): Promise<CommandResult> => {
      if (invocation.rawInput.trim() !== '') {
        return { kind: 'error', text: '/terminals does not take arguments.' }
      }
      const sessionId = runner.currentSessionId
      if (sessionId === undefined) {
        notify('No active session. Start or open a session before managing terminals.', 'info')
        return { kind: 'success' }
      }
      const attachTerminal: TerminalsOverlayOpenOptions['attachTerminal'] = async (terminalId, options) => {
        if (runner.currentSessionId !== sessionId) {
          return { kind: 'pane', result: { kind: 'deduped-in-flight' } }
        }
        let fullscreenOutcome:
          | { readonly ok: true; readonly value: Awaited<ReturnType<typeof runTerminalAttach>> }
          | { readonly ok: false }
          | undefined
        let skippedStale = false
        const spec: CompanionTargetSpec = {
          targetKey: `terminal:${sessionId}:${terminalId}`,
          slotClass: 'interactive',
          title: options?.title ?? 'Terminal',
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          payload: { kind: 'terminal', sessionId, terminalId },
          openFullscreen: async () => {
            if (runner.currentSessionId !== sessionId) {
              skippedStale = true
              return
            }
            fullscreenOutcome = await app.runExclusiveTerminal(() =>
              runTerminalAttach({ port, sessionId, terminalId }))
          },
        }
        const result = await router.open(spec, { forceFullscreen: options?.forceFullscreen })
        if (skippedStale) {
          return { kind: 'pane', result: { kind: 'deduped-in-flight' } } satisfies TerminalsAttachOutcome
        }
        if (result.kind === 'opened-fullscreen') {
          if (fullscreenOutcome === undefined) {
            throw new Error('companion terminal opened fullscreen without attaching')
          }
          return { kind: 'fullscreen', outcome: fullscreenOutcome }
        }
        return { kind: 'pane', result }
      }
      return app.openTerminalsOverlay({
        sessionId,
        port,
        attachTerminal,
        notify,
        canSplitRight: () => router.canSplitRight(),
      })
    },
  })
}
