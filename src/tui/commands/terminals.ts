/**
 * `/terminals` (alias `/term`) — the PiTui-only entry into the Session Hub
 * Terminals tab.
 *
 * The command is sessionless and argument-free. It never creates a Session:
 * the Session Hub coordinator answers without a live Session and owns every
 * terminal operation through the shared Host terminal controller port.
 *
 * @module @xmoon76/dsh-pi-tui/tui/commands/terminals
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { RegisterTuiCommand } from '../../commands.ts'

export interface TerminalsCommandDeps {
  readonly openTerminals: () => CommandResult
  readonly registerTuiCommand: RegisterTuiCommand
}

export function registerTerminalsCommand(deps: TerminalsCommandDeps): void {
  deps.registerTuiCommand({
    name: 'terminals',
    aliases: ['term'],
    description: 'Manage session terminals',
    handler: (invocation): CommandResult => {
      if (invocation.rawInput.trim() !== '') {
        return { kind: 'error', text: '/terminals does not take arguments.' }
      }
      return deps.openTerminals()
    },
  })
}
