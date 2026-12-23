/**
 * Shared ScrollableExtensionViewShell and TuiApp.showCompanionPanelOverlay
 * contracts: layout/degradation, keyboard/Kitty protocol, AltScreen pointer,
 * resize/theme/remount lifecycle and focus restoration.
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  visibleWidth,
  type TuiMouseEvent,
} from '@xmoon76/pi-tui'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { TuiApp } from '../../src/tui-app.ts'
import {
  computeBodyHeight,
  ScrollableExtensionViewShell,
  type ScrollableExtensionViewShellOptions,
} from '../../src/tui/components/scrollable-extension-view.ts'
import {
  COMPANION_PANEL_CLOSE_LABEL,
  COMPANION_PANEL_DETACH_LABEL,
  COMPANION_PANEL_SCROLL_LABEL,
} from '../../src/tui/keybindings/hints.ts'
import type { AdvancedInputEvent } from '../../src/extension/advanced-types.ts'
import type { ExtensionView } from '../../src/extension/public-types.ts'
import { createPluginPanelHost } from '../../src/app/companion/plugin-panel-host.ts'
import { fullscreenOnlyCompanionRouter } from '../../src/app/companion/open-router.ts'
import {
  CompanionPanelRegistry,
  type RegisteredCompanionPanelRecord,
} from '../../src/extension/internal/companion-panel-registry.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')

function longView(count: number, prefix = 'line'): ExtensionView {
  return {
    kind: 'stack',
    direction: 'vertical',
    children: Array.from({ length: count }, (_, index) => ({
      kind: 'text' as const,
      spans: [{ text: `${prefix}-${String(index + 1).padStart(2, '0')}` }],
    })),
  }
}

function textView(text: string): ExtensionView {
  return { kind: 'text', spans: [{ text }] }
}

function createShell(overrides: Partial<ScrollableExtensionViewShellOptions> = {}) {
  const state = {
    closed: 0,
    inputs: [] as AdvancedInputEvent[],
    resizes: [] as Array<{ width: number; height: number }>,
    renders: 0,
  }
  const shell = new ScrollableExtensionViewShell({
    title: 'Companion Title',
    slotClass: 'readonly-inspector',
    initialWidth: 44,
    initialHeight: 24,
    initialView: longView(40),
    onClose: () => { state.closed += 1 },
    onInput: (event) => { state.inputs.push(event) },
    onViewportResize: (width, height) => { state.resizes.push({ width, height }) },
    requestRender: () => { state.renders += 1 },
    ...overrides,
  })
  return { shell, state }
}

function mouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
  return {
    type: 'press',
    button: 'left',
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 44,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  }
}

test('header layout shows title, slot class, position, scroll hint and close hint', () => {
  const { shell } = createShell({ initialWidth: 80 })
  const lines = shell.render(80)
  assert.equal(lines.length, 24)
  const header = strip(lines[0] ?? '')
  assert.ok(header.includes('Companion Title · Read-only'), header)
  assert.ok(header.includes('L1-22/40'), header)
  assert.ok(header.includes(COMPANION_PANEL_SCROLL_LABEL), header)
  assert.ok(header.endsWith(COMPANION_PANEL_CLOSE_LABEL), `Esc close must be last:\n${header}`)
  assert.equal(visibleWidth(lines[0] ?? ''), 80)
  assert.ok(strip(lines[1] ?? '').includes('─'))

  const interactive = createShell({ slotClass: 'interactive', initialWidth: 80 }).shell
  const interactiveHeader = strip(interactive.render(80)[0] ?? '')
  assert.ok(interactiveHeader.includes('· Interactive'), interactiveHeader)
  assert.ok(interactiveHeader.endsWith(COMPANION_PANEL_DETACH_LABEL), interactiveHeader)
  assert.equal(interactiveHeader.includes(COMPANION_PANEL_SCROLL_LABEL), false)
})

test('narrow 44-column layout drops scroll hint and count before slot and title truncation', () => {
  const normal = createShell({ initialWidth: 44 }).shell.render(44)[0] ?? ''
  const normalPlain = strip(normal)
  assert.equal(visibleWidth(normal), 44)
  assert.ok(normalPlain.includes('Companion Title · Read-only'), normalPlain)
  assert.ok(normalPlain.endsWith(COMPANION_PANEL_CLOSE_LABEL), normalPlain)
  assert.equal(normalPlain.includes(COMPANION_PANEL_SCROLL_LABEL), false)
  assert.equal(normalPlain.includes('L1-'), false)

  const long = createShell({
    title: 'A companion panel title that is much wider than the narrow terminal budget',
    initialWidth: 44,
  }).shell.render(44)[0] ?? ''
  const longPlain = strip(long)
  assert.equal(visibleWidth(long), 44)
  assert.ok(longPlain.includes('…'), longPlain)
  assert.equal(longPlain.includes('Read-only'), false)
  assert.ok(longPlain.endsWith(COMPANION_PANEL_CLOSE_LABEL), longPlain)

  const ultra = createShell({
    title: 'T',
    slotClass: 'interactive',
    initialWidth: 10,
  })
  const ultraLine = ultra.shell.render(10)[0] ?? ''
  assert.equal(visibleWidth(ultraLine), 10)
  assert.equal(strip(ultraLine).includes(COMPANION_PANEL_DETACH_LABEL), false)
  ultra.shell.handleMouse(mouseEvent({ type: 'press', x: 8, y: 0 }))
  ultra.shell.handleMouse(mouseEvent({ type: 'release', x: 8, y: 0 }))
  assert.equal(ultra.state.closed, 0)
})

test('title and setTitle sanitize escapes/newlines and keep Row 0 a single physical row', () => {
  const { shell, state } = createShell({
    title: '\x1b[31mEvil\x1b[0m\r\nTitle\tTab',
    initialWidth: 80,
  })
  let header = strip(shell.render(80)[0] ?? '')
  assert.equal(header.includes('\x1b'), false)
  assert.equal(header.includes('\n'), false)
  assert.ok(header.includes('Evil'))
  assert.ok(header.includes('Title'))
  const renders = state.renders
  shell.setTitle('\x1b[32mUpdated\r\nTitle\x1b[0m')
  assert.ok(state.renders > renders)
  header = strip(shell.render(80)[0] ?? '')
  assert.equal(header.includes('\x1b'), false)
  assert.ok(header.includes('Updated Title'), header)
  assert.ok(header.endsWith(COMPANION_PANEL_CLOSE_LABEL), header)
})

test('two-row and one-row terminals degrade safely without chrome corruption', () => {
  const two = createShell({ initialWidth: 44, initialHeight: 2 }).shell
  const twoLines = two.render(44)
  assert.equal(twoLines.length, 2)
  assert.ok(strip(twoLines[0] ?? '').includes('Companion Title'))
  assert.ok(strip(twoLines[1] ?? '').includes('line-01'))
  assert.equal(strip(twoLines[1] ?? '').includes('─'), false)

  const one = createShell({ initialWidth: 44, initialHeight: 1 })
  const oneLines = one.shell.render(44)
  assert.equal(oneLines.length, 1)
  assert.ok(strip(oneLines[0] ?? '').includes('line-01'))
  assert.equal(strip(oneLines[0] ?? '').includes('Companion Title'), false)
  one.shell.handleMouse(mouseEvent({ type: 'press', x: 42, y: 0 }))
  one.shell.handleMouse(mouseEvent({ type: 'release', x: 42, y: 0 }))
  assert.equal(one.state.closed, 0)
})

test('notifyViewportResize reports body geometry once and render is pure', () => {
  const { shell, state } = createShell({ initialWidth: 80, initialHeight: 24 })
  shell.render(80)
  assert.deepEqual(state.resizes, [])
  assert.equal(state.closed, 0)
  shell.notifyViewportResize(80, 24)
  assert.deepEqual(state.resizes, [])
  shell.notifyViewportResize(70, 24)
  shell.notifyViewportResize(70, 20)
  shell.notifyViewportResize(70, 2)
  shell.notifyViewportResize(70, 1)
  assert.deepEqual(state.resizes, [
    { width: 70, height: 22 },
    { width: 70, height: 18 },
    { width: 70, height: 1 },
  ])
  assert.equal(computeBodyHeight(24).bodyHeight, 22)
  assert.equal(computeBodyHeight(2).bodyHeight, 1)
  assert.equal(computeBodyHeight(1).bodyHeight, 1)
  const lines = shell.render(70)
  assert.equal(lines.length, 1, 'total height 1 hides the header after notify')
  assert.ok(strip(lines[0] ?? '').includes('line-01'))
})

test('readonly-inspector keyboard scroll and close keys follow key release/repeat rules', () => {
  const { shell, state } = createShell({ initialWidth: 80, initialHeight: 12 })
  shell.render(80)
  shell.handleInput('\x1b[27;1:3u') // Esc release
  shell.handleInput('\x1b[27;1:2u') // Esc repeat
  shell.handleInput('\x1b[113;1:2u') // q repeat
  assert.equal(state.closed, 0)
  assert.match(strip(shell.render(80)[0] ?? ''), /L1-10\/40/)
  shell.handleInput('\x1b[1;1:3B') // arrow release
  assert.match(strip(shell.render(80)[0] ?? ''), /L1-10\/40/)
  shell.handleInput('\x1b[1;1:2B') // arrow repeat scrolls
  assert.match(strip(shell.render(80)[0] ?? ''), /L2-11\/40/)
  shell.handleInput('\x1b[B')
  assert.match(strip(shell.render(80)[0] ?? ''), /L3-12\/40/)
  shell.handleInput('\x1b[6~') // PageDown: bodyHeight - 1 = 9
  assert.match(strip(shell.render(80)[0] ?? ''), /L12-21\/40/)
  shell.handleInput('\x1b[5~') // PageUp
  assert.match(strip(shell.render(80)[0] ?? ''), /L3-12\/40/)
  shell.handleInput('\x1b[F') // End
  assert.match(strip(shell.render(80)[0] ?? ''), /L31-40\/40/)
  shell.handleInput('\x1b[H') // Home
  assert.match(strip(shell.render(80)[0] ?? ''), /L1-10\/40/)

  shell.handleInput('\x1b[113u') // Kitty CSI-u q press
  assert.equal(state.closed, 1)
  const esc = createShell({ initialWidth: 44, initialHeight: 12 })
  esc.shell.handleInput('\x1b')
  assert.equal(esc.state.closed, 1)
  const legacyQ = createShell({ initialWidth: 44, initialHeight: 12 })
  legacyQ.shell.handleInput('q')
  assert.equal(legacyQ.state.closed, 1)
})

test('interactive panels forward normalized input including Esc/Unicode and close on Ctrl+]', () => {
  const { shell, state } = createShell({
    slotClass: 'interactive',
    initialWidth: 44,
    initialHeight: 12,
  })
  shell.handleInput('\x1b')
  shell.handleInput('中文🚀')
  assert.deepEqual(state.inputs, [
    { kind: 'key', key: { key: 'escape', ctrl: false, alt: false, shift: false, super: false } },
    { kind: 'text', text: '中文🚀' },
  ])
  assert.equal(state.closed, 0)
  shell.handleInput('\x1b[93;5:3u') // Ctrl+] release
  shell.handleInput('\x1b[93;5:2u') // Ctrl+] repeat
  assert.equal(state.closed, 0)
  shell.handleInput('\x1d') // Ctrl+] press (legacy)
  assert.equal(state.closed, 1)
})

test('mouse header close hint, inert header chrome, body wheel and cancel-on-drag', () => {
  const { shell, state } = createShell({ initialWidth: 80, initialHeight: 12 })
  const width = 80
  shell.render(width)
  assert.equal(strip(shell.render(width)[0] ?? '').endsWith(COMPANION_PANEL_CLOSE_LABEL), true)
  const closeX = width - visibleWidth(COMPANION_PANEL_CLOSE_LABEL) + 1

  // Body clicks never forward to the plugin.
  assert.equal(shell.handleMouse(mouseEvent({ type: 'press', x: 5, y: 5 })), undefined)
  assert.equal(shell.handleMouse(mouseEvent({ type: 'release', x: 5, y: 5 })), undefined)
  assert.equal(state.inputs.length, 0)

  // Header wheel is consumed without scrolling; body wheel scrolls and clamps.
  assert.deepEqual(shell.handleMouse(mouseEvent({ type: 'wheel', wheelDelta: 3, y: 0 })), { handled: true, render: false })
  assert.match(strip(shell.render(width)[0] ?? ''), /L1-10\/40/)
  const wheelDown = shell.handleMouse(mouseEvent({ type: 'wheel', wheelDelta: 2, y: 5 }))
  assert.deepEqual(wheelDown, { handled: true, render: true })
  assert.match(strip(shell.render(width)[0] ?? ''), /L3-12\/40/)
  shell.handleMouse(mouseEvent({ type: 'wheel', wheelDelta: -1, y: 5 }))
  assert.match(strip(shell.render(width)[0] ?? ''), /L2-11\/40/)
  const bigWheel = shell.handleMouse(mouseEvent({ type: 'wheel', wheelDelta: 99, y: 5 }))
  assert.deepEqual(bigWheel, { handled: true, render: true })
  assert.match(strip(shell.render(width)[0] ?? ''), /L5-14\/40/, 'wheel step is capped at 3 lines')
  for (let step = 0; step < 12; step += 1) {
    shell.handleMouse(mouseEvent({ type: 'wheel', wheelDelta: 3, y: 5 }))
  }
  assert.match(strip(shell.render(width)[0] ?? ''), /L31-40\/40/)
  assert.deepEqual(shell.handleMouse(mouseEvent({ type: 'wheel', wheelDelta: 1, y: 5 })), { handled: true, render: false })

  // Inert header press is captured but does not close.
  shell.handleInput('\x1b[H')
  shell.render(width)
  const inertPress = shell.handleMouse(mouseEvent({ type: 'press', x: 2, y: 0 }))
  assert.deepEqual(inertPress, { handled: true, capture: true, render: false })
  shell.handleMouse(mouseEvent({ type: 'release', x: 2, y: 0 }))
  assert.equal(state.closed, 0)

  // Press on close hint then drag outside cancels the pending close.
  shell.handleMouse(mouseEvent({ type: 'press', x: closeX, y: 0 }))
  const dragOut = shell.handleMouse(mouseEvent({ type: 'drag', x: 1, y: 0 }))
  assert.deepEqual(dragOut, { handled: true, render: false })
  shell.handleMouse(mouseEvent({ type: 'release', x: closeX, y: 0 }))
  assert.equal(state.closed, 0)

  // Press and release on the close hint closes.
  shell.handleMouse(mouseEvent({ type: 'press', x: closeX, y: 0 }))
  const release = shell.handleMouse(mouseEvent({ type: 'release', x: closeX, y: 0 }))
  assert.deepEqual(release, { handled: true, render: true })
  assert.equal(state.closed, 1)
})

test('stale pointer geometry after resize and resetPointerGesture reject the close target', () => {
  const { shell, state } = createShell({ initialWidth: 44, initialHeight: 12 })
  const closeX = 44 - visibleWidth(COMPANION_PANEL_CLOSE_LABEL) + 1
  shell.render(44)
  shell.notifyViewportResize(50, 12)
  shell.handleMouse(mouseEvent({ type: 'press', x: closeX, y: 0 }))
  shell.handleMouse(mouseEvent({ type: 'release', x: closeX, y: 0 }))
  assert.equal(state.closed, 0, 'painted geometry fence rejects a pre-repaint click')

  shell.render(50)
  shell.resetPointerGesture()
  shell.handleMouse(mouseEvent({ type: 'press', x: 50 - visibleWidth(COMPANION_PANEL_CLOSE_LABEL) + 1, y: 0 }))
  shell.handleMouse(mouseEvent({ type: 'release', x: 50 - visibleWidth(COMPANION_PANEL_CLOSE_LABEL) + 1, y: 0 }))
  assert.equal(state.closed, 0, 'resetPointerGesture clears the painted hit span')
})

test('single resize dispatch: onResize wins, otherwise onInput receives a resize event', async () => {
  const registry = new CompanionPanelRegistry()
  const overlays: Array<{ spec: Parameters<Parameters<typeof createPluginPanelHost>[0]['openFullscreenOverlay']>[0] }> = []
  const resizeCalls: Array<[number, number]> = []
  const resizeInputCalls: AdvancedInputEvent[] = []
  const inputOnlyCalls: AdvancedInputEvent[] = []
  const host = createPluginPanelHost({
    router: fullscreenOnlyCompanionRouter,
    openFullscreenOverlay: (spec) => {
      const state = { closed: false }
      overlays.push({ spec })
      return {
        width: 80,
        height: 22,
        get closed() { return state.closed },
        update: () => {},
        setTitle: () => {},
        close: () => {
          if (state.closed) return
          state.closed = true
          spec.onDismissed?.()
        },
      }
    },
    getThemeTone: () => 'dark',
    recordError: () => {},
    clearError: () => {},
  })
  const withResize = registry.register({
    id: 'with-resize',
    label: 'With resize',
    create: () => ({
      initialView: textView('resize'),
      onResize: (width: number, height: number) => { resizeCalls.push([width, height]) },
      onInput: (event: AdvancedInputEvent) => { resizeInputCalls.push(event) },
    }),
    owner: '1:acme',
    stableOwner: 'acme',
  })
  await host.openPanel({
    record: withResize,
    healthRef: { slot: 'advanced.companion.panel', id: withResize.descriptor.panelId, owner: withResize.owner },
  })
  overlays[0]!.spec.onViewportResize?.(70, 20)
  assert.deepEqual(resizeCalls, [[70, 20]])
  assert.deepEqual(resizeInputCalls, [], 'onResize defined suppresses the resize input event')
  const withoutResize = registry.register({
    id: 'without-resize',
    label: 'Without resize',
    create: () => ({
      initialView: textView('resize input'),
      onInput: (event: AdvancedInputEvent) => { inputOnlyCalls.push(event) },
    }),
    owner: '1:acme',
    stableOwner: 'acme',
  })
  await host.openPanel({
    record: withoutResize,
    healthRef: { slot: 'advanced.companion.panel', id: withoutResize.descriptor.panelId, owner: withoutResize.owner },
  })
  overlays[1]!.spec.onViewportResize?.(66, 18)
  assert.deepEqual(inputOnlyCalls, [{ kind: 'resize', width: 66, height: 18 }])
  host.dispose()
})

async function newApp(columns = 80, rows = 24): Promise<{ vt: VirtualTerminal; app: TuiApp }> {
  const vt = new VirtualTerminal(columns, rows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  return { vt, app }
}

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 64; index += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  assert.ok(predicate(), 'condition did not settle within bounded microtasks')
}

function recordFor(
  registry: CompanionPanelRegistry,
  id: string,
  create: Parameters<CompanionPanelRegistry['register']>[0]['create'],
): RegisteredCompanionPanelRecord {
  return registry.register({
    id,
    label: `Panel ${id}`,
    slotClass: 'readonly-inspector',
    create,
    owner: '1:acme',
    stableOwner: 'acme',
  })
}

test('real TuiApp overlay renders full screen, closes with q, restores composer focus and is one-shot', async () => {
  const { vt, app } = await newApp(80, 24)
  const state = { dismissed: 0, closedHandles: -1, inputs: [] as AdvancedInputEvent[], resizes: [] as Array<[number, number]> }
  const lease = app.showCompanionPanelOverlay({
    title: 'Companion Overlay',
    slotClass: 'readonly-inspector',
    onInput: (event) => { state.inputs.push(event) },
    onViewportResize: (width, height) => { state.resizes.push([width, height]) },
    onDismissed: () => {
      state.dismissed += 1
      state.closedHandles = app.overlayGraphState().handles
    },
  })
  assert.equal(lease.closed, false)
  assert.equal(lease.width, 80)
  assert.equal(lease.height, 22)
  lease.update(longView(40))
  lease.setTitle('Updated Overlay')
  await vt.waitForRender()
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Updated Overlay · Read-only'), view)
  assert.ok(view.includes('line-01'), view)
  assert.ok(view.includes(COMPANION_PANEL_CLOSE_LABEL), view)
  assert.equal(app.focusSeatForTest(), 'overlay')
  assert.equal(app.overlayGraphState().handles, 1)

  vt.sendInput('q')
  await vt.waitForRender()
  assert.equal(lease.closed, true)
  assert.equal(state.dismissed, 1)
  assert.equal(state.closedHandles, 0, 'handle.hide() commits before onDismissed')
  assert.equal(app.focusSeatForTest(), 'editor')
  assert.equal(app.overlayGraphState().handles, 0)
  lease.close()
  lease.update(textView('after close'))
  lease.setTitle('ignored')
  assert.equal(state.dismissed, 1, 'close closure is one-shot')
  vt.sendInput('z')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'z', 'focus restored to the composer after close')
})

test('showing/updating/closing after app disposal is inert and onDismissed throws are isolated', async () => {
  const { vt, app } = await newApp(80, 24)
  const state = { dismissed: 0 }
  const lease = app.showCompanionPanelOverlay({
    title: 'Disposable',
    slotClass: 'readonly-inspector',
    onDismissed: () => {
      state.dismissed += 1
      throw new Error('dismissed boom')
    },
  })
  lease.update(textView('disposable body'))
  await vt.waitForRender()
  assert.doesNotThrow(() => lease.close())
  assert.equal(state.dismissed, 1)
  assert.equal(lease.closed, true)
  assert.doesNotThrow(() => lease.update(textView('ignored')))
  assert.doesNotThrow(() => lease.setTitle('ignored'))
  assert.equal(app.overlayGraphState().handles, 0)

  const second = app.showCompanionPanelOverlay({
    title: 'Second',
    slotClass: 'readonly-inspector',
    onDismissed: () => { state.dismissed += 1 },
  })
  second.update(textView('second body'))
  await vt.waitForRender()
  app.dispose()
  assert.equal(second.closed, true)
  assert.equal(state.dismissed, 2)
  const third = app.showCompanionPanelOverlay({ title: 'Late', slotClass: 'readonly-inspector' })
  assert.equal(third.closed, true)
  assert.equal(third.width, 0)
  assert.equal(third.height, 0)
  third.update(textView('late'))
  third.setTitle('late')
  third.close()
})

test('fullscreen screen swap preserves the companion shell scroll position and content', async () => {
  const { vt, app } = await newApp(80, 24)
  const lease = app.showCompanionPanelOverlay({ title: 'Swap Test', slotClass: 'readonly-inspector' })
  lease.update(longView(40, 'swap'))
  await vt.waitForRender()
  vt.sendInput('\x1b[6~') // PageDown
  await vt.waitForRender()
  const before = vt.getViewport().map(strip).join('\n')
  assert.ok(before.includes('L19-40/40'), before)
  assert.ok(before.includes('swap-19'), before)
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('swap-19'), `content lost after fullscreen:\n${view}`)
  assert.ok(view.includes('L19-40/40'), `scroll not preserved in fullscreen:\n${view}`)
  app.setFullscreen(false)
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('swap-19'), `content lost after fullscreen exit:\n${view}`)
  assert.ok(view.includes('L19-40/40'), `scroll not preserved after fullscreen exit:\n${view}`)
  lease.close()
})

test('theme switch recompiles an open companion overlay under the new palette', async () => {
  const { vt, app } = await newApp(80, 24)
  const lease = app.showCompanionPanelOverlay({ title: 'Theme Test', slotClass: 'readonly-inspector' })
  lease.update(textView('theme body text'))
  await vt.waitForRender()
  const darkColor = vt.getCellFgRgb(2, 0)
  assert.ok(darkColor !== undefined, 'body text paints a truecolor foreground')
  app.applyTheme('light')
  await vt.waitForRender()
  const lightColor = vt.getCellFgRgb(2, 0)
  assert.ok(lightColor !== undefined)
  assert.notEqual(lightColor, darkColor, 'theme switch re-baked the compiled view palette')
  assert.ok(vt.getViewport().map(strip).join('\n').includes('theme body text'))
  lease.close()
})

test('real AltScreen wheel scrolls the body and header click closes without body click forwarding', async () => {
  const { vt, app } = await newApp(80, 24)
  app.setFullscreen(true)
  await vt.waitForRender()
  const inputs: AdvancedInputEvent[] = []
  const lease = app.showCompanionPanelOverlay({
    title: 'Pointer Test',
    slotClass: 'readonly-inspector',
    onInput: (event) => { inputs.push(event) },
  })
  lease.update(longView(40, 'pointer'))
  await vt.waitForRender()
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('L1-22/40'), view)
  const closeCol = 80 - visibleWidth(COMPANION_PANEL_CLOSE_LABEL) + 1
  const closeX = closeCol
  // Wheel over body (1-based SGR row 5, col 10).
  vt.sendInput('\x1b[<65;10;5M')
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('L2-23/40'), view)
  // Body click is inert and never forwarded.
  vt.sendInput('\x1b[<0;10;5M')
  vt.sendInput('\x1b[<0;10;5m')
  await vt.waitForRender()
  assert.equal(inputs.length, 0)
  // Header close hint click (1-based col/row).
  vt.sendInput(`\x1b[<0;${closeX + 1};1M`)
  vt.sendInput(`\x1b[<0;${closeX + 1};1m`)
  await vt.waitForRender()
  assert.equal(lease.closed, true)
  assert.equal(app.overlayGraphState().handles, 0)
})

test('real resize pre-render dispatches onResize and a synchronous ctx.close stays safe', async () => {
  const { vt, app } = await newApp(80, 24)
  const registry = new CompanionPanelRegistry()
  const resized: Array<[number, number]> = []
  let ctxRef: { close(): void } | undefined
  const record = recordFor(registry, 'resize', (ctx) => {
    ctxRef = ctx
    return {
      initialView: longView(40, 'resize'),
      onResize: (width, height) => {
        resized.push([width, height])
        ctx.close()
      },
    }
  })
  const host = createPluginPanelHost({
    router: fullscreenOnlyCompanionRouter,
    openFullscreenOverlay: (spec) => app.showCompanionPanelOverlay(spec),
    getThemeTone: () => 'dark',
    recordError: () => { throw new Error('unexpected plugin panel error') },
    clearError: () => {},
  })
  const result = await host.openPanel({
    record,
    healthRef: { slot: 'advanced.companion.panel', id: record.descriptor.panelId, owner: record.owner },
  })
  assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.ok(ctxRef !== undefined)
  await vt.waitForRender()
  assert.ok(vt.getViewport().map(strip).join('\n').includes('resize-01'))
  vt.resize(100, 30)
  await vt.waitForRender()
  assert.deepEqual(resized, [[100, 28]])
  assert.equal(app.overlayGraphState().handles, 0, 'synchronous ctx.close during resize removed the overlay')
  assert.equal(vt.getViewport().map(strip).join('\n').includes('resize-01'), false)
  host.dispose()
})

test('closing an older overlay does not steal focus or input from a newer overlay', async () => {
  const { vt, app } = await newApp(80, 24)
  const aInputs: AdvancedInputEvent[] = []
  const bInputs: AdvancedInputEvent[] = []
  const a = app.showCompanionPanelOverlay({
    title: 'Older',
    slotClass: 'interactive',
    onInput: (event) => { aInputs.push(event) },
  })
  a.update(textView('older body'))
  await vt.waitForRender()
  const b = app.showCompanionPanelOverlay({
    title: 'Newer',
    slotClass: 'interactive',
    onInput: (event) => { bInputs.push(event) },
  })
  b.update(textView('newer body'))
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'overlay')
  vt.sendInput('x')
  await vt.waitForRender()
  assert.equal(aInputs.length, 0)
  assert.equal(bInputs.length, 1)
  a.close()
  await vt.waitForRender()
  assert.equal(a.closed, true)
  assert.equal(b.closed, false)
  assert.equal(app.focusSeatForTest(), 'overlay')
  vt.sendInput('y')
  await vt.waitForRender()
  assert.equal(aInputs.length, 0, 'closing the older overlay kept the newer owner')
  assert.equal(bInputs.length, 2)
  b.close()
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'editor')
})

test('TuiApp.dispose closes every active companion panel lease', async () => {
  const { vt, app } = await newApp(80, 24)
  const dismissed: string[] = []
  const first = app.showCompanionPanelOverlay({
    title: 'First',
    slotClass: 'readonly-inspector',
    onDismissed: () => { dismissed.push('first') },
  })
  const second = app.showCompanionPanelOverlay({
    title: 'Second',
    slotClass: 'readonly-inspector',
    onDismissed: () => { dismissed.push('second') },
  })
  first.update(textView('first body'))
  second.update(textView('second body'))
  await vt.waitForRender()
  app.dispose()
  assert.equal(first.closed, true)
  assert.equal(second.closed, true)
  assert.deepEqual(dismissed.sort(), ['first', 'second'])
  assert.equal(app.overlayGraphState().handles, 0)
})

test('TuiApp.dispose inside the initialView getter is rechecked and settles disposed', async () => {
  const { vt, app } = await newApp(80, 24)
  const registry = new CompanionPanelRegistry()
  const errors: unknown[] = []
  let disposed = 0
  const record = registry.register({
    id: 'app-dispose-getter',
    label: 'Panel app dispose getter',
    slotClass: 'readonly-inspector',
    create: () => ({
      get initialView(): ExtensionView {
        app.dispose()
        return textView('must not commit')
      },
      dispose: () => { disposed += 1 },
    }),
    owner: '1:acme',
    stableOwner: 'acme',
  })
  const host = createPluginPanelHost({
    router: fullscreenOnlyCompanionRouter,
    openFullscreenOverlay: (spec) => app.showCompanionPanelOverlay(spec),
    getThemeTone: () => 'dark',
    recordError: (_ref, error) => { errors.push(error) },
    clearError: () => {},
  })
  const result = await host.openPanel({
    record,
    healthRef: { slot: 'advanced.companion.panel', id: record.descriptor.panelId, owner: record.owner },
  })
  assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
  assert.equal(disposed, 1)
  assert.equal(errors.length, 0)
  assert.equal(app.overlayGraphState().handles, 0)
  host.dispose()
})

test('replacement defers old dispose so a nested newer panel is topmost and focused', async () => {
  const { vt, app } = await newApp(80, 24)
  const registry = new CompanionPanelRegistry()
  const errors: unknown[] = []
  let createA = 0
  let nestedOpen: Promise<unknown> | undefined
  let host!: ReturnType<typeof createPluginPanelHost>
  const recordB = registry.register({
    id: 'nested-b',
    label: 'Panel b',
    slotClass: 'readonly-inspector',
    create: () => ({ initialView: textView('panel-b-body'), dispose: () => {} }),
    owner: '1:acme',
    stableOwner: 'acme',
  })
  const recordA = registry.register({
    id: 'outer-a',
    label: 'Panel a',
    slotClass: 'readonly-inspector',
    create: () => {
      createA += 1
      const number = createA
      return {
        initialView: textView(`panel-a-${number}`),
        dispose: () => {
          if (number === 1) {
            nestedOpen = host.openPanel({
              record: recordB,
              healthRef: { slot: 'advanced.companion.panel', id: recordB.descriptor.panelId, owner: recordB.owner },
            })
          }
        },
      }
    },
    owner: '1:acme',
    stableOwner: 'acme',
  })
  host = createPluginPanelHost({
    router: fullscreenOnlyCompanionRouter,
    openFullscreenOverlay: (spec) => app.showCompanionPanelOverlay(spec),
    getThemeTone: () => 'dark',
    recordError: (_ref, error) => { errors.push(error) },
    clearError: () => {},
  })
  const requestA = {
    record: recordA,
    healthRef: { slot: 'advanced.companion.panel' as const, id: recordA.descriptor.panelId, owner: recordA.owner },
  }
  assert.equal((await host.openPanel(requestA)).kind, 'opened-fullscreen')
  await vt.waitForRender()
  assert.equal((await host.openPanel(requestA)).kind, 'opened-fullscreen')
  await flushUntil(() => nestedOpen !== undefined)
  await nestedOpen
  await vt.waitForRender()
  const view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Panel b'), `nested newer panel is not topmost:\n${view}`)
  assert.ok(view.includes('panel-b-body'), view)
  assert.equal(view.includes('panel-a-2'), false)
  assert.equal(app.focusSeatForTest(), 'overlay')
  assert.equal(errors.length, 0)
  host.dispose()
})

test('resize recompile skips a companion shell synchronously closed by an earlier shell callback', async () => {
  const { vt, app } = await newApp(80, 24)
  let second: ReturnType<TuiApp['showCompanionPanelOverlay']> | undefined
  const secondResizes: Array<[number, number]> = []
  const first = app.showCompanionPanelOverlay({
    title: 'First',
    slotClass: 'readonly-inspector',
    onViewportResize: () => { second?.close() },
  })
  second = app.showCompanionPanelOverlay({
    title: 'Second',
    slotClass: 'readonly-inspector',
    onViewportResize: (width, height) => { secondResizes.push([width, height]) },
  })
  first.update(textView('first body'))
  second.update(textView('second body'))
  await vt.waitForRender()
  vt.resize(100, 30)
  await vt.waitForRender()
  assert.equal(second.closed, true)
  assert.deepEqual(secondResizes, [], 'a shell closed by an earlier resize callback skips its own dispatch')
  assert.equal(first.closed, false)
  first.close()
})
