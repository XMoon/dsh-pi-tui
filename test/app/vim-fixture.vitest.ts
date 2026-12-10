/**
 * Editor-extension acceptance (plan §15, M10): the vim acceptance fixture
 * validates the Stable editor-extension seam. The fixture's apply() runs in
 * a real Cordis context; its editor wins the seat through the public SDK and
 * its handleInput state machine consumes SEMANTIC EditorInputEvents — the
 * host normalized the terminal protocol, so legacy and CSI-u encodings
 * behave identically. Host-owned submission (Enter/Ctrl+Enter/Ctrl+S) is
 * never re-implemented in the plugin. The fixture is NOT a production Vim
 * and NOT a Stable-API completeness proof (plan §7): modal-mode behavior
 * (insert/normal) is not part of the Stable contract, and the remaining
 * public surfaces have their own dedicated tests.
 * @module @xmoon76/dsh-pi-tui/vim-fixture.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { apply as applyExtensionHost } from '../../src/extensions.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { EditorRegistry } from '../../src/extension/internal/editor-registry.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A minimal provider fiber that provides tuiStartup (the host's gate). */
function startupPlugin(ctx: Context): void {
  ctx.provide(TUI_STARTUP_SERVICE, {})
}

/** Load the external fixture through the public built-package entrypoint. */
async function loadVimFixture(): Promise<(ctx: Context) => void> {
  const { dirname, join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { mkdirSync, rmSync, symlinkSync, existsSync } = await import('node:fs')
  const dir = dirname(fileURLToPath(import.meta.url))
  const fixtureDir = join(dir, '..', 'fixtures', 'vim-plugin')
  const linkDir = join(fixtureDir, 'node_modules', '@xmoon76')
  const link = join(linkDir, 'dsh-pi-tui')
  const packageRoot = join(dir, '..', '..')
  const created = !existsSync(link)
  if (created) {
    mkdirSync(linkDir, { recursive: true })
    symlinkSync(packageRoot, link, 'dir')
  }
  try {
    const mod = await import(join(fixtureDir, 'src', 'index.ts'))
    return (mod as { apply(ctx: Context): void }).apply
  } finally {
    if (created) rmSync(link)
  }
}

test('the vim fixture validates the editor-extension seam over semantic events', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(Loader)
    const startupFiber = ctx.plugin(startupPlugin)
    await startupFiber
    const hostFiber = ctx.plugin(applyExtensionHost)
    await hostFiber
    const vimFiber = ctx.plugin(await loadVimFixture())
    await vimFiber

    // The fixture's editor wins the seat through the public SDK.
    const service = ctx.get(PI_TUI_EXTENSIONS_SERVICE) as {
      _ledger(): unknown
      editors: EditorRegistry
      keybindings: { hasAny(): boolean; actionFor(key: import('../../src/extension/public-types.ts').NormalizedKey): import('../../src/extension/public-types.ts').TuiAction | undefined }
    }
    assert.equal(service.editors.winner()?.id, 'vim-editor', 'the vim fixture must win the editor seat')

    const vt = new VirtualTerminal(80, 24)
    const submitted: string[] = []
    const app = new TuiApp(vt, { onSubmit: text => submitted.push(text), onExit: () => {} }, {
      editorRegistry: service.editors,
      pluginActionFor: (key) => service.keybindings.actionFor(key),
    })
    app.start()
    startedApps.add(app)
    await vt.waitForRender()
    assert.equal(app.seatEditorForTest().id, 'vim-editor', 'the vim fixture occupies the seat')

    // SEMANTIC input: printable typing appends through the semantic
    // EditorInputEvent channel (never raw terminal bytes).
    vt.sendInput('h')
    vt.sendInput('e')
    vt.sendInput('l')
    vt.sendInput('l')
    vt.sendInput('o')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'hello', 'semantic editor input must reach the plugin editor')
    assert.equal(app.seatEditorForTest().getCursor(), 5)

    // Backspace deletes backward.
    vt.sendInput('\x7f')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'hell', 'semantic Backspace must delete')
    assert.equal(app.seatEditorForTest().getCursor(), 4)

    // LEGACY vs CSI-u encodings normalize to the SAME semantic keys:
    // backspace legacy \x7f and CSI-u \x1b[127;1u both delete backward.
    const before = app.getDraft()
    vt.sendInput('\x1b[127;1u')
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'hel', `CSI-u backspace must behave identically to legacy (P1-5): ${before} -> ${app.getDraft()}`)

    // The same live editor delegates submission to the Host.
    vt.sendInput('\r')
    await vt.waitForRender()
    assert.deepEqual(submitted, ['hel'])
    assert.equal(app.getDraft(), '')

    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})
