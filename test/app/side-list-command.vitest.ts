/**
 * `/side list` command policy + entry wiring (PR4).
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SESSIONLESS_COMMANDS } from '../../src/domain/command/policy.ts'
import { createSideCommands } from '../../src/tui/commands/side.ts'
import type { TuiCommandRunner } from '../../src/commands.ts'
import type { CommandResult } from '@deepseek-ai/dsh-commands'

test('/side is sessionless so /side list answers before creating an empty Session', () => {
  assert.equal(SESSIONLESS_COMMANDS.has('side'), true)
})

test('/side list forwards the coordinator result without opening or forking a side conversation', async () => {
  const registered = new Map<string, { handler: (inv: { rawInput: string }) => unknown }>()
  const calls: string[] = []
  const result: CommandResult = { kind: 'error', text: 'No active session.' }
  const runner = {
    app: undefined,
    activeSide: () => undefined,
    sidechatControl: {
      openNewSide: async () => { calls.push('new'); return { kind: 'success' as const } },
      openNewSideWithPrompt: async () => { calls.push('prompt'); return { kind: 'success' as const } },
      exitSideToMain: () => { calls.push('exit'); return { kind: 'success' as const } },
      quoteSideToMain: async () => { calls.push('quote'); return { kind: 'success' as const } },
      toggleSide: async () => { calls.push('toggle'); return { kind: 'success' as const } },
      openSideList: () => { calls.push('list'); return result },
    },
  }
  createSideCommands({
    runner: runner as unknown as Pick<TuiCommandRunner, 'activeSide' | 'sidechatControl' | 'app'>,
    registerTuiCommand: (definition) => { registered.set(definition.name, definition as never) },
  }).registerSide()
  const listed = await registered.get('side')!.handler({ rawInput: ' list ' })
  assert.equal(listed, result, 'the command returns the coordinator’s CommandResult verbatim')
  assert.deepEqual(calls, ['list'])
})

test('/side list in a composition without the Session Hub entry reports unavailable, not a placeholder', async () => {
  const registered = new Map<string, { handler: (inv: { rawInput: string }) => unknown }>()
  const runner = {
    app: undefined,
    activeSide: () => undefined,
    sidechatControl: undefined,
  }
  createSideCommands({
    runner: runner as unknown as Pick<TuiCommandRunner, 'activeSide' | 'sidechatControl' | 'app'>,
    registerTuiCommand: (definition) => { registered.set(definition.name, definition as never) },
  }).registerSide()
  const listed = await registered.get('side')!.handler({ rawInput: 'list' }) as { kind: string; text?: string }
  assert.equal(listed.kind, 'error')
  assert.match(listed.text ?? '', /unavailable/)
})
