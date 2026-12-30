/**
 * Rendering-level regressions for the post-PR166 command convergence
 * (plan §11/§12): the real `kind: 'command'` node renders through the
 * Command-owned HOST path — slash-command icon family, status pill
 * vocabulary, verbatim args without a doubled separator, standalone
 * disclosure independent of the Focus root (the transcript-detail master
 * and the per-card click both own it, defaulting to the one-line
 * first-line preview), and an extension renderer that never receives a
 * command snapshot.
 * @module @xmoon76/dsh-pi-tui/command-rendering.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { TranscriptCommandMessage, TranscriptMessage, TranscriptSearchMatch } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { RendererRegistry } from '../../src/extension/internal/renderer-registry.ts'
import type { DisplayState } from '../../src/domain/display/preset.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(preset: DisplayState['preset'] = 'full', renderers?: RendererRegistry): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    displayState: { preset },
    ...(renderers === undefined ? {} : { renderers }),
  })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

function command(overrides: Partial<TranscriptCommandMessage> = {}): TranscriptCommandMessage {
  return {
    kind: 'command',
    commandId: CommandId('cmd-1'),
    seq: SessionSeq(1),
    time: 1,
    name: 'compact',
    args: null,
    outcome: null,
    ...overrides,
  }
}

async function view(vt: VirtualTerminal): Promise<string> {
  await vt.waitForRender()
  return vt.getViewport().join('\n')
}

async function clickCommand(vt: VirtualTerminal, name: string, x = 8): Promise<string> {
  const row = vt.getViewport().findIndex(line => line.includes('/' + name))
  assert.ok(row >= 0, 'command row must be visible')
  vt.sendInput(`\x1b[<0;${x};${row + 1}M`)
  vt.sendInput(`\x1b[<0;${x};${row + 1}m`)
  return view(vt)
}

test('the host command card keeps the slash-command icon row and status pill vocabulary', async () => {
  const { vt, app } = startApp()
  const messages: TranscriptMessage[] = [
    command({ commandId: CommandId('cmd-run'), name: 'compact' }),
    command({ commandId: CommandId('cmd-ok'), name: 'theme', args: 'dark', outcome: { kind: 'success', text: 'theme set to dark' } }),
    command({ commandId: CommandId('cmd-bad'), name: 'model', outcome: { kind: 'error', text: 'no such model' } }),
  ]
  app.setTranscript(messages, new Map())
  const rendered = await view(vt)
  assert.ok(rendered.includes('🎛'), `the slash-command icon family renders:\n${rendered}`)
  assert.ok(rendered.includes('/compact'), `the running row shows the slash command:\n${rendered}`)
  assert.ok(rendered.includes('[running]'), `the running pill:\n${rendered}`)
  assert.ok(rendered.includes('/theme dark'), `name + args render:\n${rendered}`)
  assert.ok(rendered.includes('[ok]'), `the success pill:\n${rendered}`)
  assert.ok(rendered.includes('theme set to dark'), `the outcome preview renders:\n${rendered}`)
  assert.ok(rendered.includes('[error]'), `the error pill:\n${rendered}`)
  assert.ok(!rendered.includes('executed'), `no synthetic 'executed' result body:\n${rendered}`)
  app.stop()
})

test('verbatim rawInput args never double the separator whitespace', async () => {
  const { vt, app } = startApp()
  // The official args are parseCommand's VERBATIM rawInput INCLUDING the
  // separator whitespace after the name — a leading space must not become
  // two, and a spaceless fragment still gets exactly one separator.
  app.setTranscript([
    command({ commandId: CommandId('cmd-v1'), name: 'deploy', args: ' now' }),
    command({ commandId: CommandId('cmd-v2'), name: 'deploy', args: 'now' }),
  ], new Map())
  const rendered = await view(vt)
  const doubled = rendered.includes('/deploy  now')
  assert.ok(!doubled, `a verbatim leading space must not double the separator:\n${rendered}`)
  assert.equal(rendered.split('\n').filter(line => line.includes('/deploy now')).length, 2, `the verbatim args render after one separator:\n${rendered}`)
  app.stop()
})

test('the regular default is the one-line first-line preview; the master reveals the full body', async () => {
  const { vt, app } = startApp()
  const outcome = `first preview line of a long outcome\nsecond body line ${'x'.repeat(50)}\nthird body line`
  const target = command({ name: 'export', outcome: { kind: 'success', text: outcome } })
  app.setTranscript([target], new Map())
  let rendered = await view(vt)
  assert.ok(rendered.includes('/export'), `the row head:\n${rendered}`)
  assert.ok(rendered.includes('first preview line'), `the folded one-line preview is visible:\n${rendered}`)
  assert.ok(!rendered.includes('third body line'), `the folded preview is ONE line, not the whole body:\n${rendered}`)
  assert.equal(app.isTranscriptDetailExpanded(), false, 'the master defaults to compact')
  assert.ok(rendered.includes('to expand'))
  // The ordinary transcript-detail owner (Ctrl+O) reveals the full body.
  app.setTranscriptDetailExpanded(true)
  rendered = await view(vt)
  assert.ok(rendered.includes('third body line'), `the master reveals the full outcome:\n${rendered}`)
  // And back: the master collapse returns the one-line preview.
  app.setTranscriptDetailExpanded(false)
  rendered = await view(vt)
  assert.ok(!rendered.includes('third body line'), `the master collapse folds it again:\n${rendered}`)
  app.setTranscript([command({ commandId: CommandId('cmd-clean'), name: 'theme', outcome: { kind: 'success', text: 'theme set to dark' } })], new Map())
  const clean = await view(vt)
  assert.ok(clean.includes('theme set to dark'))
  assert.ok(!clean.includes('to expand'), clean)
  app.stop()
})

test('fullscreen Focus gives command its own click disclosure, independent of another card', async () => {
  const { vt, app } = startApp('focus')
  app.setFullscreen(true)
  app.setTranscript([
    command({ name: 'export', outcome: { kind: 'success', text: 'export preview\nEXPORT_BODY' } }),
    command({ commandId: CommandId('cmd-other'), name: 'theme', outcome: { kind: 'success', text: 'theme preview\nTHEME_BODY' } }),
  ], new Map())
  const initial = await view(vt)
  assert.ok(initial.includes('/export') && initial.includes('/theme'))
  assert.ok(!initial.includes('EXPORT_BODY') && !initial.includes('THEME_BODY'))
  assert.ok(initial.includes('(click to expand)'), `fullscreen Focus advertises click:\n${initial}`)
  assert.ok(!initial.includes('(ctrl+o to expand)'), `no dead Ctrl+O hint in fullscreen Focus:\n${initial}`)
  const expanded = await clickCommand(vt, 'export')
  assert.ok(expanded.includes('EXPORT_BODY'), expanded)
  assert.ok(!expanded.includes('THEME_BODY'), expanded)
  const collapsed = await clickCommand(vt, 'export', 12)
  assert.ok(!collapsed.includes('EXPORT_BODY'), collapsed)
  assert.ok(collapsed.includes('export preview'), collapsed)
  app.stop()
})

test('fullscreen Focus command hint is click-owned; regular keeps the expand key and disabled regular fails open', async () => {
  const { vt, app } = startApp('focus')
  app.setFullscreen(true)
  app.setTranscript([
    command({ name: 'export', outcome: { kind: 'success', text: 'export preview\nEXPORT_BODY' } }),
  ], new Map())
  let rendered = await view(vt)
  assert.ok(rendered.includes('(click to expand)'), `fullscreen Focus advertises click:\n${rendered}`)
  assert.ok(!rendered.includes('(ctrl+o to expand)'), `no dead Ctrl+O hint in fullscreen Focus:\n${rendered}`)
  const expanded = await clickCommand(vt, 'export')
  assert.ok(expanded.includes('EXPORT_BODY'), expanded)
  const collapsed = await clickCommand(vt, 'export', 12)
  assert.ok(!collapsed.includes('EXPORT_BODY'), collapsed)
  assert.ok(collapsed.includes('(click to expand)'), `the folded command restores click:\n${collapsed}`)

  app.setFullscreen(false)
  rendered = await view(vt)
  assert.ok(rendered.includes('(ctrl+o to expand)'), `regular Focus keeps the expand key hint:\n${rendered}`)
  assert.ok(!rendered.includes('(click to expand)'), `regular Focus drops the click hint:\n${rendered}`)

  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.toggleExpand': false }))
  rendered = await view(vt)
  assert.ok(rendered.includes('EXPORT_BODY'), `regular with the key disabled fails open:\n${rendered}`)
  assert.ok(!rendered.includes('to expand'), `no dead expand hint when the key is disabled:\n${rendered}`)
  app.stop()
})

test('an extension message renderer never receives a command snapshot', async () => {
  const registry = new RendererRegistry()
  let messageCalls = 0
  registry.registerMessageRenderer({
    id: 'capture-message', order: 1,
    render: snapshot => {
      messageCalls += 1
      return { kind: 'text', spans: [{ text: `PLUGIN-MESSAGE-${(snapshot as { kind?: string }).kind ?? '?'}` }] }
    },
  }, 'test')
  const { vt, app } = startApp('full', registry)
  app.setTranscript([command({ name: 'compact', outcome: { kind: 'success', text: 'done' } })], new Map())
  const rendered = await view(vt)
  assert.equal(messageCalls, 0, 'the message chain never sees a command (host-owned snapshot)')
  assert.ok(rendered.includes('/compact'), `the host card renders instead:\n${rendered}`)
  assert.ok(!rendered.includes('PLUGIN'), `no plugin view leaks in:\n${rendered}`)
  app.stop()
})

test('a search hit in the outcome body reveals the command with the matched content', async () => {
  const { vt, app } = startApp()
  const target = command({ name: 'export', args: 'unique-arg-token', outcome: { kind: 'success', text: 'first line\nneedle-in-outcome body' } })
  app.setTranscript([target], new Map())
  assert.ok(!(await view(vt)).includes('needle-in-outcome'))
  const match: TranscriptSearchMatch = { id: 0, turn: 0, occurrence: 0, source: { kind: 'command-field', field: 'outcome' }, sourceOccurrence: 0 }
  app.setTranscriptSearchPresentation({
    matchMessages: new Set([target]),
    target: { query: 'needle', match, message: target },
    grantReveal: true,
  })
  const rendered = await view(vt)
  assert.ok(rendered.includes('needle-in-outcome'), `the revealed matched body is visible:\n${rendered}`)
  app.stop()
})

test('the combined manual-compaction card renders the fused command facts', async () => {
  const { vt, app } = startApp()
  const fused: TranscriptCommandMessage = command({
    commandId: CommandId('cmd-fused'), name: 'compact',
    outcome: { kind: 'success', text: 'distinctive fused outcome' },
  })
  const compaction: TranscriptMessage = {
    kind: 'compaction', turn: 3, text: 'summary body', items: 4, tokens: 120,
    sourceCommandId: CommandId('cmd-fused'), sourceCommand: fused,
  }
  app.setTranscript([compaction], new Map())
  const rendered = await view(vt)
  assert.ok(rendered.includes('Context compacted'), `the compaction state titles the combined card:\n${rendered}`)
  assert.ok(rendered.includes('/compact'), `the fused command name is part of the combined presentation:\n${rendered}`)
  assert.ok(rendered.includes('distinctive fused outcome'), `the command outcome is the presentation fallback:\n${rendered}`)
  app.stop()
})

test('a multiline fused outcome folds to ONE preview row in the combined card', async () => {
  const { vt, app } = startApp()
  const fused: TranscriptCommandMessage = command({
    commandId: CommandId('cmd-multi'), name: 'compact',
    outcome: { kind: 'success', text: 'first fused line\nsecond fused line\nthird fused line' },
  })
  const compaction: TranscriptMessage = {
    kind: 'compaction', turn: 3, text: 'summary body', items: 4, tokens: 120,
    sourceCommandId: CommandId('cmd-multi'), sourceCommand: fused,
  }
  app.setTranscript([compaction], new Map())
  const rendered = await view(vt)
  assert.ok(rendered.includes('first fused line'), `the folded combined card shows the one-line fallback:\n${rendered}`)
  assert.ok(!rendered.includes('third fused line'), `a multiline fused outcome never renders multiple folded rows:\n${rendered}`)
  app.stop()
})

test('a no-text fused command error still titles the combined card as failed', async () => {
  const { vt, app } = startApp()
  const fused: TranscriptCommandMessage = command({
    commandId: CommandId('cmd-quiet'), name: 'compact',
    outcome: { kind: 'error' },
  })
  const compaction: TranscriptMessage = {
    kind: 'compaction', turn: 3, text: '', items: 0, tokens: 0,
    sourceCommandId: CommandId('cmd-quiet'), sourceCommand: fused,
  }
  app.setTranscript([compaction], new Map())
  const rendered = await view(vt)
  assert.ok(rendered.includes('Compaction failed'), `the error KIND drives the failed title even without text:\n${rendered}`)
  assert.ok(!rendered.includes('Context compacted'), `a failed manual command never titles as compacted:\n${rendered}`)
  app.stop()
})

test('a width-truncated folded outcome keeps the disclosure hint visible', async () => {
  const vt = new VirtualTerminal(40, 20)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const outcome = 'x'.repeat(39)
  app.setTranscript([command({ name: 'export', outcome: { kind: 'success', text: outcome } })], new Map())
  const rendered = await view(vt)
  assert.ok(rendered.includes('to expand'), `a width cut keeps the hint inside the 40-col viewport:\n${rendered}`)
  app.stop()
})
