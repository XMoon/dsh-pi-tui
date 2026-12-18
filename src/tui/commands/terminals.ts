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

type TerminalsCommandRunner = Pick<TuiCommandRunner, 'terminal' | 'currentSessionId'>

export interface TerminalsCommandDeps {
  readonly app: TuiApp
  readonly runner: TerminalsCommandRunner
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly registerTuiCommand: RegisterTuiCommand
}

export function registerTerminalsCommand(deps: TerminalsCommandDeps): void {
  const { app, runner, notify, registerTuiCommand } = deps
  const port: TerminalPort = runner.terminal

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
      return app.openTerminalsOverlay({
        sessionId,
        port,
        attachTerminal: terminalId => app.runExclusiveTerminal(() =>
          runTerminalAttach({ port, sessionId, terminalId })),
        notify,
      })
    },
  })
}
