/**
 * `/worktree` — the Client-local entry into the Main Session Worktree
 * controls.
 *
 * The command is presentation-only: it delegates through the runner facade
 * to the application-level Worktree controller, creates no Session, sends no
 * prompt and performs no Host write itself. The controller owns the shared
 * admission gate and every explicit Host action.
 *
 * @module @xmoon76/dsh-pi-tui/tui/commands/worktree
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { RegisterTuiCommand, TuiCommandRunner } from '../../commands.ts'

type WorktreeCommandRunner = Pick<TuiCommandRunner, 'openWorktree' | 'worktreeAvailable'>

export interface WorktreeCommandDeps {
  readonly runner: WorktreeCommandRunner
  readonly registerTuiCommand: RegisterTuiCommand
}

export function registerWorktreeCommand({ runner, registerTuiCommand }: WorktreeCommandDeps): void {
  registerTuiCommand({
    name: 'worktree',
    description: 'Manage Main Session worktree',
    handler: (invocation): CommandResult => {
      if (invocation.rawInput.trim() !== '') {
        return { kind: 'error', text: 'The /worktree command does not accept arguments.' }
      }
      if (runner.worktreeAvailable?.() !== true) {
        return { kind: 'error', text: 'Worktree is unavailable for the current session' }
      }
      return runner.openWorktree?.() ?? {
        kind: 'error',
        text: 'Worktree is unavailable for the current session',
      }
    },
  })
}
