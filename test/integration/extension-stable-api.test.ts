import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
})

test('a large transcript with extension renderers stays healthy (plan §23)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const { RendererRegistry } = await import('../../src/extension/internal/renderer-registry.ts')
  const registry = new RendererRegistry()
  registry.registerToolRenderer({
    id: 'perf-bash', toolName: 'bash',
    render: (snapshot) => ({
      kind: 'text',
      spans: [{ text: `custom ${snapshot.status}` }],
    }),
  }, 'plugin')
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { renderers: registry })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  // 500 tool messages through the cache + renderer chain.
  const messages = Array.from({ length: 500 }, (_, index) => ({
    kind: 'tool' as const,
    turn: index,
    name: 'bash',
    args: JSON.stringify({ command: `echo ${index}` }),
    result: `out ${index}`,
    status: 'ok' as const,
  }))
  const start = performance.now()
  for (const message of messages) {
    const entry = app.messageCacheEntryForTest?.(message, 0)
    assert.equal(entry?.rendererId, 'perf-bash', 'the renderer claims the card')
  }
  const elapsed = performance.now() - start
  // 500 builds well under 2s (the renderer chain + cache identity stay
  // O(1)-ish per message — plan §23).
  assert.ok(elapsed < 2000, `large-transcript renderer pass took ${elapsed.toFixed(0)}ms`)
  // Unload: the cache entries rebuild to the host card (the identity
  // gate drops the renderer).
  registry.disposeOwner('plugin')
  for (const message of messages.slice(0, 20)) {
    const entry = app.messageCacheEntryForTest?.(message, 0)
    assert.equal(entry?.rendererId, undefined, 'unload drops the renderer identity')
  }
  app.stop()
})
