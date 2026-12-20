/**
 * `/side` — start, manage and return from the fullscreen side conversation.
 *
 * The command is only a thin typed entry over the application's
 * SideSurfaceController (`runner.sidechatControl`): every lifecycle, write
 * fence, archive decision and toggle belongs to that owner. `/side quote`
 * reuses the controller's completed-reply extraction and the shared
 * action-card fence stripper.
 *
 * @module @xmoon76/dsh-pi-tui/tui/commands/side
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { RegisterTuiCommand, TuiCommandRunner } from '../../commands.ts'

type SideCommandRunner = Pick<TuiCommandRunner, 'activeSide' | 'sidechatControl' | 'app'>

export interface SideCommandDeps {
  runner: SideCommandRunner
  registerTuiCommand: RegisterTuiCommand
}

/** Register `/side`, `/back` and the `/main` alias. */
export function createSideCommands(deps: SideCommandDeps): {
  registerSide(): void
  registerBack(): void
} {
  const { runner, registerTuiCommand } = deps

  const registerSide = (): void => {
    registerTuiCommand({
      name: 'side',
      description: 'Start a side conversation, or quote its reply back to the main draft',
      input: { hint: '[prompt|quote|list]' },
      handler: async (invocation): Promise<CommandResult> => {
        const control = runner.sidechatControl
        if (control === undefined) {
          return { kind: 'error', text: 'Side conversations are unavailable in this composition.' }
        }
        const raw = invocation.rawInput.trim()
        if (raw === 'list') {
          return {
            kind: 'success',
            text: 'Side list is not available yet — the Session Hub overlay will add it in a later update.',
          }
        }
        if (raw === 'quote') {
          return control.quoteSideToMain()
        }
        if (runner.activeSide?.() !== undefined) {
          const hint = runner.app?.keybindingsManager().keyHint('app.side.toggle') ?? ''
          const returnHint = hint === '' ? '/back' : `${hint} or /back`
          return {
            kind: 'error',
            text: `Already in a side conversation; side conversations cannot be nested. Use ${returnHint} to return to main.`,
          }
        }
        if (raw === '') return control.openNewSide()
        return control.openNewSideWithPrompt(raw)
      },
    })
  }

  const registerBack = (): void => {
    registerTuiCommand({
      name: 'back',
      description: 'Leave a side conversation or subagent viewer and return to the main conversation',
      aliases: ['main'],
      handler: (invocation): CommandResult => {
        if (invocation.rawInput.trim() !== '') {
          return { kind: 'error', text: 'The /back command does not accept arguments.' }
        }
        const control = runner.sidechatControl
        if (control === undefined) {
          return { kind: 'error', text: 'Side conversations are unavailable in this composition.' }
        }
        return control.exitSideToMain()
      },
    })
  }

  return { registerSide, registerBack }
}
