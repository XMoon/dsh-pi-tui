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

test('locked companion /side allows only quote and rejects list, bare side, and prompt without exposing a main-return shortcut', async () => {
  const registered = new Map<string, { input?: { hint: string }; handler: (inv: { rawInput: string }) => unknown }>()
  const calls: string[] = []
  const notices: Array<{ text: string; kind?: string }> = []
  const runner = {
    app: undefined,
    activeSide: () => undefined,
    sidechatControl: {
      openNewSide: async () => { calls.push('new'); return { kind: 'success' as const } },
      openNewSideWithPrompt: async () => { calls.push('prompt'); return { kind: 'success' as const } },
      exitSideToMain: () => { calls.push('exit'); return { kind: 'success' as const } },
      quoteSideToMain: async () => { calls.push('quote'); return { kind: 'success' as const, text: 'Quoted' } },
      toggleSide: async () => { calls.push('toggle'); return { kind: 'success' as const } },
      openSideList: () => { calls.push('list'); return { kind: 'success' as const } },
    },
  }
  createSideCommands({
    runner: runner as unknown as Pick<TuiCommandRunner, 'activeSide' | 'sidechatControl' | 'app'>,
    registerTuiCommand: definition => { registered.set(definition.name, definition as never) },
    lockedCompanion: true,
    notifyOutcome: (text, kind) => { notices.push({ text, kind }) },
  }).registerSide()
  const side = registered.get('side')!
  assert.equal(side.input?.hint, 'quote')
  assert.deepEqual(await side.handler({ rawInput: ' quote ' }), { kind: 'success', text: 'Quoted' })
  for (const raw of ['list', '', 'hello side']) {
    const result = await side.handler({ rawInput: raw }) as { kind: string; text?: string }
    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /locked to this companion pane/u)
    assert.equal((result.text ?? '').includes('Ctrl+G'), false)
  }
  assert.deepEqual(calls, ['quote'])
  assert.deepEqual(notices[0], { text: 'Quoted', kind: 'info' })
  assert.equal(notices.filter(notice => notice.kind === 'error'
    && notice.text.includes('locked to this companion pane')).length, 3,
  'locked companion refusals are visibly reported, not silently returned')
})
