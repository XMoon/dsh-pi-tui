/**
 * Test wrapper for {@link registerTuiCommands}.
 * @module @xmoon76/dsh-pi-tui/test/support/register-tui-commands
 */

import { registerTuiCommands, type InitialCommandCatalog, type TuiCommandRunner } from '../../src/commands.ts'
import type { PresetPresentation } from '../../src/app/command/preset-presentation.ts'

export function registerTuiCommandsWithDirectSeams(
  runner: TuiCommandRunner,
  initial?: InitialCommandCatalog,
  presetPresentation?: PresetPresentation,
): ReturnType<typeof registerTuiCommands> {
  const registered = registerTuiCommands(runner, initial, undefined, undefined, presetPresentation)
  const mirror = runner.commandRegistry as { register?: (def: unknown) => (() => void) | void } | undefined
  if (typeof mirror?.register === 'function') {
    for (const def of runner.clientCommands?.list() ?? []) {
      try {
        mirror.register(def)
      } catch {
        // Ignore duplicate registrations when a test already seeded the same command name.
      }
    }
  }
  return registered
}
