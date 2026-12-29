/**
 * The working status embeds in the editor's top border while the host editor
 * owns the seat, degrades across widths, follows the Editor's recorded hidden
 * line count instead of border-glyph sniffing, and falls back to the standalone
 * row when another component replaces the editor seat.
 * @module @xmoon76/dsh-pi-tui/working-border-embed.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { EditorRegistry } from '../../src/extension/internal/editor-registry.ts'
import type { ExtensionEditor } from '../../src/extension/public-types.ts'
import { createRemoteHistorySeat, type RemoteHistorySeatOptions } from '../../src/runtime/history-search-seat.ts'
import { WorkingIndicator } from '../../src/tui/components/working-indicator.ts'
import { TuiApp, type HistoryOpenScope } from '../../src/tui-app.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const strip = (line: string): string => stripTerminalSequences(line)

function startApp(width = 100, height = 24, options: NonNullable<ConstructorParameters<typeof TuiApp>[2]> = {}): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(width, height)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, options)
  app.start()
  startedApps.add(app)
  return { vt, app }
}

const fakeDiag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }

const historyRead: HistorySearchReadPort = {
  async search() {
    return { kind: 'ready', generation: 'gen-1', items: [], nextCursor: null }
  },
  async readText() {
    return { kind: 'unavailable', reason: 'not-found' }
  },
  async readSessionRecall() {
    return { kind: 'ready', sessionId: 'session-history', items: [] }
  },
}

function createHistoryScope(isCurrent: () => boolean): NonNullable<HistoryOpenScope['remote']> {
  let disposed = false
  const listeners = new Set<() => void>()
  return {
    initialScope: 'all',
    directory: () => ({ available: false, reason: 'directory-unavailable' }),
    isCurrent: () => !disposed && isCurrent(),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {
      disposed = true
      listeners.clear()
    },
  }
}

function viewLines(vt: VirtualTerminal): string[] {
  return vt.getViewport().map(strip)
}

function fullscreenWorkingHeight(app: TuiApp): number {
  const snapshot = (app as unknown as { fullscreenPaintSnapshot?: { workingHeight: number } }).fullscreenPaintSnapshot
  assert.ok(snapshot !== undefined, 'the fullscreen paint snapshot must exist')
  return snapshot.workingHeight
}

function pluginEditor(text: string): ExtensionEditor {
  let doc = text
  return {
    get component() {
      return {
        kind: 'rows' as const,
        rows: [{ kind: 'text' as const, spans: [{ text: 'plugin-editor-body' }] }],
      }
    },
    getText: () => doc,
    setText: (next) => { doc = next },
    getCursor: () => 0,
    setCursor: () => {},
    dispose: () => {},
  }
}

test('the working status embeds in the editor top border in regular and fullscreen without adding a row', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const idleRows = viewLines(vt)
  const idlePrompt = idleRows.findIndex(row => row.includes('❯'))
  assert.ok(idlePrompt > 0, `idle prompt row missing:\n${idleRows.join('\n')}`)
  const idleTop = idlePrompt - 1
  assert.match(idleRows[idleTop]!.trim(), /^─+$/u, `idle top border must be a plain rule:\n${idleRows.join('\n')}`)

  app.setWorking(true)
  await vt.waitForRender()
  const regularRows = viewLines(vt)
  const regularWorking = regularRows.findIndex(row => row.includes('Working...'))
  assert.ok(regularWorking >= 0, `working status missing:\n${regularRows.join('\n')}`)
  assert.equal(regularWorking, idleTop, 'regular: embedding must not move the editor top border')
  assert.ok(regularRows[regularWorking]!.includes('── '), `working must share the top border row:\n${regularRows[regularWorking]}`)
  assert.ok(regularRows[regularWorking + 1]?.includes('❯'), `prompt row must follow the top border:\n${regularRows.join('\n')}`)
  assert.ok(regularRows.slice(regularWorking + 1).some(row => /^─{10,}$/u.test(row.trim())),
    `editor bottom border missing:\n${regularRows.join('\n')}`)

  app.setFullscreen(true)
  await vt.waitForRender()
  const fullscreenRows = viewLines(vt)
  const fullscreenWorking = fullscreenRows.findIndex(row => row.includes('Working...'))
  assert.ok(fullscreenWorking >= 0, `fullscreen working status missing:\n${fullscreenRows.join('\n')}`)
  assert.ok(fullscreenRows[fullscreenWorking]!.includes('── '), 'fullscreen working must share the top border row')
  assert.ok(fullscreenRows[fullscreenWorking + 1]?.includes('❯'), 'fullscreen prompt must follow the top border')
  assert.equal(fullscreenWorkingHeight(app), 0, 'the embedded status must cost zero standalone fullscreen rows')

  app.setWorking(false)
  await vt.waitForRender()
  const idleFullscreen = viewLines(vt)
  const idleFullscreenPrompt = idleFullscreen.findIndex(row => row.includes('❯'))
  assert.equal(idleFullscreenPrompt - 1, fullscreenWorking, 'fullscreen: the editor top border keeps its row when idle')
  assert.match(idleFullscreen[fullscreenWorking]!.trim(), /^─+$/u, 'idle fullscreen top border must be a plain rule')
  assert.ok(!idleFullscreen.some(row => row.includes('Working...')), 'idle must clear the embedded status immediately')
})

test('a scrolled multi-line draft degrades the embedded working status across widths without overflow', async () => {
  const { vt, app } = startApp()
  app.setWorking(true)
  const draft = Array.from({ length: 20 }, (_, index) => `draft line ${index + 1}`).join('\n')
  app.setDraft(draft)
  app.seatEditorForTest().setCursor(draft.length)
  await vt.waitForRender()
  const editor = app.seatEditorForTest().component
  const renderAt = (width: number): string[] => editor.render(width).map(strip)

  const wide = renderAt(80)
  assert.equal(visibleWidth(wide[0]!), 80)
  assert.ok(wide[0]!.includes('── '), `wide top border prefix missing:\n${wide[0]}`)
  assert.ok(wide[0]!.includes('Working...'), `wide top border must keep the full status:\n${wide[0]}`)
  assert.match(wide[0]!, / ↑ \d+ more /u, `wide top border must keep the centered overflow label:\n${wide[0]}`)
  assert.ok(wide.every(line => visibleWidth(line) <= 80))

  const medium = renderAt(34)
  assert.equal(visibleWidth(medium[0]!), 34)
  assert.match(medium[0]!, / ↑ \d+ more /u, `34 cols must keep the overflow label:\n${medium[0]}`)
  assert.ok(!medium[0]!.includes('Working...'), `34 cols must drop the full status before the overflow label:\n${medium[0]}`)
  assert.ok(medium[0]!.includes('🐋') || medium[0]!.includes('🐳'), `34 cols must keep the spinner:\n${medium[0]}`)
  assert.ok(medium.every(line => visibleWidth(line) <= 34))

  const narrow = renderAt(14)
  assert.equal(visibleWidth(narrow[0]!), 14)
  assert.ok(!narrow[0]!.includes('↑'), `14 cols must squeeze out the overflow label:\n${narrow[0]}`)
  assert.ok(narrow[0]!.startsWith('── '), `14 cols must keep the top-border prefix:\n${narrow[0]}`)
  assert.ok(narrow.every(line => visibleWidth(line) <= 14))

  const tiny = renderAt(6)
  assert.match(tiny[0]!, /^── [🐋🐳]─$/u, `6 cols must render the spinner-only tier:\n${tiny[0]}`)
  assert.equal(visibleWidth(tiny[0]!), 6)
  assert.ok(tiny.every(line => visibleWidth(line) <= 6))

  const one = renderAt(1)
  assert.equal(visibleWidth(one[0]!), 1)
  assert.ok(!/[🐋🐳]/u.test(one[0]!), `1 col must fall back to a plain border:\n${one[0]}`)
  // The 1-column fallback is the changed surface; the base Editor's content
  // rows below it keep their own pre-existing wrapping behavior.
  assert.ok(!one[0]!.includes('Working'))
})

test('an idle or empty-message border render never emits a trailing space', () => {
  const indicator = new WorkingIndicator(() => {}, { frames: ['🐋'], message: '' })
  try {
    assert.equal(indicator.renderInBorder(20), '', 'inactive indicator renders nothing')
    indicator.start()
    assert.equal(indicator.renderInBorder(20), '🐋')
    assert.ok(!indicator.renderInBorder(20).endsWith(' '), 'empty message must not leave a trailing space')
    assert.equal(indicator.renderSpinnerInBorder(20), '🐋')
    assert.equal(indicator.renderInBorder(1), '', 'an emoji wider than the budget truncates to empty')
    assert.equal(indicator.renderSpinnerInBorder(1), '', 'an emoji wider than the budget truncates to empty')
  } finally {
    indicator.dispose()
  }
})

test('prompt injection follows the recorded scroll state, never border glyphs', async () => {
  const { vt, app } = startApp()
  app.setDraft('hello')
  app.setWorking(true)
  app.advancedHostStateForTest().setWorkingMessage('Uploading ↑')
  await vt.waitForRender()
  const rows = viewLines(vt)
  const top = rows.findIndex(row => row.includes('Uploading ↑'))
  assert.ok(top >= 0, `working override missing:\n${rows.join('\n')}`)
  assert.ok(rows[top]!.includes('── '), `override must paint inside the top border:\n${rows[top]}`)
  assert.ok(rows[top + 1]?.includes('❯'), `an unscrolled border with ↑ must still show the prompt:\n${rows.join('\n')}`)

  app.advancedHostStateForTest().setWorkingMessage(undefined)
  const draft = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join('\n')
  app.setDraft(draft)
  app.seatEditorForTest().setCursor(draft.length)
  const editor = app.seatEditorForTest().component

  const wide = editor.render(80).map(strip)
  assert.match(wide[0]!, / ↑ \d+ more /u, 'wide scrolled border must show the overflow label')
  assert.ok(!wide[1]!.includes('❯'), `a scrolled editor must not paint a floating prompt:\n${wide[1]}`)

  const narrow = editor.render(14).map(strip)
  assert.ok(!narrow[0]!.includes('↑'), `narrow scrolled border must drop the overflow label:\n${narrow[0]}`)
  assert.ok(!narrow[1]!.includes('❯'), `a dropped overflow label must not resurrect the prompt:\n${narrow[1]}`)
})

test('a plugin editor takeover moves the working status to its standalone row and back', async () => {
  const registry = new EditorRegistry()
  const { vt, app } = startApp(80, 24, { editorRegistry: registry })
  app.setWorking(true)
  await vt.waitForRender()
  let rows = viewLines(vt)
  let workingRow = rows.findIndex(row => row.includes('Working...'))
  assert.ok(workingRow >= 0, `embedded working status missing:\n${rows.join('\n')}`)
  assert.ok(rows[workingRow]!.includes('── '), 'host editor must embed the working status')
  assert.ok(rows[workingRow + 1]?.includes('❯'), 'host editor prompt must follow the top border')
  assert.equal(rows.filter(row => row.includes('Working...')).length, 1)

  const handle = registry.register({
    id: 'border-embed-plugin',
    priority: 0,
    create: () => pluginEditor('draft'),
  }, 'plugin')
  app.reconcileEditorNow()
  app.requestRender()
  await vt.waitForRender()
  rows = viewLines(vt)
  const standalone = rows.filter(row => row.includes('Working...'))
  assert.equal(standalone.length, 1, `exactly one standalone working row expected:\n${rows.join('\n')}`)
  assert.ok(!standalone[0]!.includes('── '), `standalone working row must not be a border:\n${rows.join('\n')}`)
  workingRow = rows.findIndex(row => row.includes('Working...'))
  assert.ok(rows.some(row => row.includes('plugin-editor-body')), `plugin editor missing:\n${rows.join('\n')}`)
  assert.ok(workingRow < rows.findIndex(row => row.includes('plugin-editor-body')),
    `standalone working row must sit above the plugin editor:\n${rows.join('\n')}`)

  handle.dispose()
  app.reconcileEditorNow()
  app.requestRender()
  await vt.waitForRender()
  rows = viewLines(vt)
  workingRow = rows.findIndex(row => row.includes('Working...'))
  assert.ok(workingRow >= 0, `restored embedded working status missing:\n${rows.join('\n')}`)
  assert.ok(rows[workingRow]!.includes('── '), `working status must return to the top border:\n${rows[workingRow]}`)
  assert.ok(rows[workingRow + 1]?.includes('❯'), `host prompt must return below the border:\n${rows.join('\n')}`)
  assert.equal(rows.filter(row => row.includes('Working...')).length, 1)
})

test('a temporary History seat keeps the working status quiet and restores the top border on close', async () => {
  const { vt, app } = startApp(80, 24, {
    historySearchRead: historyRead,
    historySearchDiag: fakeDiag,
    historySeatFactory: (options: unknown) => createRemoteHistorySeat({
      ...(options as RemoteHistorySeatOptions),
      debounceMs: 5,
    }),
    captureHistoryScope: () => {
      const isCurrent = (): boolean => true
      return {
        sessionId: undefined,
        isCurrent,
        remote: createHistoryScope(isCurrent),
      }
    },
  })
  app.setWorking(true)
  app.setFullscreen(true)
  await vt.waitForRender()
  let rows = viewLines(vt)
  let workingRow = rows.findIndex(row => row.includes('Working...'))
  assert.ok(workingRow >= 0, `embedded working status missing:\n${rows.join('\n')}`)
  assert.ok(rows[workingRow]!.includes('── '), 'host editor must embed the working status')
  assert.equal(fullscreenWorkingHeight(app), 0)

  vt.sendInput('\x12') // Ctrl+R opens History in the editor seat.
  await vt.waitForRender()
  rows = viewLines(vt)
  assert.ok(rows.some(row => row.includes('Input History')), `History tenant missing:\n${rows.join('\n')}`)
  assert.equal(app.focusSeatForTest(), 'editor-panel')
  assert.equal(rows.filter(row => row.includes('Working...')).length, 0,
    `a temporary seat occupant must not spawn a standalone working row:\n${rows.join('\n')}`)
  assert.equal(fullscreenWorkingHeight(app), 0, 'History keeps the working chrome at zero rows')

  vt.sendInput('\x1b')
  await vt.waitForRender()
  rows = viewLines(vt)
  workingRow = rows.findIndex(row => row.includes('Working...'))
  assert.ok(workingRow >= 0, `closing History must restore the embedded status:\n${rows.join('\n')}`)
  assert.ok(rows[workingRow]!.includes('── '), `working status must return to the top border:\n${rows[workingRow]}`)
  assert.ok(rows[workingRow + 1]?.includes('❯'), `host prompt must return below the border:\n${rows.join('\n')}`)
  assert.equal(rows.filter(row => row.includes('Working...')).length, 1)
  assert.equal(fullscreenWorkingHeight(app), 0, 'closing History keeps the working chrome embedded at zero rows')
})
