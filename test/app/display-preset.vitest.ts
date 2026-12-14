/** Persisted display precedence and shared live presentation authority. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { FOCUS_MODE_PROMPT } from '../../src/domain/communication/focus.ts'
import { installFocusSection, liveDisplayTurnPolicy, type SystemPromptLike } from '../../src/app/agent/prompt-sections.ts'
import { StatusStore } from '../../src/domain/status/store.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import {
  resolveDisplayPreset,
  type DisplayState,
} from '../../src/domain/display/preset.ts'

test('canonical persistence wins over legacy Focus for every recognized preset', () => {
  assert.deepEqual(resolveDisplayPreset({ displayPreset: 'focus', focusMode: 'off' }), {
    preset: 'focus', canonicalize: false, source: 'canonical',
  })
  assert.deepEqual(resolveDisplayPreset({ displayPreset: 'full', focusMode: 'on' }), {
    preset: 'full', canonicalize: false, source: 'canonical',
  })
  assert.deepEqual(resolveDisplayPreset({ displayPreset: 'compact', focusMode: 'on' }), {
    preset: 'compact', canonicalize: false, source: 'canonical',
  })
  assert.deepEqual(resolveDisplayPreset({ displayPreset: 'garbage', focusMode: 'on' }), {
    preset: 'full', canonicalize: true, source: 'invalid-canonical',
  })
})

test('a live display change drives the same prompt and footer authority, with no duplicate change', async () => {
  const displayState: DisplayState = { preset: 'full' }
  const statusStore = new StatusStore()
  const sections: Array<{ text: string | (() => string) }> = []
  const systemPrompt = {
    section: (section: { text: string | (() => string) }) => { sections.push(section); return () => {} },
  } as unknown as SystemPromptLike
  const disposePrompt = installFocusSection(systemPrompt, liveDisplayTurnPolicy(displayState))
  assert.ok(disposePrompt !== undefined)
  let notifications = 0
  const unsubscribe = statusStore.subscribe(() => { notifications += 1 })
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState, statusStore })
  const promptText = () => {
    const text = sections[0]?.text
    return typeof text === 'function' ? text() : text ?? ''
  }
  try {
    app.start()
    await vt.waitForRender()
    assert.equal(promptText(), '')
    assert.equal(statusStore.snapshot().interaction.displayPreset, 'full')
    assert.deepEqual(app.setDisplayPreset('focus'), { kind: 'applied', preset: 'focus' })
    assert.equal(displayState.preset, 'focus')
    assert.equal(promptText(), FOCUS_MODE_PROMPT)
    assert.equal(app.isFocusModeEnabled(), true)
    assert.equal(statusStore.snapshot().interaction.displayPreset, 'focus')
    await vt.waitForRender()
    const before = notifications
    assert.deepEqual(app.setDisplayPreset('compact'), { kind: 'applied', preset: 'compact' })
    assert.equal(displayState.preset, 'compact')
    assert.equal(promptText(), '')
    assert.equal(app.isFocusModeEnabled(), false)
    assert.equal(statusStore.snapshot().interaction.displayPreset, 'compact')
    assert.ok(notifications > before, 'the changed preset must notify the footer')
    await vt.waitForRender()
    const unchanged = statusStore.revision()
    assert.deepEqual(app.setDisplayPreset('compact'), { kind: 'unchanged', preset: 'compact' })
    assert.equal(statusStore.revision(), unchanged, 're-applying the same preset must not republish status')
    assert.deepEqual(app.setDisplayPreset('full'), { kind: 'applied', preset: 'full' })
    assert.equal(promptText(), '')
    assert.equal(statusStore.snapshot().interaction.displayPreset, 'full')
    assert.equal(sections.length, 1, 'one prompt registration serves all live changes')
  } finally {
    unsubscribe()
    disposePrompt()
    app.dispose()
  }
})
