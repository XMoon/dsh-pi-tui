# Extension Advanced tier — author guide

The ADVANCED extension surface (`@xmoon76/dsh-pi-tui/extensions/advanced`)
is the experimental, higher-freedom tier of the dsh-pi-tui extension
platform. It is a capability facade over the SAME `piTuiExtensions`
Cordis service — NOT a second plugin system, loader, or runtime. A plugin
imports this entry and calls `advanced(service)` to get the facade.

## Contract

- **Experimental.** Minor releases may break; a migration note is
  required; no long-term shims.
- **Still Host-mediated.** Advanced plugins can own interactive state,
  focus and normalized input, but never touch raw terminal bytes, private
  screens, `TuiApp`, or repository internals. The Host decodes the
  terminal protocol (legacy + Kitty CSI-u + modifyOtherKeys encodings,
  bracketed paste, key release/repeat filtering) and owns every physical
  mount, focus seat and teardown.
- **Same ownership model.** Every resource is caller-fiber-owned (owner
  unload/HMR disposes it) and surface-generation-scoped (a stale handle is
  inert). No second health system: failures ride the shared extension
  health ledger.
- **Capability detection.** `service.api().capabilities` carries
  `advanced.input.capture`, `advanced.ui.interactive` and
  `advanced.editor.control`, `advanced.companion.panel` from service-provide
  time — feature-detect, never parse the host version.

## The facade

```ts
import { advanced } from '@xmoon76/dsh-pi-tui/extensions/advanced'
import { PI_TUI_EXTENSIONS_SERVICE } from '@xmoon76/dsh-pi-tui/extensions'

export const name = 'my-advanced-plugin'
export const inject = ['tuiStartup', PI_TUI_EXTENSIONS_SERVICE]

export function apply(ctx) {
  const service = ctx.get(PI_TUI_EXTENSIONS_SERVICE)
  if (service === undefined) return
  const ui = advanced(service)
  // ui.input.capture(...) | ui.ui.showInteractiveOverlay(...) | ui.editor
}
```

## 1. Normalized input capture (`ui.input.capture`)

Register a capture that receives NORMALIZED input events (`key` / `text` /
`paste`) after the Host's own capturing flows and reserved lifecycle keys,
and before the editor and the Stable keybindings.

```ts
ui.input.capture({
  id: 'my-capture',
  mode: 'capture',            // 'observe' | 'capture' | 'exclusive'
  priority: 10,               // ASC; ties break by id ASC (deterministic)
  when: () => myState.active, // optional gate
  handle: (event) => {
    if (event.kind === 'key' && event.key.key === 'x') return true // consume
    return false              // pass on
  },
})
```

- `observe` never consumes; `capture` may consume (return `true`);
  `exclusive` is the SOLE capture consumer while live — capture-mode
  captures are not consulted (observers still run). A second exclusive
  registration is an explicit error, never a load-order winner.
- A throwing handler (or `when` gate) is isolated and FAILS OPEN: the
  event continues down the Host ladder, and the failure is recorded in
  the extension health ledger (`advanced.input.capture` slot).
- **What a capture can preempt:** ordinary editor and panel input —
  typing, arrows, Enter with the host editor, and the Stable keybindings.
- **What a capture can NEVER preempt:** Host questions/approvals, Host
  overlays, and the reserved Host lifecycle keys (Esc double-cancel,
  keyboard exit confirmation (Ctrl+C/Ctrl+D by default; Ctrl+D remains
  editor-owned when text is present), Ctrl+S steer, Ctrl+G external editor,
  ...).
  Session safety stays Host-owned.

## 2. Focused interactive surface (`ui.ui.showInteractiveOverlay`)

The focused interactive surface is an interactive managed overlay
hosting an `AdvancedInteractiveComponent`:

```ts
const component = {
  render: (ctx) => ({ kind: 'text', spans: [{ text: `w=${ctx.width}` }] }),
  handleInput: (event) => { /* normalized input while focused */ return false },
  onFocus: () => {},
  onBlur: () => {},
  dispose: () => {},
}
const lease = ui.ui.showInteractiveOverlay(component, { width: 60 })
```

- The plugin owns the state; the Host compiles `render()` output through
  the component kit (layout, ANSI, width/wrapping, error isolation).
- Input is normalized by the Host and forwarded to `handleInput` while
  the overlay owns focus. A throwing render/input/focus callback is
  isolated (health ledger) — it can never crash the Host.
- The lease is caller-fiber-owned: owner unload closes the overlay; the
  surface's final dispose closes every still-owned lease; a stale lease
  is inert. `focus()/blur()/invalidate()/close()/hide()/show()` control
  the overlay; `active`/`focused` report its state.
- The overlay survives a fullscreen toggle (the Host re-mounts it on the
  new active screen) and a terminal resize (the Host recompiles
  `render()` so `ctx.width/height` stay current).

## 3. Advanced editor control (`ui.editor`)

Direct semantic editor actions through the Host's editor seat:

```ts
ui.editor.getEditorState()          // { text, cursor, focused, replacementId, composing }
ui.editor.setEditorText('draft')
ui.editor.setEditorCursor(4)
ui.editor.insertEditorText('x')     // at the cursor, or at an explicit offset
ui.editor.pasteToEditor('pasted')   // insert at the cursor
ui.editor.requestEditorFocus()      // best-effort; never steals a capturing flow
```

- The Host owns submission/session safety: `dispatch('submit')` (the
  Stable editor SDK's explicit action) stays the submission path; these
  controls only carry text/cursor/focus.
- The controls follow the CURRENT surface attachment; without a live
  surface they are inert (safe no-ops).

## 4. Imperative UI broker (`ui.select` / `ui.confirm` / `ui.input` / `ui.notify`)

Imperative prompts: Pi-style prompts, built on the Host's OWN
picker, question flow and notify infrastructure — never a second modal
manager.

```ts
const picked = await ui.select({
  items: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
  header: 'Pick one',
  enableSearch: true,
})                       // string | undefined (undefined on cancel/abort)

const ok = await ui.confirm({
  question: 'Proceed?',
  detail: 'This will overwrite the file.',
  approveLabel: 'Go',
  rejectLabel: 'Stop',
})                       // boolean (false on cancel/abort)

const name = await ui.input({ question: 'Your name?' })  // string | undefined

ui.notify('Saved', { type: 'info' })   // transient, bounded, no raw ANSI
```

- **Caller-fiber-owned:** owner unload aborts a pending prompt (the
  promise settles — never hangs). The caller's own `signal` is combined
  with the fiber signal.
- **Surface disposal settles** every still-open prompt.
- The prompts reuse the Host's question/overlay/editor-seat
  infrastructure: deterministic stacking, question/approval conflict
  rules, fullscreen migration.

## 5. Custom interactive UI (`ui.custom`)

Custom interactive UI: mount a factory-built interactive component and
resolve with its result.

```ts
const result = await ui.custom((host) => ({
  render: () => ({ kind: 'text', spans: [{ text: `w=${host.width}` }] }),
  handleInput: (event) => {
    if (event.kind === 'key' && event.key.key === 'd') host.done('result-42')
    if (event.kind === 'key' && event.key.key === 'c') host.close()
    return true
  },
}), { width: 60 })
```

- The factory receives ONLY the public `AdvancedCustomHost` facade
  (surfaceId/generation/width/height + `done(result)`/`close()`) — never
  a private TUI object.
- The promise resolves with the `done()` result, or undefined on
  close/cancel/dispose. A throwing factory is isolated (resolves
  undefined).
- Caller-fiber-owned: owner unload closes the surface and settles the
  promise.

## 6. Host-state facade (`ui.host`)

Semantic Host UI state control:

```ts
ui.host.getTheme()                    // 'dark' | 'light' | 'custom'
ui.host.setTheme('dark')              // or a registered plugin theme name
ui.host.setTitle('my title')          // header title override (undefined clears)
ui.host.setWorkingMessage('working')  // working-indicator label override
ui.host.setTranscriptDetailExpanded(true) // transcript-detail bulk-expansion master switch
ui.host.setToolsExpanded(true)        // deprecated alias of setTranscriptDetailExpanded
```

- The Host owns persistence and repaint; these are LIVE overrides. Theme
  persistence stays with the user's `/settings` theme picker.
- A stale facade (surface disposed) is inert.

## 7. Companion panels (`ui.companion`)

Feature-detect `advanced.companion.panel`, then register a caller-fiber-owned
panel and open it. Registration works before a surface is mounted; live
panels appear in `/settings → Input & Terminal → Companion pane…` as
`ext:<owner>/<id>` and disappear on owner unload or `handle.dispose()`.

```ts
const ui = advanced(service)
const handle = ui.companion.registerPanel({
  id: 'release-notes',
  label: 'Release notes',
  description: 'Read-only release summary',
  slotClass: 'readonly-inspector',
  create: (ctx) => ({
    initialView: { kind: 'text', spans: [{ text: `Body ${ctx.width}x${ctx.height}` }] },
    onResize: (width, height) => {},
    dispose: () => {},
  }),
})
const result = await ui.companion.openPanel('release-notes', { params: { branch: 'main' } })
```

- `id` is the canonical lowercase token `[a-z0-9][a-z0-9._-]{0,63}`;
  invalid ids, duplicate live ids and invalid labels fail loudly. A plugin
  can only open its own stable-owner namespace; unknown or cross-plugin ids
  return `{ kind: 'failed', reason: 'not-registered' }`, and a missing live
  surface returns `surface-unavailable`. Open results report
  `opened-pane`, `focused-existing`, `opened-fullscreen` (with its reason),
  `deduped-in-flight`, or `failed`.
- `create(ctx, params)` is synchronous. `ctx.mode` is `'companion-pane'` when
  rendered in a split companion pane and `'fullscreen'` otherwise; it is
  immutable for the instance's lifetime. `ctx.width`/`ctx.height` are the body
  viewport cells. `ctx.update(view)`
  and `ctx.setTitle(title)` called inside `create()` are inert;
  `ctx.close()` inside `create()` skips the initial view commit. Invalid
  `ExtensionView` frames are rejected and recorded in the shared extension
  health ledger under `advanced.companion.panel`.
- If the instance defines `onResize`, viewport resizes invoke only
  `onResize(width, height)`; otherwise they arrive as
  `onInput({ kind: 'resize', width, height })`.
- `readonly-inspector` panels scroll the host viewport with
  Up/Down/PageUp/PageDown/Home/End or the mouse wheel and close with `q`,
  `Esc`, or the header close hint. `interactive` panels receive normalized
  input (including `Esc` and CJK/emoji text) through `onInput`, and close
  with `Ctrl+]` or the header close hint. Header wheel events are inert;
  body clicks never forward to plugins.
- Closing the overlay, unloading the plugin or disposing the surface calls
  `instance.dispose()` at most once.

## Lifecycle

- Every capture, overlay lease and editor action is caller-fiber-owned:
  plugin unload/HMR removes exactly that plugin's resources.
- Registrations may happen before any surface exists (captures are
  service-lifetime and attach later; overlay leases and editor controls
  are inert until a surface is live).
- The surface GENERATION is stable across start/stop/fullscreen/external-
  editor round-trips; only a final surface dispose invalidates old
  handles.

## Non-goals

- No raw terminal bytes, no pre-decode interception, no escape-sequence
  rewrite, no Host-policy bypass, no private `TuiApp`/screen exposure, no
  repository-relative imports. Those belong to the Unstable tier
  (`docs/extensions/unstable.md`).
- No production Vim and no full Pi source compatibility; the supported API surface is exactly this guide plus the Stable/Unstable tier contracts.
- No production Vim, no full Pi parity.

## Render refresh and invalidation

Advanced/Stable renderer output is not re-evaluated every frame. A widget outlet
refresh early-outs when the extension-ledger revision, theme revision, width and
row budget are unchanged; invalidations coalesce to ONE flush per tick through
`InvalidateBatcher`; and the renderer path carries a registry-revision gate so
renderer functions never run for unchanged content. These are Host-side
mechanisms (`src/extension/service.ts`), not a plugin-visible API: do not add a
second invalidation channel or call a renderer directly from the frame loop.
