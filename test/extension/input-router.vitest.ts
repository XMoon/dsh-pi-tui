/**
 * M6 InputRouter tests (plan §11): the host-owned precedence ladder and
 * normalized-key plugin bindings.
 *
 * Gates:
 * - Kitty press/repeat/release filtered BEFORE everything (a plugin never
 *   sees a protocol artifact);
 * - capturing question/approval own input before plugins;
 * - reserved Host lifecycle keys cannot be preempted by plugins;
 * - a plugin binding receives ONLY the normalized key → SEMANTIC action
 *   (never raw input);
 * - plain printable keys never fire a plugin binding (typing wins);
 * - non-capturing plugin bindings fire LAST, only when nothing earlier
 *   consumed the input.
 * @module @xmoon76/dsh-pi-tui/input-router.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { InputRouter } from '../../src/tui/interaction/input-router.ts'
import type { NormalizedKey, TuiAction } from '../../src/extension/public-types.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
})

/** The default context: NO host action resolves anything (the effective
 * keymap is empty) — so no key is runtime-reserved. Tests that need the
 * OLD reserved behavior pass `hostResolves` explicitly. */
function context(overrides: Partial<Parameters<InputRouter['route']>[1]> = {}): Parameters<InputRouter['route']>[1] {
  return {
    questionActive: false,
    approvalActive: false,
    viewerInputMode: 'none',
    hasOverlay: false,
    searchActive: false,
    hostResolves: () => false,
    ...overrides,
  }
}

function router(): InputRouter {
  return new InputRouter()
}

function noBindings(): (key: NormalizedKey) => TuiAction | undefined {
  return () => undefined
}

test('InputRouter: Kitty release/repeat events are protocol artifacts, never seen by plugins', () => {
  const r = router()
  let calls = 0
  const binding = (): TuiAction => { calls += 1; return 'open-search' }
  for (const event of ['\x1b[120;7:3u', '\x1b[120;7:2u']) {
    assert.equal(r.route(event, context(), binding).kind, 'protocol')
  }
  assert.equal(calls, 0)
  assert.equal(r.route('\x1b[120;7u', context(), binding).kind, 'plugin-action')
  assert.equal(calls, 1)
})

test('InputRouter: a question flow owns input before plugins', () => {
  const r = router()
  let calls = 0
  const binding = (): TuiAction => { calls += 1; return 'open-search' }
  assert.equal(r.route('\x1b\x18', context({ questionActive: true }), binding).kind, 'consumed')
  assert.equal(calls, 0)
  assert.equal(r.route('\x1b\x18', context(), binding).kind, 'plugin-action')
  assert.equal(calls, 1)
})

test('InputRouter: an approval prompt owns input before plugins', () => {
  const r = router()
  let calls = 0
  const binding = (): TuiAction => { calls += 1; return 'open-search' }
  assert.equal(r.route('\x1b\x18', context({ approvalActive: true }), binding).kind, 'consumed')
  assert.equal(calls, 0)
  assert.equal(r.route('\x1b\x18', context(), binding).kind, 'plugin-action')
  assert.equal(calls, 1)
})

test('InputRouter: the read-only viewer leaves no route to the editor or plugins', () => {
  const r = router()
  let calls = 0
  const binding = (): TuiAction => { calls += 1; return 'open-search' }
  const locked = context({ viewerInputMode: 'readonly' })
  for (const key of ['a', '\x1b', '\x1b[111;5u', '\x1b\x18']) {
    assert.equal(r.route(key, locked, binding).kind, 'consumed')
  }
  assert.equal(calls, 0)
  assert.equal(r.route('\x1b\x18', context(), binding).kind, 'plugin-action')
  assert.equal(calls, 1)
})

test('InputRouter: the interactive (continuable) viewer keeps the editor live as viewer-editor', () => {
  const r = router()
  const interactive = context({ viewerInputMode: 'continuable' })
  // A printable key is the editor's — but the route NAMES the subagent
  // viewer as the submission target (the semantic difference the router
  // must not hide).
  assert.equal(r.route('a', interactive, noBindings()).kind, 'viewer-editor')
  // An editor-owned non-printable key (arrow, Tab) is viewer-editor too —
  // plugin bindings only claim keys the focused editor DECLINES (the
  // editorAccepts probe).
  assert.equal(r.route('\x1b[A', interactive, noBindings()).kind, 'viewer-editor')
  const probed = context({
    viewerInputMode: 'continuable',
    editorAccepts: () => true,
  })
  assert.equal(r.route('\x1b[A', probed, () => 'open-search' as TuiAction).kind, 'viewer-editor')
  // A chord the editor declines (Ctrl+Alt+X) still consults plugin
  // bindings LAST in the ladder — but its route is NOT viewer-editor.
  const chord = r.route('\x1b\x18', interactive, () => 'open-search' as TuiAction)
  assert.equal(chord.kind, 'plugin-action')
  // Active host keys stay consumed (the HOST consumes Enter and the
  // parent chords — the TuiApp ladder runs BEFORE the router, and the
  // router's action-driven reservation reports them consumed so a plugin
  // can never claim them). In the unit context the host actions are
  // explicit via hostResolves.
  const withHost = context({
    viewerInputMode: 'continuable',
    hostResolves: (data) => data === '\r' || data === '\x1b[13;5u' || data === '\x1b[115;5u',
  })
  assert.equal(r.route('\r', withHost, noBindings()).kind, 'consumed')
  assert.equal(r.route('\x1b[13;5u', withHost, noBindings()).kind, 'consumed')
  assert.equal(r.route('\x1b[115;5u', withHost, noBindings()).kind, 'consumed')
  // With NO active host action the same keys are NOT reserved — they
  // route to the child editor (the remapped-away case).
  assert.equal(r.route('\r', interactive, noBindings()).kind, 'viewer-editor')
})

test('InputRouter: a replacement editor inside the interactive viewer still routes editor-first', () => {
  const r = router()
  const interactive = context({ viewerInputMode: 'continuable', editorReplacement: true })
  let bindingCalls = 0
  const result = r.route('\x1b[120;7u', interactive, () => {
    bindingCalls += 1
    return 'open-search' as TuiAction
  })
  assert.equal(result.kind, 'viewer-editor', 'the replacement editor gets the viewer-editor route first')
  assert.equal(bindingCalls, 0, 'plugin bindings are not consulted before the editor route')
})

test('InputRouter: a key an ACTIVE host action binds is reserved from plugin bindings', () => {
  const r = router()
  const chord = '\x1b\x18'
  const withHost = context({ hostResolves: data => data === chord })
  const binding = (): TuiAction => 'open-search'
  assert.equal(r.route(chord, withHost, binding).kind, 'consumed')
  assert.equal(r.route(chord, context(), binding).kind, 'plugin-action')
  assert.equal(r.route(chord, { ...withHost, hostDeclined: true }, binding).kind, 'plugin-action')
})

test('InputRouter: a plugin binding fires for a normalized non-printable key', () => {
  const r = router()
  let seen: NormalizedKey | undefined
  const result = r.route('\x1b[1;5C', context(), (key) => {
    seen = key
    return 'open-search'
  })
  assert.equal(result.kind, 'plugin-action')
  if (result.kind === 'plugin-action') {
    assert.equal(result.action, 'open-search')
    assert.deepEqual(result.key, { key: 'right', ctrl: true, alt: false, shift: false, super: false })
  }
  assert.deepEqual(seen, { key: 'right', ctrl: true, alt: false, shift: false, super: false })
})

test('InputRouter: plain printable keys never consult plugin bindings (typing wins)', () => {
  const r = router()
  let bindingCalls = 0
  const result = r.route('a', context(), () => {
    bindingCalls += 1
    return 'open-search' as TuiAction
  })
  assert.equal(result.kind, 'editor', 'a plain letter is the editor\'s')
  assert.equal(bindingCalls, 0, 'printable input must not scan plugin bindings')
})

test('InputRouter: overlays keep their keys (a plugin binding does not fire under an overlay)', () => {
  const r = router()
  const result = r.route('\x1b[1;5C', context({ hasOverlay: true }), () => 'open-search' as TuiAction)
  assert.equal(result.kind, 'consumed', 'TuiApp passes consumed overlay keys to the focused overlay component')
})

test('InputRouter: replacement editors get the editor route before plugin bindings', () => {
  const r = router()
  let bindingCalls = 0
  const result = r.route('\x1b[120;7u', context({ editorReplacement: true }), () => {
    bindingCalls += 1
    return 'open-search'
  })
  assert.equal(result.kind, 'editor')
  assert.equal(bindingCalls, 0, 'replacement editor route must not consult plugin bindings')
})

test('InputRouter: search overlay owns its keys', () => {
  const r = router()
  const search = context({ searchActive: true })
  assert.equal(r.route('\x1b', search, noBindings()).kind, 'consumed', 'Esc closes search')
  assert.equal(r.route('\x03', search, noBindings()).kind, 'consumed', 'Ctrl+C closes search (the overlay Input would swallow it otherwise)')
  assert.equal(r.route('\r', search, noBindings()).kind, 'consumed', 'Enter jumps next')
  assert.equal(r.route('\t', search, noBindings()).kind, 'consumed', 'Tab switches the active search scope')
  assert.equal(r.route('\x06', search, noBindings()).kind, 'consumed', 'Ctrl+F switches or toggles View')
  assert.equal(r.route('\x1b[102;6u', search, noBindings()).kind, 'consumed', 'Ctrl+Shift+F switches or toggles Full')
})

test('InputRouter: normalize() returns the public key identity (never raw)', () => {
  const r = router()
  assert.deepEqual(r.normalize('\x1b[A'), { key: 'up', ctrl: false, alt: false, shift: false, super: false })
  assert.deepEqual(r.normalize('\x1b[1;5A'), { key: 'up', ctrl: true, alt: false, shift: false, super: false })
  assert.deepEqual(r.normalize('x'), { key: 'x', ctrl: false, alt: false, shift: false, super: false })
  assert.equal(r.normalize('multi-char'), undefined, 'paste bursts never normalize')
  assert.deepEqual(r.normalize('\x1b'), { key: 'escape', ctrl: false, alt: false, shift: false, super: false }, 'bare Esc is a key')
})

test('InputRouter: CSI-u + modifyOtherKeys normalize (v0.1.8 matrix)', () => {
  const r = router()
  // CSI-u arrows (shift modifier).
  assert.deepEqual(r.normalize('\x1b[1;2A'), { key: 'up', ctrl: false, alt: false, shift: true, super: false })
  // Kitty CSI-u Ctrl+O: the fork's parseKey reports the super bit for the
  // 13 modifier (ctrl+super+o) — the router consumes the fork's
  // normalization verbatim (the host's matchesKey is the routing
  // authority; parseKey is the plugin key identity).
  assert.deepEqual(r.normalize('\x1b[111;13u'), { key: 'o', ctrl: true, alt: false, shift: false, super: true })
  // zellij's super modifier bit (128): the fork's parseKey ignores it and
  // reports the plain arrow (matchesKey likewise — bit 128 is dropped).
  assert.deepEqual(r.normalize('\x1b[1;129B'), { key: 'down', ctrl: false, alt: false, shift: false, super: false })
  // Tab.
  assert.deepEqual(r.normalize('\t'), { key: 'tab', ctrl: false, alt: false, shift: false, super: false })
})

test("InputRouter: '+' normalizes as a base key and bare '+' stays with the editor", () => {
  const r = router()
  assert.deepEqual(r.normalize('+'), { key: '+', ctrl: false, alt: false, shift: false, super: false })
  assert.deepEqual(r.normalize('\x1b+'), { key: '+', ctrl: false, alt: true, shift: false, super: false })
  assert.deepEqual(r.normalize('\x1b[43;5u'), { key: '+', ctrl: true, alt: false, shift: false, super: false })

  let calls = 0
  const binding = (key: NormalizedKey): TuiAction => {
    calls += 1
    assert.equal(key.key, '+')
    return 'open-search'
  }
  assert.equal(r.route('+', context(), binding).kind, 'editor',
    "a bare '+' produces text and must not reach the plugin stage")
  assert.equal(calls, 0)
  const ctrlPlus = r.route('\x1b[43;5u', context(), binding)
  assert.equal(ctrlPlus.kind, 'plugin-action')
  if (ctrlPlus.kind === 'plugin-action') {
    assert.equal(ctrlPlus.action, 'open-search')
    assert.deepEqual(ctrlPlus.key, { key: '+', ctrl: true, alt: false, shift: false, super: false })
  }
  const altPlus = r.route('\x1b+', context(), binding)
  assert.equal(altPlus.kind, 'plugin-action')
  if (altPlus.kind === 'plugin-action') {
    assert.deepEqual(altPlus.key, { key: '+', ctrl: false, alt: true, shift: false, super: false })
  }
  assert.equal(calls, 2)
})

// ── TuiApp integration: a plugin keybinding fires through the host ─────────

test('TuiApp: a throwing plugin action is isolated and reported with its contribution id', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const errors: Array<{ slot: string; id: string; error: unknown }> = []
  const recovered: Array<{ slot: string; id: string }> = []
  let attempts = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onExtensionAction: () => { attempts += 1; if (attempts === 1) throw new Error('action boom') },
    onExtensionError: event => errors.push(event),
    onExtensionRecovered: event => recovered.push(event),
  }, {
    pluginActionFor: key => key.key === 'x' && key.ctrl && key.alt ? 'open-search' : undefined,
    pluginActionIdFor: key => key.key === 'x' && key.ctrl && key.alt ? 'binding-x' : undefined,
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x1b\x18')
  await vt.waitForRender()
  assert.equal(attempts, 1)
  assert.deepEqual(errors.map(error => ({ slot: error.slot, id: error.id, message: String(error.error) })), [
    { slot: 'keybinding', id: 'binding-x', message: 'Error: action boom' },
  ])
  vt.sendInput('\x1b\x18')
  await vt.waitForRender()
  assert.equal(attempts, 2)
  assert.deepEqual(recovered, [{ slot: 'keybinding', id: 'binding-x' }])
  app.stop()
})

test('TuiApp: host-routed typing updates the visible editor immediately', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()

  const seat = app.seatEditorForTest()
  const originalGetText = seat.getText
  let getTextCalls = 0
  seat.getText = () => {
    getTextCalls += 1
    return originalGetText()
  }
  vt.sendInput('a')
  await vt.waitForRender()

  // One read is the existing host-editor onChange notification snapshot;
  // routing must not add another draft read. The visible frame must still
  // contain the character because the host route returns undefined and lets
  // pi-tui dispatch to the focused editor and schedule its repaint.
  assert.equal(getTextCalls, 1, 'routing a printable key must not add a duplicate draft read')
  assert.equal(app.getDraft(), 'a')
  assert.ok(vt.getViewport().some(line => line.includes('a')), 'typed text must be painted immediately')
  app.stop()
})

// ── TuiApp integration: reserved keys never fire through the real path ─────

test('TuiApp: an untracked keybinding error is not reported under the key name', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const errors: unknown[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onExtensionError: event => errors.push(event),
  }, {
    pluginActionFor: () => { throw new Error('resolver boom') },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x1b\x18')
  await vt.waitForRender()
  assert.deepEqual(errors, [], 'a resolver without a tracked id must not fabricate health identity')
  app.stop()
})

test('TuiApp: active host lifecycle keys never fire a plugin binding (action-driven)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const actions: string[] = []
  const accelerated: string[] = []
  const app = new TuiApp(vt, {
    // A real submit handler: with it wired, Ctrl+Enter is a live host action
    // that CONSUMES (never declines) — the plugin must not see it.
    onSubmit: (text, request) => { if (request === 'accelerated') accelerated.push(text) },
    onExit: () => {},
    onExtensionAction: (action) => { actions.push(action) },
  }, {
    // A resolver that would claim EVERY key — the router must stop the
    // ACTIVE (non-declining) host lifecycle ones before it is consulted.
    pluginActionFor: (key) => `open-search` as const,
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  // Plain Enter: the editor consumes it (tui.input.submit) — never a
  // plugin binding.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(actions, [], 'Enter must never fire a plugin binding')
  // Ctrl+Enter (app.input.submitAccelerated) with a LIVE handler AND a
  // non-empty draft: the host action CONSUMES (submits) — never a plugin
  // binding.
  app.setDraft('accelerated text')
  await vt.waitForRender()
  vt.sendInput('\x1b[13;5u') // kitty ctrl+enter
  await vt.waitForRender()
  assert.deepEqual(accelerated, ['accelerated text'],
    'the accelerated chord must be consumed by the host (never a plugin binding)')
  // Ctrl+O (app.transcript.toggleExpand): ACTIVE host action — never a
  // plugin binding. Kitty ctrl+o = modifier 5.
  vt.sendInput('\x1b[111;5u')
  await vt.waitForRender()
  assert.deepEqual(actions, [], 'active host lifecycle keys must never fire a plugin binding')
  app.stop()
})

test('TuiApp: a key with NO active host action falls through to a plugin binding (remapped-away)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const { parseUserKeybindings } = await import('../../src/tui/keybindings/config.ts')
  const vt = new VirtualTerminal(80, 24)
  const actions: string[] = []
  let pastes = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onClipboardPaste: () => { pastes += 1 },
    onExtensionAction: action => { actions.push(action) },
  }, {
    pluginActionFor: key => key.key === 'x' && key.ctrl && key.alt ? 'open-search' : undefined,
  })
  app.start()
  startedApps.add(app)
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    'app.clipboard.pasteMedia': 'ctrl+alt+x',
  }))
  await vt.waitForRender()
  vt.sendInput('\x1b\x18')
  assert.equal(pastes, 1)
  assert.deepEqual(actions, [])
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    'app.clipboard.pasteMedia': 'ctrl+p',
  }))
  vt.sendInput('\x1b\x18')
  assert.equal(pastes, 1)
  assert.deepEqual(actions, ['open-search'])
  vt.sendInput('\x10')
  assert.equal(pastes, 2)
  assert.deepEqual(actions, ['open-search'])
})

test('TuiApp: a replacement editor owns a registered chord until it declines it', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const { EditorRegistry } = await import('../../src/extension/internal/editor-registry.ts')
  const { KeybindingRegistry } = await import('../../src/extension/internal/keybinding-registry.ts')
  const vt = new VirtualTerminal(80, 24)
  const actions: string[] = []
  const registry = new EditorRegistry()
  const bindings = new KeybindingRegistry()
  bindings.register({ id: 'search', key: { key: 'x', ctrl: true, alt: true, shift: false, super: false }, action: 'open-search' }, 'plugin')
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onExtensionAction: action => { actions.push(action) },
  }, {
    pluginActionFor: key => bindings.actionFor(key),
    editorRegistry: registry,
  })
  app.start()
  startedApps.add(app)
  app.setPluginKeybindingRules(bindings.snapshot().bindings)
  await vt.waitForRender()
  vt.sendInput('\x1b\x18')
  assert.deepEqual(actions, ['open-search'])
  let consume = true
  const received: boolean[] = []
  registry.register({ id: 'replacement', priority: 0, create: () => ({
    component: { kind: 'text', spans: [{ text: 'replacement' }] },
    getText: () => '',
    setText: () => {},
    getCursor: () => 0,
    setCursor: () => {},
    handleInput: event => {
      assert.equal(event.kind, 'key')
      if (event.kind !== 'key') return false
      assert.equal(event.key.key, 'x')
      assert.equal(event.key.ctrl && event.key.alt, true)
      received.push(consume)
      return consume
    },
    dispose: () => {},
  }) }, 'plugin')
  app.reconcileEditorNow()
  await vt.waitForRender()
  vt.sendInput('\x1b\x18')
  assert.deepEqual(received, [true])
  assert.deepEqual(actions, ['open-search'])
  consume = false
  vt.sendInput('\x1b\x18')
  assert.deepEqual(received, [true, false])
  assert.deepEqual(actions, ['open-search', 'open-search'])
  app.stop()
})

test('TuiApp: submitDraft clears the draft like a normal submit (round-1 P2)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  // Type a draft, then submit via the host-owned path.
  app.setDraft('hello from a plugin action')
  await vt.waitForRender()
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(submitted, ['hello from a plugin action'])
  assert.equal(app.getDraft(), '', 'the draft must be cleared like a normal submit')
  // An empty draft submits nothing.
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(submitted, ['hello from a plugin action'])
  app.stop()
})
