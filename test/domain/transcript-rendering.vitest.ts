import type { DisplayState } from '../../src/domain/display/preset.ts'
import assert from 'node:assert/strict'
import { createRenderingHarness } from '../support/rendering-harness.ts'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssistantLiveChunk } from '../../src/runtime/assistant-stream-port.ts'
import { isDiffResult } from '../../src/tui/transcript/diff-projection.ts'
import { renderDiffLine } from '../../src/tui/components/transcript/diff.ts'
import {
  focusToolDisplay,
  foldedCallPreview,
  genericRawInputLines,
  parseReadEnvelopes,
  parseSkillEnvelope,
  readFoldedPreview,
  resultTextLines,
  subagentModelDisplay,
  systemContextBody,
  toolCardHeader,
  toolIconSemantic,
  toolPresenterFrom,
  webCardLines,
} from '../../src/tui/transcript/tool-presentation.ts'
import { sanitizedPhysicalLine } from '../../src/tui/presentation/lines.ts'
import { createClientToolPresenter } from '../../src/tui/transcript/client-tool-presenter.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { HostKeybindingManager } from '../../src/tui/keybindings/manager.ts'
import { KeybindingEditorPanel } from '../../src/tui/keybindings/ui/list.ts'
import { buildKeybindingEditorModel } from '../../src/tui/keybindings/ui/model.ts'
import { RendererRegistry } from '../../src/extension/internal/renderer-registry.ts'
import { darkColors, lightColors } from '../../src/domain/display/theme.ts'
import { color, currentPalette, setTheme } from '../../src/tui/theme/runtime.ts'
import { iconFor } from '../../src/tui/icons.ts'
import { TuiApp, BulletedComponent, TRANSCRIPT_RIGHT_GUTTER, transcriptContentWidth, TranscriptGutterComponent, type TranscriptViewportAnchor } from '../../src/tui-app.ts'
import { AssistantMarkdownComponent } from '../../src/tui/components/transcript/assistant-markdown-source-proof.ts'
import { HOST_MARKDOWN_OPTIONS, markdownTheme } from '../../src/tui/theme/runtime.ts'
import { WorkingIndicator, workingFramesFor } from '../../src/tui/components/working-indicator.ts'
import { TranscriptFolder, type TranscriptMessage, type TurnActivity, type WorkflowRunId } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { getCapabilities, Markdown, resetCapabilitiesCache, setCapabilities, sliceByColumn, Text, visibleWidth, wrapTextWithAnsi, stripTerminalSequences, type Terminal } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage } from '../support/embedded-page-harness.ts'
import { hasFocusHeader } from '../support/focus-header.ts'

const { startedApps, disposeStartedApps, startApp, viewport, startAppWithWrites, clickCell } = createRenderingHarness()
beforeEach(() => {
  vi.stubEnv('NO_COLOR', '')
  vi.stubEnv('FORCE_COLOR', '')
  vi.stubEnv('CI', '')
})
afterEach(() => {
  disposeStartedApps()
  vi.unstubAllEnvs()
})

test('diff detection and line colorization', () => {
  assert.equal(isDiffResult('edit', 'plain'), true)
  assert.equal(isDiffResult('apply_patch', 'plain'), true)
  assert.equal(isDiffResult('bash', 'diff --git a/x b/x\n@@ -1 +1 @@'), true)
  assert.equal(isDiffResult('bash', 'just output'), false)
  assert.equal(renderDiffLine('+added'), color.success('+added'))
  assert.equal(renderDiffLine('-removed'), color.error('-removed'))
  assert.equal(renderDiffLine('@@ -1,3 +1,3 @@'), color.textDim('@@ -1,3 +1,3 @@'))
  assert.equal(renderDiffLine('+++ b/x'), color.textDim('+++ b/x'))
  assert.equal(renderDiffLine(' context'), ' context')
})

test('latex stays RAW in assistant markdown (kimi-parity product decision)', async () => {
  // renderLatex: false everywhere (HOST_MARKDOWN_OPTIONS): the Earendil
  // 0.84.4 re-vendor introduced LaTeX-to-Unicode rendering defaulting to
  // ON, which silently changed transcript rendering; the host keeps the
  // pre-re-vendor behavior (raw $...$ text) until an explicit setting
  // opts in.
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'Energy $E=mc^2$ rules' }])
  const view = await viewport(vt)
  assert.ok(view.includes('E=mc^2'), `latex source must render verbatim:\n${view}`)
  assert.ok(!view.includes('²'), `latex must not render to unicode yet:\n${view}`)
})

test('alt+t toggles thinking detail (compact preview ↔ full body; never hidden)', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'thinking', turn: 0, text: 'first thought\nsecret reasoning' }])
  let view = await viewport(vt)
  assert.ok(view.includes('secret reasoning'), `compact preview missing:\n${view}`)
  assert.ok(view.includes('(alt+t to expand)'), `compact hint missing:\n${view}`)
  assert.ok(!view.includes('first thought'), `full body leaked while compact:\n${view}`)
  vt.sendInput('\x1bt') // alt+t
  view = await viewport(vt)
  assert.ok(view.includes('first thought'), `thinking not expanded:\n${view}`)
  assert.ok(!view.includes('(alt+t to expand)'), `expanded block must drop the compact hint:\n${view}`)
  assert.equal(app.isThinkingExpanded(), true)
  vt.sendInput('\x1bt')
  view = await viewport(vt)
  assert.ok(view.includes('secret reasoning'), `compact preview must return:\n${view}`)
  assert.ok(view.includes('(alt+t to expand)'), `compact hint must return:\n${view}`)
  assert.ok(!view.includes('first thought'), `compact must never show the full body:\n${view}`)
})

test('the message component cache is pruned to the live transcript', () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const cache = (app as unknown as { messageComponents: Map<object, unknown> }).messageComponents
  const messages: { kind: 'user'; turn: number; text: string }[] = []
  for (let i = 0; i < 50; i += 1) {
    messages.push({ kind: 'user', turn: i, text: `message ${i}` })
  }
  app.setTranscript(messages)
  assert.ok(cache.size >= 50, 'the live messages are cached')
  // The window slides forward in a long session: the cache must shrink to
  // the live set instead of growing to full-history size.
  app.setTranscript(messages.slice(45))
  assert.equal(cache.size, 5, 'the cache must shrink to the live set')
  // A completely fresh window disposes the previous entries.
  app.setTranscript([{ kind: 'user', turn: 100, text: 'fresh' }])
  assert.equal(cache.size, 1, 'entries from the previous window must be disposed')
  app.stop()
})

test('open opaque display changes invalidate the assistant cache and render in order', async () => {
  const folder = new TranscriptFolder()
  folder.apply([
    {
      type: 'turn/start',
      seq: 0,
      time: 1_700_000_000_000,
      data: { turn: 0 },
    } as SessionEvent,
    {
      type: 'step/start',
      seq: 1,
      time: 1_700_000_000_001,
      data: { turn: 0, step: 0 },
    } as SessionEvent,
  ])
  const input = (chunk: AssistantLiveChunk, time: number) => folder.applyLiveInput({
    kind: 'chunk', sessionId: 'test', attemptId: 'attempt', turn: 0, step: 0, time, chunk,
  })
  input({ type: 'text-delta', index: 0, text: 'before' }, 2)
  const message = folder.messages()[0]
  assert.ok(message !== undefined && message.kind === 'assistant')

  const { vt, app } = startApp()
  app.setTranscript([message])
  await viewport(vt)
  const cache = (app as unknown as { messageComponents: Map<object, { component: object }> }).messageComponents
  const before = cache.get(message)?.component
  assert.ok(before !== undefined)

  input({ type: 'block-start', index: 1, blockType: 'future-test-block' }, 3)
  const projected = folder.messages()[0]
  assert.strictEqual(projected, message, 'live folding updates the cached message object in place')
  assert.equal(message.text, 'before', 'semantic text must remain unchanged')
  assert.equal(message.content, undefined, 'open opaque display must not become semantic content')
  app.setTranscript([projected])
  const after = cache.get(projected)?.component
  assert.ok(after !== undefined)
  assert.notStrictEqual(after, before, 'displayBlocks must be part of the component cache identity')

  const pendingView = await viewport(vt)
  const beforeIndex = pendingView.indexOf('before')
  const pendingIndex = pendingView.indexOf('Unknown block: future-test-block')
  assert.ok(beforeIndex >= 0 && pendingIndex > beforeIndex,
    `ordered open projection missing:\n${pendingView}`)
  assert.ok(pendingView.includes('\nnull'), `open opaque rows must use a null payload:\n${pendingView}`)

  input({ type: 'block-start', index: 1, blockType: 'future-test-block' }, 4)
  app.setTranscript([projected])
  assert.strictEqual(cache.get(projected)?.component, after, 'duplicate block-start must not invalidate the unchanged display projection')

  input({
    type: 'block-end', index: 1,
    block: { type: 'future-test-block', payload: { value: 'done' } },
  } as never, 5)
  app.setTranscript([projected])
  const finalized = cache.get(projected)?.component
  assert.ok(finalized !== undefined)
  assert.notStrictEqual(finalized, after, 'authoritative block-end must replace the pending component')

  input({
    type: 'block-end', index: 1,
    block: { type: 'future-test-block', payload: { value: 'duplicate' } },
  } as never, 6)
  input({ type: 'text-delta', index: 1, text: 'ignored after freeze' }, 7)
  app.setTranscript([projected])
  assert.strictEqual(cache.get(projected)?.component, finalized, 'frozen duplicates and deltas must not invalidate the unchanged projection')

})

test('empty same-lane deltas preserve component identity while first ownership remains effective', () => {
  const folder = new TranscriptFolder()
  folder.apply([
    {
      type: 'turn/start', seq: 0, time: 1_700_000_000_000,
      data: { turn: 0 },
    } as SessionEvent,
    {
      type: 'step/start', seq: 1, time: 1_700_000_000_001,
      data: { turn: 0, step: 0 },
    } as SessionEvent,
  ])
  const input = (chunk: AssistantLiveChunk, time: number) => folder.applyLiveInput({
    kind: 'chunk', sessionId: 'test', attemptId: 'attempt', turn: 0, step: 0, time, chunk,
  })
  input({ type: 'text-delta', index: 0, text: 'stable' }, 2)
  const { app } = startApp()
  app.setTranscript(folder.messages())
  const cache = (app as unknown as { messageComponents: Map<object, { component: object }> }).messageComponents
  const firstAssistant = folder.messages().find(message => message.kind === 'assistant')
  assert.ok(firstAssistant !== undefined && firstAssistant.kind === 'assistant')
  const textComponent = cache.get(firstAssistant)?.component
  assert.ok(textComponent !== undefined)

  input({ type: 'text-delta', index: 0, text: '' }, 3)
  app.setTranscript(folder.messages())
  assert.strictEqual(cache.get(firstAssistant)?.component, textComponent, 'empty text delta must not churn an existing text lane')

  input({ type: 'reasoning-delta', index: 1, text: 'thinking' }, 4)
  app.setTranscript(folder.messages())
  const thinking = folder.messages().find(message => message.kind === 'thinking')
  assert.ok(thinking !== undefined && thinking.kind === 'thinking')
  const thinkingComponent = cache.get(thinking)?.component
  assert.ok(thinkingComponent !== undefined)
  input({ type: 'reasoning-delta', index: 1, text: '' }, 5)
  app.setTranscript(folder.messages())
  assert.strictEqual(cache.get(thinking)?.component, thinkingComponent, 'empty reasoning delta must not churn an existing reasoning lane')

  input({ type: 'tool-call-delta', index: 2, id: ToolCallId('empty-delta-call'), name: 'bash', argumentsDelta: '{}' }, 6)
  app.setTranscript(folder.messages())
  const assistantAfterTool = folder.messages().find(message => message.kind === 'assistant')
  assert.ok(assistantAfterTool !== undefined && assistantAfterTool.kind === 'assistant')
  const toolComponent = cache.get(assistantAfterTool)?.component
  assert.ok(toolComponent !== undefined)
  input({ type: 'tool-call-delta', index: 2, id: ToolCallId('renamed-delta-call'), name: 'bash', argumentsDelta: '' }, 7)
  app.setTranscript(folder.messages())
  assert.strictEqual(cache.get(assistantAfterTool)?.component, toolComponent,
    'a changed tool-call id must not override the first owner of the indexed block')
  input({ type: 'tool-call-delta', index: 2, id: ToolCallId('empty-delta-call'), name: 'zsh', argumentsDelta: '' }, 8)
  app.setTranscript(folder.messages())
  const renamedNameComponent = cache.get(assistantAfterTool)?.component
  assert.ok(renamedNameComponent !== undefined)
  assert.notStrictEqual(renamedNameComponent, toolComponent, 'a changed tool-call name must invalidate the component')
  input({ type: 'tool-call-delta', index: 2, id: ToolCallId('empty-delta-call'), name: 'zsh', argumentsDelta: '' }, 9)
  app.setTranscript(folder.messages())
  assert.strictEqual(cache.get(assistantAfterTool)?.component, renamedNameComponent, 'an empty unchanged tool-call delta must not churn the component')

  input({ type: 'block-start', index: 4, blockType: 'future-empty-transition' }, 10)
  app.setTranscript(folder.messages())
  const opaqueComponent = cache.get(assistantAfterTool)?.component
  assert.ok(opaqueComponent !== undefined)
  input({ type: 'text-delta', index: 4, text: '' }, 11)
  app.setTranscript(folder.messages())
  const emptyTransitionComponent = cache.get(assistantAfterTool)?.component
  assert.ok(emptyTransitionComponent !== undefined)
  assert.notStrictEqual(emptyTransitionComponent, opaqueComponent, 'opaque to empty known state must invalidate the component')
  assert.equal(assistantAfterTool.displayBlocks?.some(block => block.kind === 'open-opaque') ?? false, false,
    'opaque to empty known state must remove the display-only row')

  input({ type: 'text-delta', index: 3, text: '' }, 12)
  input({ type: 'block-start', index: 3, blockType: 'future-claimed' }, 9)
  const claimed = folder.messages().find(message => message.kind === 'assistant')
  assert.ok(claimed !== undefined && claimed.kind === 'assistant')
  assert.equal(claimed.displayBlocks?.some(block => block.kind === 'open-opaque' && block.blockType === 'future-claimed') ?? false, false,
    'an empty first delta still owns its index against a later block-start')
})

test('mixed assistant text and open opaque rows render in display order', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'assistant',
    turn: 0,
    text: 'beforeafter',
    displayBlocks: [
      { kind: 'content', block: { type: 'text', text: 'before' } },
      { kind: 'open-opaque', blockType: 'future-test-block' },
      { kind: 'content', block: { type: 'text', text: 'after' } },
    ],
  } as never])
  const view = await viewport(vt)
  const beforeIndex = view.indexOf('before')
  const pendingIndex = view.indexOf('Unknown block: future-test-block')
  const afterIndex = view.indexOf('after')
  assert.ok(beforeIndex >= 0 && pendingIndex > beforeIndex && afterIndex > pendingIndex,
    `mixed display order broken:\n${view}`)

  app.setTranscript([{
    kind: 'assistant',
    turn: 0,
    text: 'beforeafter',
    displayBlocks: [
      { kind: 'content', block: { type: 'text', text: 'before' } },
      { kind: 'content', block: { type: 'future-test-block', payload: { value: 'done' } } },
      { kind: 'content', block: { type: 'text', text: 'after' } },
    ],
  } as never])
  const finalizedView = await viewport(vt)
  const finalizedBeforeIndex = finalizedView.indexOf('before')
  const finalizedBlockIndex = finalizedView.indexOf('Unknown block: future-test-block')
  const finalizedAfterIndex = finalizedView.indexOf('after')
  assert.ok(finalizedBeforeIndex >= 0 && finalizedBlockIndex > finalizedBeforeIndex && finalizedAfterIndex > finalizedBlockIndex,
    `finalized display order broken:\n${finalizedView}`)
  assert.ok(finalizedView.includes('"value": "done"'), `finalized payload missing:\n${finalizedView}`)
  assert.ok(!finalizedView.includes('\nnull'), `pending null row survived finalization:\n${finalizedView}`)
})

test('open opaque rows remain width-safe on a narrow viewport', async () => {
  const { vt, app } = startApp(24, 12)
  app.setTranscript([{
    kind: 'assistant',
    turn: 0,
    text: '',
    displayBlocks: [{ kind: 'open-opaque', blockType: 'future-test-block' }],
  } as never])
  const view = await viewport(vt)
  assert.ok(view.includes('Unknown block:'), `narrow pending row missing:\n${view}`)
  assert.ok(view.includes('null'), `narrow pending null payload missing:\n${view}`)
  for (const line of view.split('\n')) {
    assert.ok(visibleWidth(stripTerminalSequences(line)) <= 24, `line exceeds narrow width: ${line}`)
  }
})

test('open opaque assistant rows bypass semantic plugin renderers', async () => {
  const registry = new RendererRegistry()
  registry.registerMessageRenderer({
    id: 'assistant-plugin',
    render: () => ({ kind: 'text', spans: [{ text: 'PLUGIN' }] }),
  }, 'test-owner')
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { renderers: registry })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'assistant',
    turn: 0,
    text: '',
    displayBlocks: [{ kind: 'open-opaque', blockType: 'future-test-block' }],
  } as never])
  const view = await viewport(vt)
  assert.ok(view.includes('Unknown block: future-test-block'), `host pending row missing:\n${view}`)
  assert.ok(view.includes('\nnull'), `host pending payload missing:\n${view}`)
  assert.ok(!view.includes('PLUGIN'), `semantic plugin renderer swallowed the pending row:\n${view}`)

  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'settled' } as never])
  const settledView = await viewport(vt)
  assert.ok(settledView.includes('PLUGIN'), `semantic plugin renderer did not recover after finalization:\n${settledView}`)
  assert.ok(!settledView.includes('Unknown block: future-test-block'),
    `pending opaque fallback survived finalization:\n${settledView}`)
  assert.ok(!settledView.includes('\nnull'), `pending null payload survived finalization:\n${settledView}`)
})

test('interrupted open opaque rows retain the stopped marker', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'assistant',
    turn: 0,
    text: '',
    displayBlocks: [{ kind: 'open-opaque', blockType: 'future-test-block' }],
    interrupted: true,
  } as never])
  const view = await viewport(vt)
  assert.ok(view.includes('Unknown block: future-test-block'), `interrupted pending row missing:\n${view}`)
  assert.ok(view.includes('(interrupted)'), `interrupted marker missing:\n${view}`)
})

test('local card push/replace/clear prune the component cache too', () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const cache = (app as unknown as { messageComponents: Map<object, unknown> }).messageComponents
  const locals = (app as unknown as { localMessages: object[] }).localMessages
  // 200 distinct cards, each running→settled: every replacement is a NEW
  // object, so without pruning the cache would hold the replaced running
  // card AND the settled one (400). The cache must track the LIVE locals.
  for (let i = 0; i < 200; i += 1) {
    const running = app.pushLocalMessage({
      kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'bash',
      args: `{"i":${i}}`, result: '', status: 'running',
    })
    app.updateLocalMessage(running, {
      kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'bash',
      args: `{"i":${i}}`, result: 'done', status: 'ok',
    })
  }
  assert.equal(cache.size, 200, 'each settled card cached once; replaced running objects pruned')
  assert.equal(cache.size, locals.length, 'the cache tracks the live local cards, never more')
  // Clearing the locals empties their cache entries (a bare session
  // transcript repaint is NOT required to trigger this).
  app.clearLocalMessages()
  assert.equal(cache.size, 0, 'clearLocalMessages must drop the local cache entries')
  app.stop()
})

test('tool card headers show the design title and the args summary', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"ls -la","cwd":"/tmp"}',
    result: 'done', status: 'ok',
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Bash ls -la [ok]'), `design title missing:\n${view}`)
  assert.ok(!view.includes('command=ls -la'), `raw key-arg format leaked:\n${view}`)
})

/** One run_code card with two nested sub-calls (a failed bash + an ok read). */
function ptcCodeCard(): Extract<TranscriptMessage, { kind: 'tool' }> {
  return {
    kind: 'tool', turn: 0, name: 'run_code',
    args: '{"code":"print(1)","description":"Inspect project and run tests"}',
    result: 'program output', status: 'ok',
    subCalls: [
      {
        kind: 'tool', turn: 0, name: 'bash', args: '{"command":"npm test","description":"Run focused test suite"}',
        result: '1 failed\n2 failed\n3 failed\n4 failed\n[exit code: 2]', status: 'ok',
        subCallId: 'code-1:code:1', parentCallId: 'code-1', rootCallId: 'code-1',
      },
      {
        kind: 'tool', turn: 0, name: 'read', args: '{"file_path":"a.ts","offset":1,"limit":200}',
        result: 'file content', status: 'ok',
        subCallId: 'code-1:code:2', parentCallId: 'code-1', rootCallId: 'code-1',
      },
    ],
  }
}

test('PTC sub-call rows stay visible under a collapsed Code card, header-only', async () => {
  const { vt, app } = startApp()
  app.setTranscript([ptcCodeCard()])
  const view = await viewport(vt)
  assert.ok(view.includes('Code'), `root Code card missing:\n${view}`)
  assert.ok(view.includes('Bash'), `child header must stay visible under a collapsed Code card:\n${view}`)
  assert.ok(view.includes('Read'), `child header must stay visible under a collapsed Code card:\n${view}`)
  // Regular mode: collapsed children are header-only (no body rows at all)
  // so long nested output never floods the transcript; Ctrl+O on the root
  // reveals everything.
  assert.ok(!view.includes('1 failed'), `no child body rows while the root stays collapsed:\n${view}`)
  assert.ok(view.includes('▶'), `the child header carries a disclosure affordance:\n${view}`)
})

test('a click on a PTC sub-call header expands only that child body', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscript([ptcCodeCard()])
  await vt.waitForRender()
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const lines = view.split('\n')
  const bashIdx = lines.findIndex(line => strip(line).includes('Bash'))
  assert.ok(bashIdx >= 0, `bash child row missing:\n${view}`)
  clickCell(vt, 10, bashIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  assert.ok(view.includes('4 failed'), `clicked child body must expand fully:\n${view}`)
  assert.ok(view.includes('[exit code: 2]'), `the exit marker stays in the expanded body:\n${view}`)
  assert.ok(view.includes('▼'), `the expanded child shows the open affordance:\n${view}`)
  assert.ok(!view.includes('file content'), `the other child stays collapsed:\n${view}`)
})

test('a manually-expanded PTC child can still be collapsed while a search target covers it', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  const card = ptcCodeCard()
  app.setTranscript([card])
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  // Manually expand the first child BEFORE the search navigation exists.
  let bashIdx = vt.getViewport().join('\n').split('\n').findIndex(line => strip(line).includes('Bash'))
  clickCell(vt, 10, bashIdx)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('4 failed'), 'precondition: the child is manually expanded')

  // A search target that covers the SAME child (already in the manual set).
  app.setTranscriptSearchTarget({
    query: 'failed',
    match: {
      id: 0, turn: 0, occurrence: 0,
      source: { kind: 'subcall-field', subCallIds: ['code-1:code:1'], field: 'result' },
      sourceOccurrence: 0,
    },
    message: card,
  })
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('4 failed'), 'the search target keeps the child open')

  // One explicit click must COLLAPSE it (not be reopened by the search force).
  bashIdx = vt.getViewport().join('\n').split('\n').findIndex(line => strip(line).includes('Bash'))
  clickCell(vt, 10, bashIdx)
  await vt.waitForRender()
  assert.ok(!vt.getViewport().join('\n').includes('4 failed'), 'the explicit click must collapse the search-forced child')
  app.setFullscreen(false)
  app.stop()
})

test('a PTC sub-call press cannot transfer after a sibling settle reflow (mouse parity)', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscriptDetailExpanded(true)
  const message: Extract<TranscriptMessage, { kind: 'tool' }> = {
    kind: 'tool', turn: 0, name: 'run_code',
    args: '{"code":"print(1)"}', result: 'program output', status: 'ok',
    subCalls: [
      {
        kind: 'tool', turn: 0, name: 'bash', args: '{"command":"npm test"}',
        result: 'running', status: 'running',
        subCallId: 'code-1:code:1', parentCallId: 'code-1', rootCallId: 'code-1',
      },
      {
        kind: 'tool', turn: 0, name: 'read', args: '{"file_path":"a.ts"}',
        result: 'file content', status: 'ok',
        subCallId: 'code-1:code:2', parentCallId: 'code-1', rootCallId: 'code-1',
      },
    ],
  }
  app.setTranscript([message])
  await vt.waitForRender()
  // Expand subcall A (the bash child) so its body rows show.
  let view = await viewport(vt)
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const bashIdx = view.split('\n').findIndex(line => strip(line).includes('Bash'))
  assert.ok(bashIdx >= 0, `bash child row missing:\n${view}`)
  clickCell(vt, 10, bashIdx)
  await vt.waitForRender()
  view = await viewport(vt)
  const readIdx = view.split('\n').findIndex(line => strip(line).includes('Read'))
  assert.ok(readIdx >= 0, `read child row missing:\n${view}`)
  // Press the Read (B) header (no release): the press identity is
  // ptc:<token>:code-1:code:2.
  vt.sendInput(`\x1b[<0;10;${readIdx + 1}M`)
  await vt.waitForRender()
  // Subcall A settles with a multiline result: the SAME root message
  // object is unchanged, A's body grows, and B's header moves down.
  message.subCalls![0]!.result = '1 failed\n2 failed\n3 failed\n4 failed\n[exit code: 2]'
  app.setTranscript([message])
  await vt.waitForRender()
  view = await viewport(vt)
  const readAfter = view.split('\n').findIndex(line => strip(line).includes('Read'))
  assert.ok(readAfter > readIdx, `B's header must move down after A's growth:\n${view}`)
  // Release on the old cell: the click must NOT toggle the root card
  // (the press identity is B's sub-call; the cell is now A's body).
  vt.sendInput(`\x1b[<0;10;${readIdx + 1}m`)
  await vt.waitForRender()
  const overrides = (app as unknown as { expandedOverride: Map<unknown, boolean> }).expandedOverride
  assert.equal(overrides.size, 0, `the stale sub-call press must not toggle the root card:\n${vt.getViewport().join('\n')}`)
  app.stop()
})

test('regular mode: the root disclosure reveals the full child bodies and the bash command', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([ptcCodeCard()])
  const view = await viewport(vt)
  assert.ok(view.includes('program output'), `expanded root shows its own body:\n${view}`)
  assert.ok(view.includes('Bash'), `child headers stay visible:\n${view}`)
  // Regular mode has no per-child click: Ctrl+O on the root reveals the
  // full child bodies (the keyboard-owned disclosure path).
  assert.ok(view.includes('4 failed'), `the full child body is reachable via the root disclosure:\n${view}`)
  assert.ok(view.includes('$ npm test'), `the executed bash command is never lost:\n${view}`)
})

test('fullscreen scrollback search opens with ctrl+shift+f', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'user', turn: 0, text: 'needle' }])
  await viewport(vt)
  app.setFullscreen(true)
  await viewport(vt)
  vt.sendInput('\x1b[102;6u') // kitty ctrl+shift+f
  const view = await viewport(vt)
  assert.ok(view.includes('Find transcript'), `search bar missing:\n${view}`)
})

test('Ctrl+F opens View Find and a second Ctrl+F closes it without toggling fullscreen', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'user', turn: 0, text: 'needle' }])
  await viewport(vt)
  assert.equal(app.isFullscreen(), false)
  vt.sendInput('\x06') // Ctrl+F -> View search, NOT fullscreen
  let view = await viewport(vt)
  assert.ok(view.includes('[View]'), `View search bar missing:\n${view}`)
  assert.equal(app.isFullscreen(), true, 'Regular Find leases the existing fullscreen transcript reader')
  vt.sendInput('\x06') // same active scope action closes the overlay
  view = await viewport(vt)
  assert.ok(!view.includes('Find transcript'), `search bar still open:\n${view}`)
  assert.equal(app.isFullscreen(), false, 'closing the temporary reader returns to Regular')
})

test('transcript search: Ctrl+C and Esc close Full and the hint stays honest at fixed width', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'user', turn: 0, text: 'needle' }])
  await viewport(vt)
  vt.sendInput('\x1b[102;6u') // Ctrl+Shift+F opens Full from Regular.
  let view = await viewport(vt)
  assert.ok(view.includes('[Full]'), `Full search bar missing:\n${view}`)
  assert.ok(view.includes('Loaded ·') || view.includes('Loaded history'), `loaded coverage stays visible in a readable short form:\n${view}`)
  assert.ok(!view.includes('Entire session'), `standalone TuiApp never claims complete Session coverage:\n${view}`)
  assert.ok(view.includes('returns inline'), `temporary Reader has an explicit return action:\n${view}`)
  // Ctrl+C closes Search (not its generic Input and never the parent action).
  vt.sendInput('\x03')
  view = await viewport(vt)
  assert.ok(!view.includes('Find transcript'), `Ctrl+C must close search:\n${view}`)
  assert.equal(app.isFullscreen(), false, 'Ctrl+C returns the temporary reader')
  vt.sendInput('\x1b[102;6u')
  await viewport(vt)
  vt.sendInput('\x1b')
  view = await viewport(vt)
  assert.ok(!view.includes('Find transcript'), `Esc must close search:\n${view}`)
  assert.equal(app.isFullscreen(), false, 'Esc returns the temporary reader')
})

test('transcript search scope labels stay on one row at min width', async () => {
  const { vt, app } = startApp(24, 24)
  app.setTranscript([{ kind: 'user', turn: 0, text: 'needle' }])
  await viewport(vt)
  vt.sendInput('\x06') // View opens the temporary Reader.
  const view = await viewport(vt)
  assert.ok(view.includes('[View] | Full'), `the minimum-width title keeps both scope identities:\n${view}`)
  const rows = view.split('\n')
  assert.ok(!rows.some((row, index) => index > 0 && /\[V\]|\[F\]/.test(row)),
    `the title must stay on one row at the overlay min width:\n${view}`)
  assert.ok(view.includes('Esc'), `the close/return action stays recognizable:\n${view}`)
  assert.ok(!view.includes('Find transcript'), `the low-priority long title label drops first:\n${view}`)
})

test('transcript search: Left/Right/Home/End edit the query inside the overlay', async () => {
  const { TuiApp } = await import('../../src/tui-app.ts')
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const vt = new VirtualTerminal(100, 24)
  const queries: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSearchQuery: (query) => queries.push(query),
  })
  app.start()
  startedApps.add(app)
  app.startTranscriptSearch()
  await viewport(vt)
  vt.sendInput('abc')
  await viewport(vt)
  vt.sendInput('\x1b[D') // Left
  vt.sendInput('X')
  await viewport(vt)
  assert.ok(queries.includes('abXc'), `Left+X must insert mid-query: ${JSON.stringify(queries)}`)
  vt.sendInput('\x1bOH') // Home
  vt.sendInput('Z')
  await viewport(vt)
  assert.ok(queries.includes('ZabXc'), `Home+Z must prefix: ${JSON.stringify(queries)}`)
  vt.sendInput('\x1bOF') // End
  vt.sendInput('Y')
  await viewport(vt)
  assert.ok(queries.includes('ZabXcY'), `End+Y must append: ${JSON.stringify(queries)}`)
  app.closeTranscriptSearch()
})

test('fullscreen Ctrl+F and Ctrl+Shift+F search the full folder and re-window to an old match', async () => {
  const folder = new TranscriptFolder()
  folder.apply(Array.from({ length: 100 }, (_, turn) => ({
    type: 'assistant/message',
    surfaceOp: 'append',
    seq: SessionSeq(turn),
    time: 1_700_000_000_000 + turn,
    data: {
      turn,
      step: 0,
    stream: [],
      message: {
        id: MessageId(`history-${turn}`),
        role: 'assistant',
        content: [{ type: 'text', text: turn === 5 ? 'history-only needle' : `visible turn ${turn}` }],
        source: { kind: 'model', provider: 'test', model: 'test' },
      },
    },
  } as SessionEvent)))
  const controller = new TranscriptWindowController({
    windowTurns: 20,
    stepTurns: 10,
    turns: folder.groupedTurns(),
  })
  const renderWindow = (): void => {
    const projection = folder.window({
      maxTurns: controller.windowTurns,
      ...(controller.endTurn() === undefined ? {} : { endTurn: controller.endTurn() }),
    })
    app.setTranscript(projection.messages, folder.turnActivities(), {
      ...controller.snapshot(),
      firstTurn: projection.firstTurn,
      lastTurn: projection.lastTurn,
      hasNewer: projection.hasNewer,
    })
  }
  const hostMatches: number[] = []
  let app!: TuiApp
  const vt = new VirtualTerminal(100, 24)
  app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSearchQuery: (query) => {
      const matches = folder.search(query)
      if (matches.length === 0) return
      const match = matches[0]
      if (match === undefined) return
      controller.anchorAt(match.turn)
      hostMatches.push(match.turn)
      renderWindow()
    },
    onSearchClose: () => {
      controller.latest()
      renderWindow()
    },
  })
  app.start()

  startedApps.add(app)
  try {
    renderWindow()
    app.setFullscreen(true)
    await viewport(vt)
    assert.ok(!vt.getViewport().some(line => line.includes('history-only needle')), 'the old match must start outside the visible window')
    for (const key of ['\x06', '\x1b[102;6u']) {
      vt.sendInput(key)
      await viewport(vt)
      vt.sendInput('history-only')
      const view = await viewport(vt)
      assert.equal(controller.endTurn(), 5, `host search ${JSON.stringify(key)} must anchor the matched turn`)
      assert.ok(view.includes('history-only needle'), `host search ${JSON.stringify(key)} must reveal the old match`)
      assert.equal(hostMatches.at(-1), 5, `host search ${JSON.stringify(key)} must use the full folder`)
      vt.sendInput('\x1b')
      await viewport(vt)
      assert.equal(controller.isLatest(), true, 'closing search must restore the latest window')
    }
  } finally {
    app.stop()
  }
})

test('fullscreen suppresses the stale fork search key after host search is remapped', async () => {
  const hostQueries: string[] = []
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSearchQuery: (query) => hostQueries.push(query),
  })
  app.start()

  startedApps.add(app)
  try {
    app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.search': 'ctrl+x' }))
    app.setTranscript([{ kind: 'user', turn: 0, text: 'visible window' }])
    app.setFullscreen(true)
    await viewport(vt)

    vt.sendInput('\x1b[102;6u') // old fork Ctrl+Shift+F must not open rendered-line search
    await viewport(vt)
    assert.ok(!vt.getViewport().some(line => line.includes('Find transcript')),
      'the fork search must stay disabled when the host search is remapped')
    vt.sendInput('ignored')
    await viewport(vt)
    assert.deepEqual(hostQueries, [], 'the stale fork key must not reach host search after a remap')

    vt.sendInput('\x18') // remapped host Ctrl+X
    await viewport(vt)
    assert.ok(vt.getViewport().some(line => line.includes('Find transcript')), 'the remapped host search must open')
    vt.sendInput('query')
    await viewport(vt)
    assert.deepEqual(hostQueries.at(-1), 'query')
  } finally {
    app.stop()
  }
})

test('history window shows the location gutter plus the effective jump-latest indicator', async () => {
  const { vt, app } = startApp(100, 24)
  app.setTranscript([{ kind: 'user', turn: 40, text: 'history row' }], undefined, {
    mode: 'history',
    endTurn: 40,
    firstTurn: 31,
    lastTurn: 40,
  })
  app.setFullscreen(true)
  let view = await viewport(vt)
  assert.ok(view.includes('History · turn 31–40'), `history location gutter missing:\n${view}`)
  assert.ok(!view.includes('Ctrl+End latest'), `the gutter must not repeat the jump key:\n${view}`)
  assert.ok(view.includes('↓ Latest · Ctrl+End'), `default jump indicator missing:\n${view}`)

  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.transcript.jumpLatest': 'ctrl+l' }))
  view = await viewport(vt)
  assert.ok(view.includes('↓ Latest · Ctrl+L'), `remapped jump indicator missing:\n${view}`)
  assert.ok(!view.includes('Ctrl+End'), `stale jump hint remains:\n${view}`)
  app.stop()
})

test('viewport anchors distinguish duplicate messages and cloned Focus activities', async () => {
  const { vt, app } = startApp(100, 30)
  const duplicateMessages = [
    { kind: 'assistant' as const, turn: 7, text: 'first duplicate' },
    { kind: 'assistant' as const, turn: 7, text: 'second duplicate' },
    ...Array.from({ length: 30 }, (_, index) => ({ kind: 'assistant' as const, turn: index + 8, text: `tail ${index}` })),
  ]
  app.setTranscript(duplicateMessages)
  app.setFullscreen(true)
  await viewport(vt)
  const duplicateAnchor: TranscriptViewportAnchor = {
    scrollTop: 0,
    top: {
      turn: 7,
      rowKind: 'message',
      occurrence: 1,
      message: { kind: 'assistant', turn: 7, text: 'fresh duplicate' },
      rowOffset: 0,
      viewportOffset: 0,
    },
  }
  assert.equal(app.restoreTranscriptViewportAnchor(duplicateAnchor, 'top'), true)
  let scroll = app.fullscreenScrollForTest()
  assert.ok(scroll !== undefined && scroll.scrollTop > 0, 'the duplicate anchor must land below the first same-turn message')
  let view = await viewport(vt)
  assert.ok(view.includes('second duplicate'), `the cloned duplicate anchor selected the wrong row:\n${view}`)
  assert.ok(!view.includes('first duplicate'), `the cloned duplicate anchor left the first row at the viewport top:\n${view}`)

  const activity: TurnActivity = {
    turn: 7,
    startedAt: 1_000,
    endedAt: 2_000,
    completed: true,
    reason: { kind: 'completed' },
    tools: new Map(),
    toolCalls: 0,
    assistantMessages: 1,
    revision: 0,
  }
  const focusMessages = [
    { kind: 'user' as const, turn: 7, text: 'focus user' },
    { kind: 'assistant' as const, turn: 7, text: 'focus final' },
    ...Array.from({ length: 30 }, (_, index) => ({ kind: 'assistant' as const, turn: index + 8, text: `focus tail ${index}` })),
  ]
  const focusActivities = new Map<number, TurnActivity>([
    [7, activity],
    ...Array.from({ length: 30 }, (_, index) => {
      const turn = index + 8
      return [turn, { ...activity, turn }] as const
    }),
  ])
  app.setTranscript(focusMessages, focusActivities)
  app.setDisplayPreset('focus')
  await viewport(vt)
  const clonedActivity = { ...activity, tools: new Map(activity.tools) }
  const activityAnchor: TranscriptViewportAnchor = {
    scrollTop: 0,
    top: {
      turn: 7,
      rowKind: 'activity',
      occurrence: 0,
      activity: clonedActivity,
      rowOffset: 0,
      viewportOffset: 0,
    },
  }
  assert.equal(app.restoreTranscriptViewportAnchor(activityAnchor, 'top'), true)
  scroll = app.fullscreenScrollForTest()
  assert.ok(scroll !== undefined && scroll.scrollTop > 0, 'the cloned activity anchor must land below the same-turn user row')
  view = await viewport(vt)
  assert.ok(hasFocusHeader(view), `the cloned activity anchor selected the same-turn message row:\n${view}`)
  assert.ok(!view.includes('focus user'), `the cloned activity anchor left the user row at the viewport top:\n${view}`)
  app.stop()
})

test('search cards group matches by file and mark truncation', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    workspaceRoot: '/ws',
    present: {
      call: () => undefined,
      result: () => ({
        card: 'search',
        shape: 'matches',
        files: [{ path: '/ws/src/foo.ts', matches: [{ lineNumber: 12, line: 'const a = 1' }] }],
        truncated: true,
        total: 42,
      }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep',
    args: '{"pattern":"const","path":"/ws/src"}',
    result: '12: const a = 1', status: 'ok', resultBlocks: [],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Search const [ok]'), `search header missing:\n${view}`)
  assert.ok(view.includes('src/foo.ts'), `relativized file group missing:\n${view}`)
  assert.ok(view.includes('12 │ const a = 1'), `match line missing:\n${view}`)
  assert.ok(view.includes('… truncated — 42 total matches'), `truncation marker missing:\n${view}`)
  assert.ok(!view.includes('/ws/src/foo.ts'), `absolute path leaked:\n${view}`)
  app.stop()
})

test('terminal cards show the output and the exit code', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({ card: 'terminal', output: 'hello\nworld', exitCode: 0 }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"echo hi"}',
    result: 'hello\nworld', status: 'ok', resultBlocks: [],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Bash echo hi [ok]'), `terminal header missing:\n${view}`)
  // The command row survives expansion (kimi ShellExecution parity): the
  // expanded body leads with `$ cmd` ABOVE the output.
  const commandAt = view.indexOf('$ echo hi')
  assert.ok(commandAt >= 0, `command row missing in the expanded card:\n${view}`)
  assert.ok(view.indexOf('hello') > commandAt, `command must render above the output:\n${view}`)
  assert.ok(view.includes('hello'), `output line missing:\n${view}`)
  assert.ok(view.includes('world'), `output line missing:\n${view}`)
  assert.ok(view.includes('[exit 0]'), `exit pill missing:\n${view}`)
  app.stop()
})

test('expanded bash cards keep the command row without a presenter', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"ls -la /tmp && echo done"}',
    result: 'file1\nfile2\ndone', status: 'ok', resultBlocks: [],
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('$ ls -la /tmp && echo done'), `folded command preview missing:\n${view}`)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"ls -la /tmp && echo done"}',
    result: 'file1\nfile2\ndone', status: 'ok', resultBlocks: [],
  }])
  view = await viewport(vt)
  const commandAt = view.indexOf('$ ls -la /tmp && echo done')
  assert.ok(commandAt >= 0, `expanded card lost the command:\n${view}`)
  assert.ok(view.indexOf('file1') > commandAt, `command must render above the output:\n${view}`)
  assert.ok(view.includes('file2') && view.includes('done'), `output missing:\n${view}`)
})

test('running bash cards surface the command row when expanded', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"pnpm test"}',
    result: '', status: 'running', resultBlocks: [],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('$ pnpm test'), `running card lost the command:\n${view}`)
})

test('running bash cards use the presenter command and never double-render it', async () => {
  // The presenter path (callView.card === 'terminal') takes the command
  // from the tool's own presentCall title; the command row must render
  // exactly ONCE (the branch returns before the args-derived fallback).
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({ card: 'terminal', title: 'echo hi' }),
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"echo hi"}',
    result: '', status: 'running', resultBlocks: [],
  }])
  const view = await viewport(vt)
  const matches = view.match(/\$ echo hi/g) ?? []
  assert.equal(matches.length, 1, `command row must render exactly once:\n${view}`)
  app.stop()
})

test('pwsh cards render the command under a PS> prompt', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'pwsh',
    args: '{"command":"Get-ChildItem"}',
    result: 'file1', status: 'ok', resultBlocks: [],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('PS> Get-ChildItem'), `pwsh prompt missing:\n${view}`)
  assert.ok(!view.includes('$ Get-ChildItem'), `bash prompt leaked into a pwsh card:\n${view}`)
  assert.ok(view.includes('file1'), `output missing:\n${view}`)
})

test('generic presenter cards keep the command row above the raw input', async () => {
  // A presenter returning 'generic' with rawInput for a bash call must
  // still lead with the `$ command` row (a no-op for non-terminal tools).
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({ card: 'generic', title: 'Sleep 5 seconds', rawInput: { command: 'sleep 5' } }),
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"sleep 5"}',
    result: '', status: 'running', resultBlocks: [],
  }])
  const view = await viewport(vt)
  const commandAt = view.indexOf('$ sleep 5')
  assert.ok(commandAt >= 0, `command row missing:\n${view}`)
  // The presenter rawInput renders pretty-printed (JSON.stringify(…, null, 2)).
  const rawAt = view.indexOf('"command": "sleep 5"')
  assert.ok(rawAt > commandAt, `command must render above the raw input:\n${view}`)
  app.stop()
})

test('a SETTLED background bash keeps the $ command above the generic result', async () => {
  // The 2026-08-22 plan item 1 repro: a background bash returns fast, the
  // tool call settles, and the expanded body used to render ONLY the
  // generic "started background job …" result — the call presentation
  // ($ command) vanished. Call and result are two stages, never
  // substitutes: the expanded card must lead with the command row and
  // append the result below it.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({
        card: 'generic',
        content: [{ type: 'text', text: 'started background job abc123' }],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'bash',
    args: '{"command":"npm run build"}',
    result: 'started background job abc123', status: 'ok', resultBlocks: [],
  }])
  const view = await viewport(vt)
  const commandAt = view.indexOf('$ npm run build')
  assert.ok(commandAt >= 0, `settled background card lost the command:\n${view}`)
  const resultAt = view.indexOf('started background job abc123')
  assert.ok(resultAt > commandAt, `the job result must render BELOW the command:\n${view}`)
  app.stop()
})

test('a settled generic result on a NON-terminal tool adds no command row', async () => {
  // The generic command row is a no-op for tools that are not bash/pwsh:
  // a plan-review card must not gain a stray `$ ` line.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({
        card: 'generic',
        content: [{ type: 'text', text: 'the plan body' }],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'exit_plan_mode',
    args: '{"plan":"do things"}',
    result: 'the plan body', status: 'ok', resultBlocks: [],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('the plan body'), `generic content missing:\n${view}`)
  assert.ok(!view.includes('$ '), `non-terminal generic card must not gain a command row:\n${view}`)
  app.stop()
})

test('injected context renders a web-style labeled row and expands to its body', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'system', turn: 0,
    text: '# AGENTS.md\nDo the thing carefully.\nNever break the build.',
    label: 'AGENTS.md',
  }])
  // Folded: the row names the producer, the body stays hidden.
  const folded = await viewport(vt)
  assert.ok(folded.includes('Context injection AGENTS.md'), `injected label missing:\n${folded}`)
  assert.ok(!folded.includes('Do the thing'), `injected body leaked while folded:\n${folded}`)
  // Expanded: the body appears under the labeled header.
  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  assert.ok(expanded.includes('Context injection AGENTS.md'), `labeled header missing when expanded:\n${expanded}`)
  assert.ok(expanded.includes('Do the thing carefully.'), `injected body missing:\n${expanded}`)
})

test('a notice injection folds with its one-line summary', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'system', turn: 0,
    text: '3 files written',
    label: 'todo',
    summary: 'saved the todo list',
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Context injection todo — saved the todo list'), `notice summary missing:\n${view}`)
})

test('unlabeled system entries keep the section marker', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'system', turn: 0, text: 'llm retry 1/3 — BUSY: overloaded' }])
  const view = await viewport(vt)
  assert.ok(view.includes('§ llm retry'), `section marker missing:\n${view}`)
})





test('fullscreen mouse click toggles one card independently of the global fold', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscript([
    { kind: 'user', turn: 0, text: 'hello' },
    { kind: 'thinking', turn: 0, text: 'one\ntwo\nthree' },
    { kind: 'tool', turn: 0, name: 'bash', args: '{"command":"ls"}', result: 'a\nb\nc', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'bash', args: '{"command":"pwd"}', result: '/ws', status: 'ok' },
  ])
  await viewport(vt)
  // Rows (blank spacers between blocks): header(1) + user(2) + thinking(4)
  // + tool1(6) + tool2(8) inside the scroll pane. Click the first tool card:
  // it alone expands.
  vt.sendInput('\x1b[<0;10;8M')
  vt.sendInput('\x1b[<0;10;8m')
  let view = await viewport(vt)
  assert.ok(view.includes('\nb'), `clicked card body missing:\n${view}`)
  assert.ok(view.includes('Bash ls [ok]'), `clicked card header missing:\n${view}`)
  assert.ok(!view.includes('\n  one'), `thinking must stay folded after the click:\n${view}`)
  assert.ok(!view.includes('\n/ws'), `second tool card must stay folded:\n${view}`)
  // A distinct cell on the same header avoids native double-click selection.
  vt.sendInput('\x1b[<0;12;8M')
  vt.sendInput('\x1b[<0;12;8m')
  view = await viewport(vt)
  assert.ok(!view.includes('\nb'), `card must collapse again:\n${view}`)
  // The keyboard Ctrl+O still expands every non-Thinking card, mouse state
  // or not — Thinking stays Alt+T-owned.
  vt.sendInput('\x0f')
  view = await viewport(vt)
  assert.ok(view.includes('\nc'), `global expand must show the tool body:\n${view}`)
  assert.ok(view.includes('\n/ws'), `global expand must show the second card:\n${view}`)
  assert.ok(!view.includes('\n  one'), `Ctrl+O must NOT expand Thinking (Alt+T owns it):\n${view}`)
  // Alt+T expands Thinking (the full body appears).
  vt.sendInput('\x1bt')
  view = await viewport(vt)
  assert.ok(view.includes('\n  one'), `Alt+T must expand the thinking block:\n${view}`)
  app.setFullscreen(false)
})

test('fullscreen click on a thinking row expands it; wheel, right button, and drag stay inert', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  app.setTranscript([
    { kind: 'thinking', turn: 0, text: 'line one\nline two\nline three' },
    { kind: 'tool', turn: 0, name: 'bash', args: '{"command":"ls"}', result: 'a\nb\nc', status: 'ok' },
  ])
  await viewport(vt)
  // Rows: header(1) + thinking(2) + tool(3). Click the thinking title row.
  vt.sendInput('\x1b[<0;5;2M')
  vt.sendInput('\x1b[<0;5;2m')
  let view = await viewport(vt)
  assert.ok(view.includes('\n  line two'), `thinking body missing after click:\n${view}`)
  assert.ok(!view.includes('\nb'), `tool card must stay folded:\n${view}`)
  // A drag (press + moved release) must not toggle either card.
  vt.sendInput('\x1b[<0;5;2M')
  vt.sendInput('\x1b[<0;20;2m')
  await viewport(vt)
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('\n  line two'), `a drag must not collapse the card:\n${view}`)
  assert.ok(!view.includes('\nb'), `a drag must not expand the tool card:\n${view}`)
  // A wheel scroll and a right-button press/release must not toggle anything.
  vt.sendInput('\x1b[<64;5;2M')
  vt.sendInput('\x1b[<2;5;2M')
  vt.sendInput('\x1b[<2;5;2m')
  await viewport(vt)
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('\n  line two'), `wheel/right must not collapse the card:\n${view}`)
  assert.ok(!view.includes('\nb'), `wheel/right must not expand the tool card:\n${view}`)
  app.setFullscreen(false)
})



test('tool card headers carry a per-variant emoji', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'read', args: '{"file_path":"/ws/src/foo.ts"}', result: 'x', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'bash', args: '{"command":"ls"}', result: 'x', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'grep', args: '{"pattern":"foo"}', result: 'x', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'subagent', args: 'worker', result: '', status: 'ok' },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('📖  Read /ws/src/foo.ts'), `read emoji missing:\n${view}`)
  assert.ok(view.includes('🖥️  Bash ls'), `bash emoji missing:\n${view}`)
  assert.ok(view.includes('🔍  Search foo'), `search emoji missing:\n${view}`)
  assert.ok(view.includes('🤖  Subagent worker'), `subagent emoji missing:\n${view}`)
})

test('tool cards degrade to generic rendering when the registry lookup is absent', async () => {
  // Mirrors the production guard: the registry is read through ctx.get and
  // may be absent (or hide behind cordis's inject guard), in which case the
  // presenter yields no views and cards render generically instead of failing.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: toolPresenterFrom(() => undefined),
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'grep',
    args: '{"pattern":"foo"}',
    result: 'line one', status: 'ok', resultBlocks: [],
  }])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Search foo [ok]'), `generic header missing:\n${view}`)
  assert.ok(view.includes('line one'), `generic body missing:\n${view}`)
  app.stop()
})

test('injected context rows show their emoji in the viewport', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'system', turn: 0,
    text: '# AGENTS.md\nRead me first.',
    label: 'AGENTS.md',
    icon: 'context-file',
  }, {
    kind: 'system', turn: 0,
    text: 'catalog',
    label: 'skill-catalog',
    icon: 'context-skill',
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('📄  Context injection AGENTS.md'), `instruction emoji missing:\n${view}`)
  assert.ok(view.includes('📚  Context injection skill-catalog'), `catalog emoji missing:\n${view}`)
})

test('slash command cards carry a control-panel emoji', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: '/compact', args: '', result: 'executed', status: 'ok' },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('🎛️  compact [ok]'), `slash emoji missing:\n${view}`)
})

test('tool and context cards render the symbols palette', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { iconStyle: 'symbols' })
  app.start()

  startedApps.add(app)
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'read', args: JSON.stringify({ path: '/ws/src/foo.ts' }), result: '', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'bash', args: JSON.stringify({ command: 'ls' }), result: '', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'grep', args: '', result: '', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'edit', args: '', result: '', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'unknown-thing', args: '', result: '', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'subagent', args: '', result: '', status: 'ok' },
    { kind: 'workflow', turn: 0, runId: 'run-1' as WorkflowRunId, name: 'audit', status: 'completed', members: [] },
    // The ERROR semantic belongs to the synthetic error card (the
    // `error`-named tool); an ordinary tool that FAILED keeps its own
    // variant icon — the status pill carries the failure.
    { kind: 'tool', turn: 0, name: 'some-tool', args: '', result: 'boom', status: 'error' },
    { kind: 'tool', turn: 0, name: 'error', args: '', result: '', status: 'error' },
    { kind: 'tool', turn: 0, name: 'ask_user_question', args: '', result: '', status: 'error' },
    { kind: 'tool', turn: 0, name: '/compact', args: '', result: 'executed', status: 'ok' },
    { kind: 'system', turn: 0, text: '# AGENTS.md', label: 'AGENTS.md', icon: 'context-file' },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('≣  Read /ws/src/foo.ts'), `symbols read icon missing:\n${view}`)
  assert.ok(view.includes('›  Bash'), `symbols bash icon missing:\n${view}`)
  assert.ok(view.includes('⌕  Search'), `symbols search icon missing:\n${view}`)
  assert.ok(view.includes('~  Edit'), `symbols edit icon missing:\n${view}`)
  assert.ok(view.includes('∗  Tool call'), `symbols generic icon missing:\n${view}`)
  assert.ok(view.includes('⋄  Subagent'), `symbols subagent icon missing:\n${view}`)
  assert.ok(view.includes('⇄  Workflow'), `symbols workflow icon missing:\n${view}`)
  assert.ok(view.includes('⨯  Error'), `symbols error icon missing:\n${view}`)
  assert.ok(view.includes('?  Question'), `symbols question icon missing:\n${view}`)
  assert.ok(view.includes('›  compact [ok]'), `symbols slash icon missing:\n${view}`)
  assert.ok(view.includes('≣  Context injection AGENTS.md'), `symbols context icon missing:\n${view}`)
})

test('minimal hides decorative icons with no dangling whitespace', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { iconStyle: 'minimal' })
  app.start()

  startedApps.add(app)
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'read', args: JSON.stringify({ path: '/ws/src/foo.ts' }), result: '', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'subagent', args: '', result: '', status: 'ok' },
    { kind: 'workflow', turn: 0, runId: 'run-1' as WorkflowRunId, name: 'audit', status: 'completed', members: [] },
    { kind: 'tool', turn: 0, name: 'some-tool', args: '', result: 'boom', status: 'error' },
    { kind: 'tool', turn: 0, name: 'error', args: '', result: '', status: 'error' },
    { kind: 'tool', turn: 0, name: '/compact', args: '', result: 'executed', status: 'ok' },
    { kind: 'system', turn: 0, text: '# AGENTS.md', label: 'AGENTS.md', icon: 'context-file' },
  ])
  const view = await viewport(vt)
  const lines = view.split('\n').map(stripTerminalSequences)
  // Decorative icons are gone AND no leading space remains where the icon
  // used to sit — the header starts directly with the title.
  const read = lines.find(line => line.startsWith('Read /ws/src/foo.ts'))
  assert.ok(read !== undefined, `minimal read header missing or space-prefixed:\n${view}`)
  const subagent = lines.find(line => line.startsWith('Subagent'))
  assert.ok(subagent !== undefined, `minimal subagent header missing or space-prefixed:\n${view}`)
  const workflow = lines.find(line => line.replace(/^[▶▼] /, '').startsWith('Workflow'))
  assert.ok(workflow !== undefined, `minimal workflow header missing or space-prefixed:\n${view}`)
  const slash = lines.find(line => line.startsWith('compact [ok]'))
  assert.ok(slash !== undefined, `minimal slash header missing or space-prefixed:\n${view}`)
  const context = lines.find(line => line.startsWith('Context injection AGENTS.md'))
  assert.ok(context !== undefined, `minimal context row missing or space-prefixed:\n${view}`)
  // No decorative glyphs survived anywhere.
  assert.ok(!view.includes('📖') && !view.includes('≣') && !view.includes('🤖') && !view.includes('⋄')
    && !view.includes('🎛️') && !view.includes('›  '), `decorative icons leaked into minimal:\n${view}`)
  // The important state markers survive — the synthetic error card keeps
  // its `×` while an ordinary failed tool stays icon-free (the [error]
  // pill carries it).
  assert.ok(lines.some(line => line.startsWith('⨯  Error')), `minimal error marker missing:\n${view}`)
  assert.ok(lines.some(line => line.startsWith('Tool call [error]')), `a failed ordinary tool must not gain a marker:\n${view}`)
})

test('the same folded messages repaint across emoji → symbols → minimal → emoji', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const messages = [
    { kind: 'tool' as const, turn: 0, name: 'read', args: JSON.stringify({ path: '/ws/src/foo.ts' }), result: '', status: 'ok' as const },
    { kind: 'system' as const, turn: 0, text: '# AGENTS.md', label: 'AGENTS.md', icon: 'context-file' as const },
  ]
  app.setTranscript(messages)
  // Emoji (the default).
  let view = await viewport(vt)
  assert.ok(view.includes('📖  Read /ws/src/foo.ts'), `emoji read icon missing:\n${view}`)
  assert.ok(view.includes('📄  Context injection AGENTS.md'), `emoji context icon missing:\n${view}`)
  // Symbols: the SAME folded messages, no reload, no re-fold.
  app.setIconStyle('symbols')
  view = await viewport(vt)
  assert.ok(view.includes('≣  Read /ws/src/foo.ts'), `symbols read icon missing after switch:\n${view}`)
  assert.ok(view.includes('≣  Context injection AGENTS.md'), `symbols context icon missing after switch:\n${view}`)
  // Minimal: icons disappear, no dangling whitespace.
  app.setIconStyle('minimal')
  view = await viewport(vt)
  const lines = view.split('\n').map(stripTerminalSequences)
  assert.ok(lines.some(line => line.startsWith('Read /ws/src/foo.ts')), `minimal read header missing:\n${view}`)
  assert.ok(lines.some(line => line.startsWith('Context injection AGENTS.md')), `minimal context row missing:\n${view}`)
  // Back to emoji: the fold state never baked a glyph, so the original
  // palette returns exactly.
  app.setIconStyle('emoji')
  view = await viewport(vt)
  assert.ok(view.includes('📖  Read /ws/src/foo.ts'), `emoji read icon missing after round-trip:\n${view}`)
  assert.ok(view.includes('📄  Context injection AGENTS.md'), `emoji context icon missing after round-trip:\n${view}`)
  app.stop()
})

test('fullscreen cards and the Focus disclosure repaint across an icon style switch', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  const activity: TurnActivity = {
    turn: 0,
    startedAt: 1000,
    endedAt: 6000,
    completed: true,
    reason: { kind: 'completed' },
    tools: new Map(),
    toolCalls: 0,
    assistantMessages: 0,
    revision: 0,
  }
  app.setTranscript(
    [
      { kind: 'user', turn: 0, text: 'hello' },
      { kind: 'tool', turn: 0, name: 'read', args: JSON.stringify({ path: '/ws/src/foo.ts' }), result: '', status: 'ok' },
      { kind: 'system', turn: 0, text: '# AGENTS.md', label: 'AGENTS.md', icon: 'context-file' },
    ],
    new Map([[0, activity]]),
  )
  app.setDisplayPreset('focus')
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, false), `emoji collapsed disclosure missing in fullscreen:\n${view}`)
  // Open the Thought: the fullscreen secondaries default compact, so the
  // tool/context headers are visible in the same frame.
  app.toggleFocusTurn(0)
  await vt.waitForRender()
  app.expandAllWorkSpansForTest()
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, true), `emoji expanded disclosure missing in fullscreen:\n${view}`)
  assert.ok(view.includes('📖  Read /ws/src/foo.ts'), `emoji read icon missing in fullscreen:\n${view}`)
  assert.ok(view.includes('📄  Context injection AGENTS.md'), `emoji context icon missing in fullscreen:\n${view}`)
  // Symbols: the SAME fullscreen session repaints with the new palette —
  // no stale frame, no reload.
  app.setIconStyle('symbols')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(hasFocusHeader(view, true), `symbols disclosure missing after fullscreen switch:\n${view}`)
  assert.ok(view.includes('≣  Read /ws/src/foo.ts'), `symbols read icon missing after fullscreen switch:\n${view}`)
  assert.ok(view.includes('≣  Context injection AGENTS.md'), `symbols context icon missing after fullscreen switch:\n${view}`)
  // Minimal: decorative icons vanish (no dangling space), the disclosure
  // affordance survives.
  app.setIconStyle('minimal')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  const lines = view.split('\n').map(stripTerminalSequences)
  assert.ok(lines.some(line => line.startsWith('Read /ws/src/foo.ts')), `minimal read header missing in fullscreen:\n${view}`)
  assert.ok(hasFocusHeader(view, true), `minimal disclosure must survive in fullscreen:\n${view}`)
})






test('read envelopes parse single, merged, and non-envelope results', () => {
  const single = `<path>/ws/a.ts</path>
<type>file</type>
<content>
1: line one
2: line two

(End of file - total 2 lines)
</content>`
  const envelopes = parseReadEnvelopes(single)
  assert.equal(envelopes.length, 1)
  assert.equal(envelopes[0]?.path, '/ws/a.ts')
  assert.equal(envelopes[0]?.lines.length, 2)
  assert.equal(envelopes[0]?.lines[1]?.text, 'line two')
  assert.equal(envelopes[0]?.totalLines, 2)
  // Merged group card: two consecutive envelopes parse into two entries.
  const merged = `${single}\n\n${single.replace('/ws/a.ts', '/ws/b.ts')}`
  const mergedEnvelopes = parseReadEnvelopes(merged)
  assert.equal(mergedEnvelopes.length, 2)
  assert.equal(mergedEnvelopes[1]?.path, '/ws/b.ts')
  // Not an envelope: no entries, no throw.
  assert.equal(parseReadEnvelopes('plain output').length, 0)
  assert.equal(parseReadEnvelopes('').length, 0)
})

test('read envelopes keep literal closing tags and envelope-shaped file text intact', () => {
  const embeddedEnvelope = '<path>fake.ts</path><type>file</type><content>1: fake</content>'
  const single = [
    '<path>/ws/a.ts</path>',
    '<type>file</type>',
    '<content>',
    '1: first',
    "2: const closing = '</content>'",
    `3: const sample = '${embeddedEnvelope}'`,
    '4: last',
    '',
    '(End of file - total 4 lines)',
    '</content>',
  ].join('\n')

  const envelopes = parseReadEnvelopes(single)
  assert.equal(envelopes.length, 1, 'a literal </content> or embedded envelope is file text, not framing')
  assert.equal(envelopes[0]?.path, '/ws/a.ts')
  assert.deepEqual(envelopes[0]?.lines, [
    { number: 1, text: 'first' },
    { number: 2, text: "const closing = '</content>'" },
    { number: 3, text: `const sample = '${embeddedEnvelope}'` },
    { number: 4, text: 'last' },
  ])
  assert.equal(envelopes[0]?.totalLines, 4)
  assert.equal(readFoldedPreview(single), ' — 4 lines')

  const merged = `${single}\n\n${single.replace('/ws/a.ts', '/ws/b.ts')}`
  const mergedEnvelopes = parseReadEnvelopes(merged)
  assert.equal(mergedEnvelopes.length, 2, 'only the real boundary separates two merged read results')
  assert.deepEqual(mergedEnvelopes.map(envelope => envelope.path), ['/ws/a.ts', '/ws/b.ts'])
  assert.deepEqual(mergedEnvelopes.map(envelope => envelope.lines.length), [4, 4])
  assert.equal(readFoldedPreview(merged), '', 'a merged group card keeps its file-count header')
})

test('a paged read envelope reads the footer total after the count', () => {
  const paged = [
    '<path>/ws/a.ts</path>',
    '<type>file</type>',
    '<content>',
    '8: line eight',
    '9: line nine',
    '',
    '(Showing lines 8-9 of 20. Use offset=10 to continue.)',
    '</content>',
  ].join('\n')
  const envelopes = parseReadEnvelopes(paged)
  assert.equal(envelopes.length, 1)
  assert.equal(envelopes[0]?.totalLines, 20)
  assert.deepEqual(envelopes[0]?.lines.map(line => line.number), [8, 9])
  assert.equal(readFoldedPreview(paged), ' — 20 lines')
})

test('skill and read_image cards fold their envelope summaries, never the raw XML', async () => {
  const { vt, app } = startApp()
  const skillBody = 'Follow these instructions.\n\nStep one.\nStep two.'
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'skill',
    args: '{"name":"review-fix-loop"}',
    result: [
      '<skill_content name="review-fix-loop">',
      '<skill_resources>',
      'Base directory for this skill: /home/x/.dsh/skills/review-fix-loop',
      '</skill_resources>',
      '',
      '<skill_instructions>',
      skillBody,
      '</skill_instructions>',
      '</skill_content>',
    ].join('\n'),
    status: 'ok',
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('Load skill review-fix-loop'), `skill header missing:\n${view}`)
  assert.ok(view.includes('— 3 lines of instructions'), `skill instruction count missing:\n${view}`)
  assert.ok(!view.includes('<skill_content'), `raw skill envelope leaked:\n${view}`)
  assert.ok(!view.includes('<skill_instructions'), `raw skill envelope leaked:\n${view}`)
  assert.ok(!view.includes('<skill_resources'), `raw skill envelope leaked:\n${view}`)

  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read_image',
    args: '{"file_path":"/ws/img.png"}',
    result: `<path>/ws/img.png</path>\n<type>image</type>\n<content>\nPNG image, 800x600 px, 2048 bytes\n</content>`,
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(view.includes('PNG image, 800x600 px'), `image summary missing:\n${view}`)
  assert.ok(!view.includes('<type>image</type>'), `raw image envelope leaked:\n${view}`)
  assert.ok(!view.includes('<path>'), `raw image envelope leaked:\n${view}`)
  // Malformed envelopes: no preview, no XML, on both tools.
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'skill',
    args: '{"name":"x"}',
    result: '<skill_content name="">broken',
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(!view.includes('<skill'), `malformed skill result leaked:\n${view}`)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read_image',
    args: '{"file_path":"/ws/b.png"}',
    result: '<path>   </path>\n<type>image</type>\n<content>\nPNG image, 1x1 px, 1 bytes\n</content>',
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(!view.includes('<'), `malformed image result leaked:\n${view}`)
})

test('expanded skill and read_image cards render their content, never the envelope', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  // The name attribute is producer-escaped (&quot;) and must decode back;
  // the body is embedded verbatim — angle brackets stay as written.
  const skillBody = 'Follow the loop.\n\nRound until accepted.\n\nKeep <tag> verbatim.'
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'skill',
    args: '{"name":"review-fix-loop"}',
    result: [
      '<skill_content name="review&quot;fix-loop">',
      '<skill_resources>',
      'Base directory for this skill: /home/x/.dsh/skills/review-fix-loop',
      '</skill_resources>',
      '',
      '<skill_instructions>',
      skillBody,
      '</skill_instructions>',
      '</skill_content>',
    ].join('\n'),
    status: 'ok',
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('skill: review"fix-loop'), `escaped skill name must decode:\n${view}`)
  assert.ok(view.includes('Follow the loop.'), `instructions body missing:\n${view}`)
  assert.ok(view.includes('<tag>'), `verbatim body must keep its angle brackets:\n${view}`)
  assert.ok(!view.includes('<skill_instructions'), `envelope tags leaked into the expanded card:\n${view}`)
  assert.ok(!view.includes('<skill_resources'), `envelope tags leaked into the expanded card:\n${view}`)
  assert.ok(!view.includes('&quot;'), `unescaped attribute leaked:\n${view}`)

  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read_image',
    args: '{"file_path":"/ws/img.png"}',
    result: `<path>/ws/img.png</path>\n<type>image</type>\n<content>\nPNG image, 800x600 px, 2048 bytes\n</content>`,
    resultBlocks: [
      { type: 'text', text: `<path>/ws/img.png</path>\n<type>image</type>\n<content>\nPNG image, 800x600 px, 2048 bytes\n</content>` },
      { type: 'image', image: { data: 'AQIDBA==', mimeType: 'image/png' } },
    ] as never,
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(view.includes('PNG image, 800x600 px'), `image summary missing:\n${view}`)
  assert.ok(view.includes('path: /ws/img.png'), `image path row missing:\n${view}`)
  assert.ok(!view.includes('AQIDBA=='), `image payload base64 dumped into the card:\n${view}`)
  assert.ok(!view.includes('<path>'), `expanded image envelope leaked:\n${view}`)
})

test('systemContextBody parses context envelopes and leaves plain text alone', () => {
  const envelope = [
    '<skill_content name="review-fix-loop">',
    '<skill_resources>',
    'Base directory for this skill: /home/x/.dsh/skills/review-fix-loop',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    'Follow these instructions.',
    '',
    'Step one. Step two.',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  assert.deepEqual(systemContextBody(envelope), ['Follow these instructions.', '', 'Step one. Step two.'])
  // A malformed skill envelope yields an empty body, never the raw tags.
  assert.deepEqual(systemContextBody('<skill_content name="">broken'), [])
  // The skill catalog: wrapper and available_skills markers stripped, prose kept.
  const catalog = [
    '<system-reminder>',
    'A skill is a reusable set of task-specific instructions.',
    '',
    '<available_skills>',
    '- `glab`: GitLab helper',
    '- `find-skills`: Discover skills',
    '</available_skills>',
    '',
    'If the user names a skill, call the `skill` tool.',
    '</system-reminder>',
  ].join('\n')
  assert.deepEqual(systemContextBody(catalog), [
    'A skill is a reusable set of task-specific instructions.',
    '',
    '- `glab`: GitLab helper',
    '- `find-skills`: Discover skills',
    '',
    'If the user names a skill, call the `skill` tool.',
  ])
  // Workspace instructions: only the wrapper lines go.
  const instructions = [
    '<system-reminder>',
    'The following workspace instructions may be relevant to your work.',
    '',
    '# AGENTS.md',
    'Do the thing carefully.',
    '</system-reminder>',
  ].join('\n')
  assert.deepEqual(systemContextBody(instructions), [
    'The following workspace instructions may be relevant to your work.',
    '',
    '# AGENTS.md',
    'Do the thing carefully.',
  ])
  // A lone marker inside real content survives (the pair decides).
  const lone = ['<system-reminder>', 'uses <available_skills> inside', '</system-reminder>'].join('\n')
  assert.deepEqual(systemContextBody(lone), ['uses <available_skills> inside'])
  // Plain text: undefined — the caller keeps its raw-body behavior.
  assert.equal(systemContextBody('plain context text'), undefined)
  assert.equal(systemContextBody(''), undefined)
})

test('parseSkillEnvelope keeps a body with nested envelope-shaped XML verbatim', () => {
  // A skill documenting its own envelope embeds a COMPLETE nested
  // `<skill_content>` block inside the outer instructions. The outer-
  // envelope-aware boundaries must return the whole outer body, never the
  // first inner closer.
  const envelope = [
    '<skill_content name="outer">',
    '<skill_resources>',
    'Base directory for this skill: /home/x/.dsh/skills/outer',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    'The skill documents its own envelope:',
    '<skill_content name="inner">',
    '<skill_instructions>',
    'inner body',
    '</skill_instructions>',
    '</skill_content>',
    'End of the outer body.',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  const parsed = parseSkillEnvelope(envelope)
  assert.ok(parsed !== undefined, 'the nested envelope must parse')
  assert.equal(parsed.name, 'outer')
  assert.equal(parsed.instructions, [
    'The skill documents its own envelope:',
    '<skill_content name="inner">',
    '<skill_instructions>',
    'inner body',
    '</skill_instructions>',
    '</skill_content>',
    'End of the outer body.',
  ].join('\n'))
  // The system row body derives through the same parser.
  const body = systemContextBody(envelope)
  assert.ok(body !== undefined)
  assert.ok(body.includes('End of the outer body.'), `outer body truncated:\n${body?.join('\n')}`)
  assert.ok(body!.includes('<skill_content name="inner">'), `nested block dropped:\n${body?.join('\n')}`)
  // An unclosed nested opener in the body must not eat the outer close either.
  const unclosed = [
    '<skill_content name="u">',
    '<skill_instructions>',
    'body with <skill_instructions> but no inner close',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  const parsedUnclosed = parseSkillEnvelope(unclosed)
  assert.ok(parsedUnclosed !== undefined)
  assert.equal(parsedUnclosed.instructions, 'body with <skill_instructions> but no inner close')
})

test('parseSkillEnvelope rejects a malformed first envelope instead of borrowing a later one', () => {
  // A first envelope with no instructions of its own, followed by a
  // COMPLETE second envelope: the parser must reject the malformed first
  // envelope, never cross-pair its name with the later envelope's body.
  const text = [
    '<skill_content name="bad">',
    'no instructions of its own',
    '<skill_content name="good">',
    '<skill_resources>',
    'Base directory for this skill: /home/x/.dsh/skills/good',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    'the good body',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  assert.equal(parseSkillEnvelope(text), undefined)
  // The context row derives an EMPTY body for the malformed envelope (it
  // starts with `<skill_content` but does not parse): header only, never
  // the raw tags.
  assert.deepEqual(systemContextBody(text), [])
  // An UNCLOSED `<skill_content name="…">` mention inside the body is
  // structurally indistinguishable from the malformed concatenation above,
  // so it degrades the same way (header only, never raw tags) — documented
  // in parseSkillEnvelope. A CLOSED mention stays balanced and parses.
  const unclosedMention = [
    '<skill_content name="outer">',
    '<skill_instructions>',
    'mentions <skill_content name="inner"> inside the body',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  assert.equal(parseSkillEnvelope(unclosedMention), undefined)
  const closedMention = [
    '<skill_content name="outer">',
    '<skill_instructions>',
    'a complete example:',
    '<skill_content name="inner">',
    '<skill_instructions>',
    'inner body',
    '</skill_instructions>',
    '</skill_content>',
    'end of the outer body',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  const parsed = parseSkillEnvelope(closedMention)
  assert.ok(parsed !== undefined, 'a balanced nested example inside the body must still parse')
  assert.equal(parsed.instructions, [
    'a complete example:',
    '<skill_content name="inner">',
    '<skill_instructions>',
    'inner body',
    '</skill_instructions>',
    '</skill_content>',
    'end of the outer body',
  ].join('\n'))
})

test('parseSkillEnvelope rejects a malformed first envelope with unclosed instructions', () => {
  // The first envelope's `<skill_instructions>` opener is never closed; the
  // selected instructions boundaries would cross into the later envelope.
  // The body balance guard rejects it instead of pairing across envelopes.
  const text = [
    '<skill_content name="bad">',
    '<skill_instructions>',
    'unclosed instructions body',
    '<skill_content name="good">',
    '<skill_instructions>',
    'the good body',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  assert.equal(parseSkillEnvelope(text), undefined)
  assert.deepEqual(systemContextBody(text), [])
  // A stray UNMATCHED closing tag in the body is documentation, not a
  // second envelope: it cannot cross-pair, so the body stays verbatim.
  const strayCloser = [
    '<skill_content name="outer">',
    '<skill_instructions>',
    'the envelope ends with </skill_content>',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  const parsedStray = parseSkillEnvelope(strayCloser)
  assert.ok(parsedStray !== undefined, 'a stray closing tag must not reject the envelope')
  assert.equal(parsedStray.instructions, 'the envelope ends with </skill_content>')
})

test('injected skill rows fold with the instruction count and expand to the parsed body, never the envelope', async () => {
  const { vt, app } = startApp()
  const skillBody = 'Follow these instructions.\n\nStep one. Step two.'
  const envelope = [
    '<skill_content name="review-fix-loop">',
    '<skill_resources>',
    'Base directory for this skill: /home/x/.dsh/skills/review-fix-loop',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    skillBody,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
  // Folded (old turn): the row names the skill and the instruction count,
  // never a single envelope tag.
  app.setTranscript([{ kind: 'system', turn: 99, text: envelope, label: 'review-fix-loop', icon: 'context-skill' }])
  let view = await viewport(vt)
  assert.ok(view.includes('Context injection review-fix-loop — 2 lines of instructions'), `skill count missing:\n${view}`)
  assert.ok(!view.includes('<skill_content'), `raw skill envelope leaked into the folded row:\n${view}`)
  assert.ok(!view.includes('Base directory'), `resource chrome leaked into the folded row:\n${view}`)
  // Expanded (Ctrl+O, recent turn): the instructions body renders, the
  // envelope stays out — the same no-XML rule as the skill tool card.
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{ kind: 'system', turn: 0, text: envelope, label: 'review-fix-loop', icon: 'context-skill' }])
  view = await viewport(vt)
  assert.ok(view.includes('Context injection review-fix-loop'), `labeled header missing:\n${view}`)
  assert.ok(view.includes('Follow these instructions.'), `instructions body missing:\n${view}`)
  assert.ok(view.includes('Step one. Step two.'), `instructions body missing:\n${view}`)
  assert.ok(!view.includes('<skill_content'), `raw skill envelope leaked into the expanded row:\n${view}`)
  assert.ok(!view.includes('<skill_instructions'), `raw skill envelope leaked into the expanded row:\n${view}`)
  assert.ok(!view.includes('<skill_resources'), `raw skill envelope leaked into the expanded row:\n${view}`)
  assert.ok(!view.includes('Base directory'), `resource chrome leaked into the expanded row:\n${view}`)
  // A malformed skill envelope in a system row renders the header only.
  app.setTranscript([{ kind: 'system', turn: 0, text: '<skill_content name="">broken', label: 'x', icon: 'context-skill' }])
  view = await viewport(vt)
  assert.ok(view.includes('Context injection x'), `malformed header missing:\n${view}`)
  assert.ok(!view.includes('<skill'), `malformed skill envelope leaked:\n${view}`)
})

test('injected catalog and instruction rows strip their reminder framing when expanded', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  const catalog = [
    '<system-reminder>',
    'A skill is a reusable set of task-specific instructions.',
    '',
    '<available_skills>',
    '- `glab`: GitLab helper',
    '- `find-skills`: Discover skills',
    '</available_skills>',
    '',
    'If the user names a skill, call the `skill` tool.',
    '</system-reminder>',
  ].join('\n')
  app.setTranscript([{ kind: 'system', turn: 0, text: catalog, label: 'skill-catalog', icon: 'context-skill' }])
  let view = await viewport(vt)
  assert.ok(view.includes('Context injection skill-catalog'), `catalog header missing:\n${view}`)
  assert.ok(view.includes('- `glab`: GitLab helper'), `catalog entry missing:\n${view}`)
  assert.ok(view.includes('If the user names a skill'), `catalog prose missing:\n${view}`)
  assert.ok(!view.includes('<system-reminder'), `catalog wrapper leaked:\n${view}`)
  assert.ok(!view.includes('<available_skills'), `catalog markers leaked:\n${view}`)

  const instructions = [
    '<system-reminder>',
    'The following workspace instructions may be relevant to your work.',
    '',
    '# AGENTS.md',
    'Do the thing carefully.',
    '</system-reminder>',
  ].join('\n')
  app.setTranscript([{ kind: 'system', turn: 0, text: instructions, label: 'AGENTS.md', icon: 'context-file' }])
  view = await viewport(vt)
  assert.ok(view.includes('Context injection AGENTS.md'), `instruction header missing:\n${view}`)
  assert.ok(view.includes('Do the thing carefully.'), `instruction body missing:\n${view}`)
  assert.ok(!view.includes('<system-reminder'), `instruction wrapper leaked:\n${view}`)
})

test('malformed read/write results render nothing expanded, never the raw envelope', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read',
    args: '{"file_path":"/ws/a.ts"}',
    result: '<path>/ws/a.ts</path> but no closing content',
    status: 'ok',
  }])
  let view = await viewport(vt)
  assert.ok(!view.includes('<path>'), `malformed read envelope leaked:\n${view}`)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'write',
    args: '{"file_path":"/ws/a.ts","content":"x"}',
    result: '<path>/ws/a.ts</path> truncated',
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(!view.includes('<path>'), `malformed write envelope leaked:\n${view}`)
})

test('write cards preview the envelope verb, never the raw XML', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'write',
    args: '{"file_path":"/ws/a.ts","content":"line one"}',
    result: `<path>/ws/a.ts</path>\n<type>file</type>\n<content>\nUpdated file\n</content>`,
    status: 'ok',
  }])
  let view = await viewport(vt)
  assert.ok(view.includes('Write /ws/a.ts'), `write header missing:\n${view}`)
  assert.ok(view.includes('— Updated'), `envelope verb missing:\n${view}`)
  assert.ok(!view.includes('<path>'), `raw envelope leaked into the folded row:\n${view}`)
  assert.ok(!view.includes('<content>'), `raw envelope leaked into the folded row:\n${view}`)
  // The Created verb renders too; a malformed envelope shows no preview at
  // all (never the raw text).
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'write',
    args: '{"file_path":"/ws/b.ts","content":"x"}',
    result: `<path>/ws/b.ts</path>\n<type>file</type>\n<content>\nCreated file\n</content>`,
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(view.includes('— Created'), `created verb missing:\n${view}`)
  assert.ok(!view.includes('<path>'), `created envelope leaked:\n${view}`)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'write',
    args: '{"file_path":"/ws/c.ts","content":"x"}',
    result: 'some unrelated text',
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(!view.includes('<'), `non-envelope result must not render angle brackets:\n${view}`)
  // A blank <path> envelope is malformed: no preview at all (a whitespace
  // path would surface as an invalid card row).
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'write',
    args: '{"file_path":"/ws/d.ts","content":"x"}',
    result: `<path>   </path>\n<type>file</type>\n<content>\nUpdated file\n</content>`,
    status: 'ok',
  }])
  view = await viewport(vt)
  assert.ok(!view.includes('— Updated'), `blank-path envelope must yield no preview:\n${view}`)
  assert.ok(!view.includes('<path>'), `blank-path envelope must not leak XML:\n${view}`)
})

test('read cards preview their envelope summary, never the raw XML', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read',
    args: '{"file_path":"/ws/a.ts"}',
    result: `<path>/ws/a.ts</path>
<type>file</type>
<content>
1: line one
2: line two

(End of file - total 2 lines)
</content>`,
    status: 'ok',
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Read /ws/a.ts [ok] — 2 lines'), `summary preview missing:\n${view}`)
  assert.ok(!view.includes('<path>'), `raw envelope leaked into the folded row:\n${view}`)
  assert.ok(!view.includes('<content>'), `raw content leaked into the folded row:\n${view}`)
})

test('a read card shows every line after a literal closing tag in file content', async () => {
  const { vt, app } = startApp()
  const embeddedEnvelope = '<path>b.ts</path><type>file</type><content>1: x</content>'
  const result = [
    '<path>/ws/a.ts</path>',
    '<type>file</type>',
    '<content>',
    '1: first',
    "2: const closing = '</content>'",
    `3: const sample = '${embeddedEnvelope}'`,
    '4: last',
    '',
    '(End of file - total 4 lines)',
    '</content>',
  ].join('\n')
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read',
    args: '{"file_path":"/ws/a.ts"}',
    result,
    status: 'ok',
  }])
  let view = stripTerminalSequences(await viewport(vt))
  assert.ok(view.includes('Read /ws/a.ts [ok] — 4 lines'), `the folded card kept the full total:\n${view}`)
  app.setTranscriptDetailExpanded(true)
  view = stripTerminalSequences(await viewport(vt))
  assert.ok(view.includes('4 │ last'), `expanded content was not cut at a literal closing tag:\n${view}`)
  assert.ok(!view.includes('├─'), `one read must not turn into a fabricated multi-file tree:\n${view}`)
})

test('merged read groups expand into one tree row per file', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: toolPresenterFrom(() => undefined),
    workspaceRoot: '/ws',
  })
  app.start()

  startedApps.add(app)
  app.setTranscriptDetailExpanded(true)
  // The merged card is what groupConsecutiveReads produces: args "N files"
  // plus the consecutive envelopes joined in the result.
  const envelopeA = `<path>/ws/a.ts</path>\n<type>file</type>\n<content>\n1: a\n\n(End of file - total 1 lines)\n</content>`
  const envelopeB = envelopeA.replace('/ws/a.ts', '/ws/b.ts').replace('1: a', '1: b')
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'read',
    args: '2 files',
    result: `${envelopeA}\n\n${envelopeB}`,
    status: 'ok',
  }])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('├─ a.ts · 1 lines'), `first tree row missing:\n${view}`)
  assert.ok(view.includes('└─ b.ts · 1 lines'), `last tree row missing:\n${view}`)
  assert.ok(!view.includes('<path>'), `raw XML leaked:\n${view}`)
  app.stop()
})

test('assistant and user messages align continuation lines under the bullet', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'user', turn: 0, text: 'line one\nline two' },
    { kind: 'assistant', turn: 0, text: 'para one\n\npara two' },
  ])
  const view = await viewport(vt)
  const lines = view.split('\n')
  const user = lines.findIndex(line => line.includes('❯ line one'))
  assert.ok(user >= 0, `user first line missing:\n${view}`)
  assert.ok(lines[user + 1]?.includes('line two'), `user continuation must follow on the next row:\n${view}`)
  assert.ok(!lines[user + 1]!.includes('❯'), `user continuation must not repeat the bullet:\n${view}`)
  // The assistant whale leads the first paragraph; the second paragraph's
  // first line indents under the bullet (a markdown blank line sits between).
  const assistant = lines.findIndex(line => line.includes('🐋') && line.includes('para one'))
  assert.ok(assistant >= 0, `assistant first line missing:\n${view}`)
  const paraTwo = lines.findIndex(line => line.includes('para two'))
  assert.ok(paraTwo > assistant, `assistant continuation missing:\n${view}`)
  assert.ok(!lines[paraTwo]!.includes('🐋'), `continuation must not repeat the bullet:\n${view}`)
  assert.ok(lines[paraTwo]!.startsWith('    '), `continuation must indent under the bullet:\n${view}`)
})

test('user messages render as brand-blue bubbles (dsh-web parity)', async () => {
  const { vt, app } = startApp()
  // Explicit palettes: the headless terminal's OSC 11 autodetect reply can
  // pick either family, so pin dark first, then verify light below.
  app.applyTheme('dark')
  app.setTranscript([
    { kind: 'user', turn: 0, text: 'line one' },
    { kind: 'assistant', turn: 0, text: 'reply' },
  ])
  let view = await viewport(vt)
  const rowOf = (needle: string): number => {
    const index = view.split('\n').findIndex(line => line.includes(needle))
    assert.ok(index >= 0, `${needle} row missing:\n${view}`)
    return index
  }
  // The user's own words are a floating BUBBLE: the ❯ marker is brand
  // blue (#679EFE), the whole row carries the bubble background
  // (#2C2C2F), and the body stays in the terminal default foreground —
  // never kimi's amber, never the assistant's whale blue.
  const user = rowOf('❯ line one')
  const userRow = view.split('\n')[user]!
  const bodyCol = userRow.indexOf('line one')
  assert.equal(vt.getCellFgRgb(user, 0), 0x679efe, `user ❯ must be brand blue:\n${view}`)
  assert.notEqual(vt.getCellFgRgb(user, bodyCol), 0x679efe, `user body must NOT be role-coloured:\n${view}`)
  // The bubble background covers the marker, the body AND the row tail.
  assert.equal(vt.getCellBgRgb(user, 0), 0x2c2c2f, `bubble must start at column 0:\n${view}`)
  assert.equal(vt.getCellBgRgb(user, bodyCol), 0x2c2c2f, `bubble must cover the body:\n${view}`)
  assert.equal(vt.getCellBgRgb(user, userRow.length - 1), 0x2c2c2f, `bubble must cover the row tail:\n${view}`)
  const assistant = rowOf('reply')
  const replyCol = view.split('\n')[assistant]!.indexOf('reply')
  assert.equal(vt.getCellBgRgb(assistant, replyCol), undefined, `assistant rows must have no bubble:\n${view}`)
  // Light palette: the role tokens follow the theme (themeRevision
  // rebuilds the message component, so the baked ANSI is not frozen).
  app.applyTheme('light')
  view = await viewport(vt)
  const lightUser = rowOf('❯ line one')
  const lightCol = view.split('\n')[lightUser]!.indexOf('line one')
  assert.equal(vt.getCellFgRgb(lightUser, 0), 0x4177e6, `light ❯ must be deep brand-blue:\n${view}`)
  assert.equal(vt.getCellBgRgb(lightUser, lightCol), 0xe4edfd, `light bubble must be pale brand-blue:\n${view}`)
  app.stop()
})

test('BulletedComponent keeps a live child with reference-stable output', () => {
  const child = new Text('hello world', 0, 0)
  const bullet = new BulletedComponent(child, '❯ ')
  const first = bullet.render(40)
  assert.equal(first[0]!.trimEnd(), '❯ hello world', `first line must lead with the bullet:\n${first}`)
  // Same width: the SAME array reference comes back. This is a component-level
  // render optimization; the fork's X035 main-screen line cache separately
  // compares primitive rendered-line values, not array identity.
  assert.equal(bullet.render(40), first, 'same-width renders must reuse the same array')
  // A narrower width re-renders the live child: wrapped continuation lines
  // indent under the bullet instead of repeating it.
  const narrow = bullet.render(10)
  assert.notEqual(narrow, first, 'a width change must rebuild the output')
  assert.ok(narrow[0]!.startsWith('❯ '), `first line must keep the bullet:\n${narrow}`)
  assert.ok(narrow.slice(1).every(line => line.startsWith('  ')), `continuation must indent:\n${narrow}`)
})

test('BulletedComponent keeps the bullet on an empty first row but empties continuation blanks', () => {
  // An empty leading child row must still carry the owner bullet; changing it
  // to '' would silently drop the marker. Only continuation blanks are kept
  // truly empty so the Screen's SIXEL top-crop scan can traverse them.
  const leading = new BulletedComponent({ render: () => ['', 'body'] } as never, '❯ ')
  const leadingLines = leading.render(20)
  assert.equal(leadingLines[0], '❯ ', `the first empty row keeps the bullet:\n${leadingLines.join('\n')}`)
  assert.equal(leadingLines[1]!.trimEnd(), '  body', 'the continuation still indents under the bullet')

  const blanks = new BulletedComponent({ render: () => ['head', '', 'tail'] } as never, '❯ ')
  const lines = blanks.render(20)
  assert.equal(lines[1], '', 'a continuation blank row stays exactly empty for the crop scan')
  assert.equal(lines[2]!.trimEnd(), '  tail', 'the text after the blank still indents')
})

test('AssistantMarkdownComponent renders exactly like the bulleted live Markdown it wraps', () => {
  const previousCapabilities = getCapabilities()
  setCapabilities({ images: null, trueColor: true, hyperlinks: true })
  try {
    const sources = [
      'plain needle text',
      '## heading needle\n\ntext',
      '- first\n  - nested needle\n\n> quote needle',
      '前缀**匹配词**后缀 家庭 👨‍👩‍👧 needle',
      '[label](https://example.invalid/needle) needle',
      '```js\nconst needle = 1\n```',
      '$$\nneedle\n$$',
    ]
    const bullets = ['∙  ', '🐋  ', '']
    for (const source of sources) {
      for (const width of [11, 44, 80]) {
        for (const bullet of bullets) {
          const expected = new BulletedComponent(
            new Markdown(source, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
            bullet,
          )
          const actual = new AssistantMarkdownComponent(
            new Markdown(source, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
            bullet,
          )
          const expectedRows = expected.render(width)
          const actualRows = actual.render(width)
          assert.deepEqual(actualRows, expectedRows,
            `${JSON.stringify(source)} at ${width} with bullet ${JSON.stringify(bullet)}: the subclass must not change a single byte`)
          assert.equal(actual.render(width), actualRows,
            'same child array + same width must return the SAME array (the inherited reference-stable cache)')
          assert.deepEqual(actual.render(width + 7), expected.render(width + 7),
            'a width change re-wraps the live child identically')
        }
      }
    }
  } finally {
    setCapabilities(previousCapabilities)
    resetCapabilitiesCache()
  }
})

test('AssistantMarkdownComponent maps a proven source range by exactly the bullet width', () => {
  const previousCapabilities = getCapabilities()
  setCapabilities({ images: null, trueColor: true, hyperlinks: true })
  try {
    const rangeOf = (source: string, target: string, nth = 0): { start: number; end: number } => {
      let index = -1
      for (let occurrence = 0; occurrence <= nth; occurrence += 1) index = source.indexOf(target, index + 1)
      assert.ok(index >= 0, `target ${JSON.stringify(target)} is not in the source`)
      return { start: index, end: index + target.length }
    }
    const provenCases: Array<{ source: string; targets: Array<{ target: string; innerWidths: readonly number[]; nth?: number }> }> = [
      {
        source: 'needle alpha needle beta',
        targets: [{ target: 'needle', innerWidths: [11, 44] }, { target: 'alpha needle', innerWidths: [44] }],
      },
      { source: '# needle heading', targets: [{ target: 'needle heading', innerWidths: [44] }] },
      {
        source: '前缀**匹配词**后缀 needle',
        targets: [{ target: '匹配词', innerWidths: [11, 44] }, { target: 'needle', innerWidths: [44] }],
      },
      {
        source: '[label](https://example.invalid/needle) needle',
        targets: [{ target: 'label', innerWidths: [11, 44] }, { target: 'needle', innerWidths: [44], nth: 1 }],
      },
      { source: '| h |\n|---|\n| needle |', targets: [{ target: 'needle', innerWidths: [44] }] },
      {
        source: 'cafe\u0301 needle',
        targets: [{ target: 'e\u0301', innerWidths: [11, 44] }, { target: 'needle', innerWidths: [44] }],
      },
    ]
    for (const bullet of ['∙  ', '🐋  ']) {
      const bulletWidth = visibleWidth(bullet)
      for (const testCase of provenCases) {
        for (const { target, innerWidths, nth = 0 } of testCase.targets) {
          for (const innerWidth of innerWidths) {
            const range = rangeOf(testCase.source, target, nth)
            const rawProof = new Markdown(testCase.source, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS)
              .proveSourceSpan(range, innerWidth)
            assert.equal(rawProof.kind, 'PROVEN',
              `${JSON.stringify(target)} must be a provable Markdown leaf: ${JSON.stringify(rawProof)}`)
            const cardWidth = innerWidth + bulletWidth
            const component = new AssistantMarkdownComponent(
              new Markdown(testCase.source, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
              bullet,
            )
            const cardRows = component.render(cardWidth)
            const cardProof = component.proveSourceSpan(range, cardWidth)
            assert.equal(cardProof.kind, 'PROVEN')
            assert.deepEqual(cardProof.segments, rawProof.kind === 'PROVEN'
              ? rawProof.segments.map(segment => ({
                  row: segment.row,
                  startCol: segment.startCol + bulletWidth,
                  endCol: segment.endCol + bulletWidth,
                }))
              : [], 'the card proof is the component proof shifted by exactly the bullet width')
            assert.equal(component.render(cardWidth), cardRows,
              'a proof must not write the mounted render output or its cache')
            for (const segment of cardProof.segments) {
              assert.ok(segment.startCol >= bulletWidth,
                'a proven segment can never cover the bullet/continuation indent band')
              assert.equal(
                stripTerminalSequences(sliceByColumn(cardRows[segment.row]!, segment.startCol, segment.endCol - segment.startCol, true)),
                target,
                'the shifted segment reads back the exact source text from the bulleted rows',
              )
            }
          }
        }
      }
    }

    // A NOT_PAINTED / UNPROVEN answer is returned verbatim (no shift, no
    // downgrade to the wrong kind), so the Host keeps its honest anchor.
    const refusals: Array<{ source: string; target: string }> = [
      { source: '[label](https://example.invalid/hiddenneedle) body', target: 'hiddenneedle' },
      { source: 'before **needle** after', target: '**' },
      { source: '\\(needle and more', target: 'needle' },
      { source: '**ab** cd', target: 'ab** cd' },
    ]
    for (const refusal of refusals) {
      const range = rangeOf(refusal.source, refusal.target)
      const rawProof = new Markdown(refusal.source, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS)
        .proveSourceSpan(range, 44)
      assert.notEqual(rawProof.kind, 'PROVEN', `fixture: ${JSON.stringify(refusal.target)} must be refused`)
      const component = new AssistantMarkdownComponent(
        new Markdown(refusal.source, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
        '∙  ',
      )
      assert.deepEqual(component.proveSourceSpan(range, 44 + visibleWidth('∙  ')), rawProof,
        'a refused range is returned unchanged, never shifted or reclassified')
    }

    // The card width below the indent still clamps to the same inner width 1
    // the inherited render uses.
    const clampedSource = 'needle'
    const clamped = new AssistantMarkdownComponent(
      new Markdown(clampedSource, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS),
      '🐋  ',
    )
    const rawClamped = new Markdown(clampedSource, 0, 0, markdownTheme, undefined, HOST_MARKDOWN_OPTIONS)
      .proveSourceSpan({ start: 0, end: 6 }, 1)
    assert.equal(rawClamped.kind, 'PROVEN')
    assert.deepEqual(
      clamped.proveSourceSpan({ start: 0, end: 6 }, 2),
      rawClamped.kind === 'PROVEN'
        ? {
            kind: 'PROVEN',
            segments: rawClamped.segments.map(segment => ({
              row: segment.row,
              startCol: segment.startCol + visibleWidth('🐋  '),
              endCol: segment.endCol + visibleWidth('🐋  '),
            })),
          }
        : rawClamped,
      'a card narrower than its bullet proves the same clamped inner width the render used',
    )
  } finally {
    setCapabilities(previousCapabilities)
    resetCapabilitiesCache()
  }
})

test('assistant markdown tables reflow on terminal resize', async () => {
  const { vt, app } = startApp(80)
  const table = [
    '| name | description |',
    '| --- | --- |',
    '| alpha | a fairly long description that should wrap when the window is narrow |',
    '| beta | another longish description with bold and **inline code** tokens |',
    '| gamma | short |',
  ].join('\n')
  app.setTranscript([{ kind: 'assistant', turn: 0, text: table }])
  let view = await viewport(vt)
  let top = view.split('\n').find(line => line.includes('┌'))
  assert.ok(top !== undefined, `table missing at 80:\n${view}`)
  assert.ok(top.includes('┐'), `border split across rows at 80:\n${view}`)
  const wide = top.length

  vt.resize(120, 24)
  view = await viewport(vt)
  top = view.split('\n').find(line => line.includes('┌'))
  assert.ok(top !== undefined && top.includes('┐'), `border broken after widening:\n${view}`)
  assert.ok(top.length > wide, `table must reflow wider after resize (was ${wide}, now ${top.length}):\n${view}`)

  vt.resize(60, 24)
  view = await viewport(vt)
  top = view.split('\n').find(line => line.includes('┌'))
  assert.ok(top !== undefined && top.includes('┐'), `border must not split into plain text after narrowing:\n${view}`)
  assert.ok(top.length < wide, `table must reflow narrower after resize:\n${view}`)
  assert.ok(top.length <= 60, `table must fit the terminal (${top.length} > 60):\n${view}`)
})

test('workflow runs expand into a phase-grouped member tree', async () => {
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  app.setTranscript([{
    kind: 'workflow',
    turn: 0,
    runId: 'run-1' as WorkflowRunId,
    name: 'audit',
    status: 'running',
    members: [
      { seq: 0, label: 'checker', phase: 'review', childId: 'session-x' as never, status: 'completed' },
      { seq: 1, label: 'patcher', phase: 'review', childId: 'session-y' as never, status: 'failed' },
      { seq: 2, label: 'reporter', phase: 'report', childId: 'session-z' as never, status: 'completed' },
      { seq: 3, label: 'live-agent', phase: null, childId: 'session-w' as never, status: 'running' },
    ],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Workflow audit [running]'), `run header missing:\n${view}`)
  assert.ok(view.includes('▼ review 2 agents'), `phase header missing:\n${view}`)
  assert.ok(view.includes('checker — completed'), `completed member missing:\n${view}`)
  assert.ok(view.includes('patcher — failed'), `failed member missing:\n${view}`)
  // A fully-completed phase auto-closes (PR2 plan §7.6): the header stays,
  // the members fold.
  assert.ok(view.includes('▶ report 1 agent'), `second phase missing:\n${view}`)
  assert.ok(!view.includes('reporter — completed'), `closed phase must not leak members:\n${view}`)
  assert.ok(view.includes('▼ Unassigned 1 agent'), `null phase readable label missing:\n${view}`)
  assert.ok(view.includes('live-agent — running'), `running member missing:\n${view}`)
})

test('workflow runs stay a single folded row until expanded', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'workflow',
    turn: 0,
    runId: 'run-1' as WorkflowRunId,
    name: 'audit',
    status: 'completed',
    members: [{ seq: 0, label: 'checker', phase: 'review', childId: 'session-x' as never, status: 'completed' }],
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('Workflow audit [completed]'), `folded header missing:\n${view}`)
  assert.ok(!view.includes('checker — completed'), `members leaked while folded:\n${view}`)
})

test('workflow live member/status updates invalidate the cached card (plan §8.11)', async () => {
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'turn/start', seq: 0, time: 1_700_000_000_000, data: { turn: 0 } } as SessionEvent,
    { type: 'tool-workflow/run-start', seq: 1, time: 1_700_000_000_001, data: { runId: 'run-1', name: 'audit' } } as SessionEvent,
  ])
  const { vt, app } = startApp()
  app.setTranscriptDetailExpanded(true)
  app.setTranscript(folder.messages())
  const cache = (app as unknown as { messageComponents: Map<object, { component: object }> }).messageComponents
  const first = folder.messages()[0]
  assert.ok(first !== undefined && first.kind === 'workflow')
  const firstComponent = cache.get(first)?.component
  assert.ok(firstComponent !== undefined)
  let view = await viewport(vt)
  assert.ok(!view.includes('checker'), `no member before agent-start:\n${view}`)
  // agent-start: the members array reference changes → the card rebuilds.
  folder.apply([
    { type: 'tool-workflow/agent-start', seq: 2, time: 1_700_000_000_002, data: { runId: 'run-1', seq: 1, label: 'checker', childId: 'session-x' } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  const secondComponent = cache.get(first)?.component
  assert.notStrictEqual(secondComponent, firstComponent, 'agent-start must invalidate the cached workflow card')
  view = await viewport(vt)
  assert.ok(view.includes('checker — running'), `live member row missing:\n${view}`)
  // agent-end: the member status changes → rebuild. The phase is now fully
  // completed, so the PR2 completion auto-close folds it (plan §7.6).
  folder.apply([
    { type: 'tool-workflow/agent-end', seq: 3, time: 1_700_000_000_003, data: { runId: 'run-1', seq: 1, outcome: 'completed' } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  const thirdComponent = cache.get(first)?.component
  assert.notStrictEqual(thirdComponent, secondComponent, 'agent-end must invalidate the cached workflow card')
  view = await viewport(vt)
  assert.ok(view.includes('▶ Unassigned 1 agent'), `completed phase must auto-close:\n${view}`)
  assert.ok(!view.includes('checker — completed'), `closed phase must not leak members:\n${view}`)
  // An unchanged re-render keeps the component.
  app.setTranscript(folder.messages())
  assert.strictEqual(cache.get(first)?.component, thirdComponent, 'an unchanged workflow card must not churn the component')
})

test('ask_user_question cards carry the Question identity and a friendly summary', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'ask_user_question', args: '{"questions":[{"id":"q","question":"Go?"}]}', result: '', status: 'running' },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('❓  Question'), `question card missing:\n${view}`)
  assert.ok(view.includes('Go?'), `question text summary missing:\n${view}`)
  assert.ok(!view.includes('Tool call'), `generic card leaked:\n${view}`)
  assert.ok(!view.includes('"questions"'), `raw args JSON leaked into the summary:\n${view}`)
})

test('settled ask_user_question cards show the answered count, never raw JSON', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    {
      kind: 'tool', turn: 0, name: 'ask_user_question',
      args: '{"questions":[{"id":"q1","question":"A?"},{"id":"q2","question":"B?"},{"id":"q3","question":"C?"}]}',
      result: JSON.stringify({ answers: [
        { id: 'q1', selected: ['x'] },
        { id: 'q2', selected: [], custom: 'freeform' },
        { id: 'q3', selected: [], custom: '' },
      ] }),
      status: 'ok',
    },
  ])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('2/3 answered'), `answered count missing:\n${view}`)
  // The expanded card carries the actual answers, one line per question —
  // the count alone cannot recall the choices once the flow closed.
  assert.ok(view.includes('● q1 → x'), `selected answer line missing:\n${view}`)
  assert.ok(view.includes('● q2 → freeform'), `custom answer line missing:\n${view}`)
  assert.ok(view.includes('○ q3 — skipped'), `skipped answer line missing:\n${view}`)
  assert.ok(!view.includes('"answers"'), `raw answers JSON leaked:\n${view}`)
  assert.ok(!view.includes('"selected"'), `raw selected JSON leaked:\n${view}`)
  app.stop()
})

test('folded ask_user_question cards preview the answered count, never raw JSON', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    {
      kind: 'tool', turn: 0, name: 'ask_user_question',
      args: '{"questions":[{"id":"q1","question":"A?"},{"id":"q2","question":"B?"}]}',
      result: JSON.stringify({ answers: [
        { id: 'q1', selected: ['x'] },
        { id: 'q2', selected: [], custom: '' },
      ] }),
      status: 'ok',
    },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('— 1/2 answered'), `folded answered summary missing:\n${view}`)
  assert.ok(!view.includes('"answers"'), `raw answers JSON leaked into the fold:\n${view}`)
  app.stop()
})

const GOAL_RESULT = JSON.stringify({
  goal: {
    id: 'goal-1234', revision: 3, objective: 'ship the polish release',
    phase: 'active', roundsStarted: 2, maxGoalRounds: 6,
  },
  activation: 'armed',
})

test('settled goal cards show field lines, never the raw goal JSON', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'get_goal', args: '{}', result: GOAL_RESULT, status: 'ok' },
  ])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('● objective: ship the polish release'), `objective line missing:\n${view}`)
  assert.ok(view.includes('● active · revision 3'), `identity line missing:\n${view}`)
  assert.ok(view.includes('● rounds: 2/6'), `rounds line missing:\n${view}`)
  assert.ok(view.includes('● activation: armed'), `activation line missing:\n${view}`)
  assert.ok(!view.includes('"goal"'), `raw goal JSON leaked:\n${view}`)
  assert.ok(!view.includes('goal-1234'), `raw goal id leaked:\n${view}`)
  app.stop()
})

test('folded goal cards preview the summary, never the raw goal JSON', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'get_goal', args: '{}', result: GOAL_RESULT, status: 'ok' },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('— phase active · revision 3 · 2/6 rounds'), `folded goal summary missing:\n${view}`)
  assert.ok(!view.includes('"goal"'), `raw goal JSON leaked into the fold:\n${view}`)
  app.stop()
})

test('goal cards without a goal say no goal set', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'get_goal', args: '{}', result: JSON.stringify({ goal: null }), status: 'ok' },
  ])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('no goal set'), `empty-goal verdict missing:\n${view}`)
  assert.ok(!view.includes('"goal"'), `raw goal JSON leaked:\n${view}`)
  app.stop()
})

test('goal card headers carry the goal identity, not the generic Tool call row', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'get_goal', args: '{}', result: GOAL_RESULT, status: 'ok' },
    { kind: 'tool', turn: 0, name: 'update_goal', args: '{"goal_id":"goal-1234","revision":3,"action":"edit","objective":"new"}', result: GOAL_RESULT, status: 'ok' },
    { kind: 'tool', turn: 0, name: 'create_goal', args: '{"objective":"ship it"}', result: GOAL_RESULT, status: 'ok' },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('Read Goal'), `get_goal identity missing:\n${view}`)
  assert.ok(view.includes('Update Goal edit'), `update_goal identity missing:\n${view}`)
  assert.ok(view.includes('Create Goal ship it'), `create_goal identity missing:\n${view}`)
  assert.ok(!view.includes('Tool call get_goal'), `generic row leaked:\n${view}`)
  app.stop()
})

test('goalResultSummary and goalResultLines parse the shared goal shape', async () => {
  const { goalResultSummary, goalResultLines } = await import('../../src/tui/transcript/tool-presentation.ts')
  assert.equal(goalResultSummary(GOAL_RESULT), 'phase active · revision 3 · 2/6 rounds')
  assert.equal(goalResultSummary(JSON.stringify({ goal: null })), 'no goal set')
  assert.equal(goalResultSummary('oops'), undefined)
  assert.equal(goalResultSummary('{"other":1}'), undefined)
  assert.deepEqual(goalResultLines(GOAL_RESULT), [
    '● objective: ship the polish release',
    '● active · revision 3',
    '● rounds: 2/6',
    '● activation: armed',
  ])
  assert.deepEqual(goalResultLines(JSON.stringify({ goal: null })), ['no goal set'])
  assert.equal(goalResultLines('oops'), undefined)
  // A blocked goal carries the reason line.
  const blocked = JSON.stringify({
    goal: { id: 'g', revision: 1, phase: 'blocked', roundsStarted: 3, maxGoalRounds: 6, blockedReason: { code: 'GOAL_ROUND', message: 'no progress' } },
    activation: 'disarmed',
  })
  assert.deepEqual(goalResultLines(blocked), [
    '● blocked · revision 1',
    '● rounds: 3/6',
    '● blocked: GOAL_ROUND — no progress',
    '● activation: disarmed',
  ])
})

test('foldedResultSummaryFor derives a friendly phrase, never the JSON', async () => {
  const { foldedResultSummaryFor } = await import('../../src/tui/transcript/tool-presentation.ts')
  // ralph: the render text's friendly first line is the summary.
  assert.equal(
    foldedResultSummaryFor('ralph', 'Ralph worker reported completion after 2 rounds.\nFinal report:\n{"status":"complete"}'),
    'Ralph worker reported completion after 2 rounds.',
  )
  // A bare-JSON ralph result (no render prefix) falls back to status/rounds.
  assert.equal(foldedResultSummaryFor('ralph', '{"status":"blocked","roundsStarted":3,"report":{}}'), 'blocked · 3 rounds')
  // A JSON document with legal leading whitespace is still machine JSON: the
  // trimmed first line starts with `{`, so the parsed summary wins, never the
  // raw payload as a human phrase.
  assert.equal(
    foldedResultSummaryFor('ralph', '  {"status":"completed","roundsStarted":2}'),
    'completed · 2 rounds',
  )
  // schedule family — current schema (create/view/edit task + paged list).
  assert.equal(foldedResultSummaryFor('schedule_create', '{"kind":"after","id":"s1","status":"active"}'), 'after · active')
  assert.equal(foldedResultSummaryFor('schedule_view', '{"kind":"weekly","id":"s1","status":"paused"}'), 'weekly · paused')
  assert.equal(foldedResultSummaryFor('schedule_edit', '{"kind":"at","id":"s1","status":"ended"}'), 'at · ended')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"items":[],"shown":0,"total":0,"limit":20,"offset":0}'), 'no scheduled tasks')
  assert.equal(
    foldedResultSummaryFor('schedule_list', '{"items":[{"kind":"after","id":"a","status":"active"},{"kind":"weekly","id":"b","status":"paused"}],"shown":2,"total":9,"limit":20,"offset":0}'),
    '2 of 9 scheduled',
  )
  // An offset past the last task is a legal EMPTY page: it must not claim "no tasks".
  assert.equal(
    foldedResultSummaryFor('schedule_list', '{"items":[],"shown":0,"total":9,"limit":20,"offset":999}'),
    '0 of 9 scheduled',
  )
  // rc5 historical schema: bare array list and the update/delete receipts.
  assert.equal(foldedResultSummaryFor('schedule_list', '[{"kind":"after","id":"s1","state":"scheduled"}]'), '1 scheduled')
  assert.equal(foldedResultSummaryFor('schedule_list', '[]'), 'no scheduled jobs')
  assert.equal(foldedResultSummaryFor('schedule_create', '{"kind":"after","id":"s1","state":"scheduled"}'), 'after · scheduled')
  assert.equal(foldedResultSummaryFor('schedule_update', '{"kind":"every","id":"s1","state":"overdue"}'), 'every · overdue')
  assert.equal(foldedResultSummaryFor('schedule_update', '{"id":"s1","updated":false,"code":"schedule_ended"}'), 'schedule_ended')
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":true}'), 'deleted')
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":false}'), 'not found')
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":false,"code":"schedule_not_found"}'), 'not found')
  // Every OTHER explicit error code wins over a boolean delete receipt.
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":false,"code":"schedule_conflict"}'), 'schedule_conflict')
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":true,"code":"schedule_conflict"}'), 'schedule_conflict',
    'a contradictory success receipt never overrides an explicit error code')
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":true,"code":"schedule_not_found"}'), 'schedule_not_found',
    'only the documented deleted:false not-found receipt renders "not found"')
  // rc1 edit delete success / not-found / conflict.
  assert.equal(foldedResultSummaryFor('schedule_edit', '{"id":"s1","deleted":true}'), 'deleted')
  assert.equal(foldedResultSummaryFor('schedule_edit', '{"id":"s1","code":"schedule_not_found"}'), 'schedule_not_found')
  assert.equal(foldedResultSummaryFor('schedule_edit', '{"id":"s1","code":"schedule_conflict"}'), 'schedule_conflict')
  // Error objects win over any success-shaped field.
  assert.equal(foldedResultSummaryFor('schedule_create', '{"code":"subagent_session","message":"nope"}'), 'subagent_session')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"code":"schedule_error","message":"boom"}'), 'schedule_error')
  // cordis inspect family.
  assert.equal(foldedResultSummaryFor('cordis_inspect_list', '{"providers":[{"platform":"p"},{"platform":"q"}]}'), '2 providers')
  assert.equal(foldedResultSummaryFor('cordis_inspect_list', '{"providers":[]}'), 'no providers')
  assert.equal(foldedResultSummaryFor('cordis_inspect_query', '{"platform":"p","provider":"x","method":"query"}'), 'p · x · query')
  assert.equal(foldedResultSummaryFor('cordis_inspect_self', '{"mode":"plugins","plugins":[]}'), 'mode plugins')
  // Malformed / inconsistent / unproven results yield undefined (no JSON fallback).
  assert.equal(foldedResultSummaryFor('schedule_create', 'not json at all'), undefined)
  assert.equal(foldedResultSummaryFor('schedule_create', '{"kind":"after","id":"s1","state":"pending"}'), undefined, 'the rc5 enum is not a current status')
  assert.equal(foldedResultSummaryFor('schedule_create', '{"kind":"monthly","status":"active"}'), undefined, 'an unknown kind is not claimed')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"items":[{"kind":"after"}],"shown":2,"total":9,"limit":20,"offset":0}'), undefined, 'shown must equal items.length')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"items":[],"shown":0,"total":9,"limit":0,"offset":0}'), undefined, 'a zero limit is not a page')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"items":[],"shown":0,"total":9,"limit":20}'), undefined, 'a missing offset is not a page')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"items":[],"shown":0,"total":9,"limit":20,"offset":-1}'), undefined, 'a negative offset is not a page')
  assert.equal(foldedResultSummaryFor('schedule_list', '{"items":[],"shown":0,"total":9,"limit":20,"offset":0.5}'), undefined, 'a fractional offset is not a page')
  assert.equal(foldedResultSummaryFor('schedule_list', '"nope"'), undefined)
  assert.equal(foldedResultSummaryFor('schedule_create', 'null'), undefined)
  assert.equal(foldedResultSummaryFor('schedule_create', '[]'), undefined)
  assert.equal(
    foldedResultSummaryFor('schedule_list', '{"items":[{"kind":"after"},{"kind":"after"}],"shown":2,"total":1,"limit":20,"offset":0}'),
    undefined,
    'total below shown contradicts the page',
  )
  // Every item must prove a canonical Task: an unknown kind, a missing status
  // and a pseudo-object entry all make the page unprovable.
  assert.equal(
    foldedResultSummaryFor('schedule_list', '{"items":[{"kind":"bogus","status":"active"}],"shown":1,"total":1,"limit":20,"offset":0}'),
    undefined,
    'an unknown task kind is not a scheduled task',
  )
  assert.equal(
    foldedResultSummaryFor('schedule_list', '{"items":[{"kind":"after","id":"a"}],"shown":1,"total":1,"limit":20,"offset":0}'),
    undefined,
    'a task without a legal status/state is not counted',
  )
  assert.equal(
    foldedResultSummaryFor('schedule_list', '{"items":[{"kind":"after","status":"active"},{"kind":"after"}],"shown":2,"total":2,"limit":20,"offset":0}'),
    undefined,
    'one pseudo entry invalidates the whole page count',
  )
  // The historical bare array applies the same Task proof.
  assert.equal(foldedResultSummaryFor('schedule_list', '[{"kind":"bogus"}]'), undefined)
  assert.equal(foldedResultSummaryFor('schedule_list', '[{"kind":"after","id":"s1"}]'), undefined,
    'a historical task needs its state, not just a kind')
  assert.equal(foldedResultSummaryFor('schedule_list', '[{"kind":"after","state":"scheduled"},{"kind":"bogus"}]'), undefined)
  assert.equal(foldedResultSummaryFor('schedule_delete', '{"id":"s1","deleted":"yes"}'), undefined, 'only a boolean receipt decides deletion')
  assert.equal(foldedResultSummaryFor('cordis_inspect_query', '{"data":42}'), undefined)
})

test('folded JSON-result cards show the summary, never the raw JSON', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    {
      kind: 'tool', turn: 0, name: 'schedule_list', args: '{}',
      result: '[{"kind":"after","id":"s1","prompt":"ping","scheduledAt":"t","state":"scheduled","deliveryMode":"queue","afterSeconds":30}]',
      status: 'ok',
    },
    {
      kind: 'tool', turn: 0, name: 'cordis_inspect_list', args: '{}',
      result: '{"providers":[{"platform":"p","id":"i","purpose":"x","methods":[]}]}',
      status: 'ok',
    },
    {
      kind: 'tool', turn: 0, name: 'ralph', args: '{}',
      result: 'Ralph worker reported completion after 2 rounds.\nFinal report:\n{"status":"complete","report":{"summary":"done"}}',
      status: 'ok',
    },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('— 1 scheduled'), `schedule summary missing:\n${view}`)
  assert.ok(view.includes('— 1 providers'), `cordis summary missing:\n${view}`)
  assert.ok(view.includes('— Ralph worker reported completion after 2 rounds.'), `ralph summary missing:\n${view}`)
  assert.ok(!view.includes('"afterSeconds"'), `raw schedule JSON leaked into the fold:\n${view}`)
  assert.ok(!view.includes('"providers"'), `raw cordis JSON leaked into the fold:\n${view}`)
  assert.ok(!view.includes('"summary"'), `raw ralph report JSON leaked into the fold:\n${view}`)
  app.stop()
})

test('a current-schema schedule list page folds to counts and keeps its exact JSON expanded', async () => {
  const result = JSON.stringify({
    items: [
      { id: 'a', kind: 'after', status: 'active', title: 'first', scheduledAt: 't', scheduledAtLocal: 'l' },
      { id: 'b', kind: 'weekly', status: 'paused', title: 'second', scheduledAt: 't', scheduledAtLocal: 'l' },
    ],
    shown: 2,
    total: 9,
    limit: 20,
    offset: 0,
  })
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'schedule_list', args: '{"limit":20,"offset":0}', result, status: 'ok' },
  ])
  const folded = await viewport(vt)
  assert.ok(folded.includes('List scheduled tasks'), `schedule header missing:\n${folded}`)
  assert.ok(folded.includes('— 2 of 9 scheduled'), `schedule page summary missing:\n${folded}`)
  assert.ok(!folded.includes('"items"'), `raw page JSON leaked into the fold:\n${folded}`)
  assert.ok(!folded.includes('scheduledAtLocal'), `raw task JSON leaked into the fold:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  // The expanded body is the model-facing result TEXT, byte for byte. The
  // viewport wraps it physically, so unwrap the painted rows before matching.
  const unwrapped = stripTerminalSequences(expanded).replace(/\r?\n\s*/gu, '')
  assert.ok(unwrapped.includes(result), `the exact tool result must be visible expanded:\n${expanded}`)
  app.stop()
})

/** A minimal legal official Team task value for the folded-card cases. */
function teamTaskResult(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'task-1',
    revision: 1,
    subject: 'Scout the config',
    description: 'Read the config and report the timeout value.',
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: true,
    writeScopeWarnings: [],
    ...overrides,
  })
}

/** Normalize a painted viewport to single-spaced text (undoes physical wrap). */
function flattenView(text: string): string {
  return stripTerminalSequences(text).replace(/\s+/gu, ' ')
}

test('a folded team_task_create card shows a bounded status note, never the raw JSON or description', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'team_task_create', args: JSON.stringify({ subject: 'Scout the config', description: 'Read the config and report the timeout value.' }), result: teamTaskResult(), status: 'ok' },
  ])
  const folded = await viewport(vt)
  assert.ok(folded.includes('Create team task'), `the fixed card identity is missing:\n${folded}`)
  assert.ok(folded.includes('pending · ready · unowned · rev 1'), `the bounded status note is missing:\n${folded}`)
  assert.ok(!folded.includes('"id"'), `raw task JSON leaked into the fold:\n${folded}`)
  assert.ok(!folded.includes('Read the config and report'), `the description leaked into the fold:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  const flatExpanded = flattenView(expanded)
  assert.ok(flatExpanded.includes('Read the config and report the timeout value.'), `the full task body must be visible expanded:\n${expanded}`)
  assert.ok(flatExpanded.includes('"id":"task-1"'), `the exact raw task JSON must be visible expanded:\n${expanded}`)
  app.stop()
})

test('a folded team_task_list card reports count and cursor, leaving the full page to the expanded body', async () => {
  const result = JSON.stringify({
    tasks: [
      { id: 'task-a', revision: 1, subject: 'First', description: 'a', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
      { id: 'task-b', revision: 2, subject: 'Second', description: 'b', status: 'in_progress', owner: 'scout', blockedBy: [], writeScopes: [], ready: false, writeScopeWarnings: [] },
    ],
    nextCursor: 2,
  })
  const { vt, app } = startApp()
  app.setTranscript([{ kind: 'tool', turn: 0, name: 'team_task_list', args: '{}', result, status: 'ok' }])
  const folded = await viewport(vt)
  assert.ok(folded.includes('List team tasks'), `the fixed card identity is missing:\n${folded}`)
  assert.ok(folded.includes('2 team tasks · more'), `the list fold is missing the count/cursor:\n${folded}`)
  assert.ok(!/team tasks? of /u.test(folded), `a fabricated total leaked into the fold:\n${folded}`)
  assert.ok(!folded.includes('"tasks"'), `raw page JSON leaked into the fold:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  const flatExpanded = flattenView(expanded)
  assert.ok(flatExpanded.includes('"status":"in_progress"'), `the expanded body must carry the real status:\n${expanded}`)
  assert.ok(flatExpanded.includes('"owner":"scout"'), `the expanded body must carry the real owner:\n${expanded}`)
  app.stop()
})

test('a folded wait_agent card reports input state, never an agent or task outcome', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'wait_agent', args: '{}', result: JSON.stringify({ timedOut: false }), status: 'ok' },
    { kind: 'tool', turn: 0, name: 'wait_agent', args: '{"timeout_ms":30000}', result: JSON.stringify({ timedOut: true }), status: 'ok' },
  ])
  const folded = await viewport(vt)
  assert.ok(folded.includes('Wait for input'), `the fixed card identity is missing:\n${folded}`)
  assert.ok(folded.includes('input pending'), `timedOut:false must fold to input pending:\n${folded}`)
  assert.ok(folded.includes('timed out'), `timedOut:true must fold to timed out:\n${folded}`)
  assert.ok(!/finished|completed|task ready/u.test(folded), `the wait fold must not claim an outcome:\n${folded}`)
  assert.ok(!folded.includes('{"timedOut"'), `raw wait JSON leaked into the fold:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  assert.ok(flattenView(expanded).includes('"timedOut":false'), `the official wait JSON must stay expanded:\n${expanded}`)
  app.stop()
})

test('a failed team_task card keeps its [error] identity and never shows a success summary', async () => {
  const rejection = JSON.stringify({ code: 'APPROVAL_REJECTED', message: 'the approval was rejected' })
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'team_task_update', args: JSON.stringify({ task_id: 'task-1', expected_revision: 1, action: 'claim' }), result: rejection, status: 'error', error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } },
  ])
  const folded = await viewport(vt)
  assert.ok(folded.includes('Update team task'), `the fixed card identity is missing:\n${folded}`)
  assert.ok(folded.includes('[error]'), `the durable error status must stay painted:\n${folded}`)
  assert.ok(!/in_progress|completed|owner |rev \d/u.test(folded), `a success summary leaked into the failed fold:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  assert.ok(flattenView(expanded).includes('APPROVAL_REJECTED'), `the structured error identity must stay visible:\n${expanded}`)
  app.stop()
})

test('a failed rc1 schedule_edit card keeps [error], the error code and the result detail', async () => {
  const result = '{"id":"s1","code":"schedule_conflict","message":"the task changed after that result"}'
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'schedule_edit', args: '{"id":"s1","action":"update"}', result, status: 'error' },
  ])
  const folded = await viewport(vt)
  assert.ok(folded.includes('Edit scheduled task s1 [error]'), `error card identity missing:\n${folded}`)
  assert.ok(folded.includes('— schedule_conflict'), `the error code must be the folded verdict:\n${folded}`)
  assert.ok(!folded.includes('the task changed'), `the folded row keeps the summary, not the raw message:\n${folded}`)

  app.setTranscriptDetailExpanded(true)
  const expanded = await viewport(vt)
  assert.ok(expanded.includes('schedule_conflict'), `the expanded error code must stay visible:\n${expanded}`)
  assert.ok(expanded.includes('the task changed after that result'), `the expanded error message must stay visible:\n${expanded}`)
  app.stop()
})

test('cancelled ask_user_question cards show the structured error identity', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    {
      kind: 'tool', turn: 0, name: 'ask_user_question',
      args: '{"questions":[{"id":"q","question":"Go?"}]}',
      result: '',
      status: 'error',
      error: { name: 'UserQuestionError', code: 'ASK_CANCELLED' },
    },
  ])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('UserQuestionError: ASK_CANCELLED'), `error identity missing:\n${view}`)
  assert.ok(!view.includes('"answers"'), `raw answers JSON leaked:\n${view}`)
  app.stop()
})

test('askAnswersSummary counts answered entries and skips skipped ones', async () => {
  const { askAnswersSummary } = await import('../../src/tui/transcript/tool-presentation.ts')
  assert.equal(askAnswersSummary(JSON.stringify({ answers: [
    { id: 'a', selected: ['x'] },
    { id: 'b', selected: [], custom: 'freeform' },
    { id: 'c', selected: [], custom: '' },
  ] })), '2/3 answered')
  // All skipped.
  assert.equal(askAnswersSummary(JSON.stringify({ answers: [
    { id: 'a', selected: [] },
    { id: 'b' },
  ] })), '0/2 answered')
  // Malformed / non-answer text: undefined.
  assert.equal(askAnswersSummary('oops'), undefined)
  assert.equal(askAnswersSummary('"str"'), undefined)
  assert.equal(askAnswersSummary('null'), undefined)
  assert.equal(askAnswersSummary('{"other":1}'), undefined)
  // A malformed entry (non-object) invalidates the WHOLE set — the same
  // every-isAnswer check the web's answeredSummary applies — so the count
  // can never disagree with the rendered lines.
  assert.equal(askAnswersSummary(JSON.stringify({ answers: [null] })), undefined)
  assert.equal(askAnswersSummary(JSON.stringify({ answers: [{ id: 'a', selected: ['x'] }, 'oops'] })), undefined)
})

test('askAnswersLines renders one line per answer, skipped entries dimmed', async () => {
  const { askAnswersLines } = await import('../../src/tui/transcript/tool-presentation.ts')
  assert.deepEqual(askAnswersLines(JSON.stringify({ answers: [
    { id: 'q1', selected: ['x', 'y'] },
    { id: 'q2', selected: [], custom: 'freeform' },
    { id: 'q3', selected: [], custom: '' },
    { id: 'q4', selected: ['a', 'b'], custom: 'extra' },
    // Non-string selected members are dropped.
    { id: 'q5', selected: [1, 'ok'] },
  ] })), [
    { text: '● q1 → x, y', skipped: false },
    { text: '● q2 → freeform', skipped: false },
    { text: '○ q3 — skipped', skipped: true },
    { text: '● q4 → a, b, extra', skipped: false },
    { text: '● q5 → ok', skipped: false },
  ])
  // Unparseable / non-answer text: undefined (caller falls back).
  assert.equal(askAnswersLines('oops'), undefined)
  assert.equal(askAnswersLines('"str"'), undefined)
  assert.equal(askAnswersLines('null'), undefined)
  assert.equal(askAnswersLines('{"other":1}'), undefined)
  // A malformed entry invalidates the set, exactly like the summary — the
  // count and the rendered rows can never disagree.
  assert.equal(askAnswersLines(JSON.stringify({ answers: [null] })), undefined)
  assert.equal(askAnswersLines(JSON.stringify({ answers: [{ id: 'a', selected: ['x'] }, null] })), undefined)
  // Empty answers array parses to no lines (not an error).
  assert.deepEqual(askAnswersLines(JSON.stringify({ answers: [] })), [])
})

test('web search result views render sources and the answer (WebBlock parity)', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({
        card: 'web', kind: 'search', truncated: true,
        answer: 'The harness renders cards.',
        sources: [
          { url: 'https://example.com/a', title: 'Card docs', snippet: 'How cards render.' },
          { url: 'https://example.com/b' },
        ],
      }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'web_search',
    args: '{"query":"dsh cards"}',
    result: 'raw model-facing text must not appear',
    status: 'ok',
    resultBlocks: [{ type: 'text', text: 'raw model-facing text must not appear' }],
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('The harness renders cards.'), `answer missing:\n${view}`)
  assert.ok(view.includes('• Card docs — https://example.com/a'), `source title-url missing:\n${view}`)
  assert.ok(view.includes('  How cards render.'), `source snippet missing:\n${view}`)
  assert.ok(view.includes('• https://example.com/b'), `untitled source missing:\n${view}`)
  assert.ok(view.includes('… truncated — more sources omitted'), `truncation marker missing:\n${view}`)
  assert.ok(!view.includes('raw model-facing text'), `raw result leaked:\n${view}`)
  app.stop()
})

test('web fetch result views render the URL and HTTP status', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({ card: 'web', kind: 'fetch', url: 'https://example.com/page', statusCode: 200, truncated: false }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'web_fetch',
    args: '{"url":"https://example.com/page"}',
    result: 'raw body', status: 'ok', resultBlocks: [{ type: 'text', text: 'raw body' }],
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('https://example.com/page — HTTP 200'), `fetch summary missing:\n${view}`)
  assert.ok(!view.includes('raw body'), `raw body leaked:\n${view}`)
  app.stop()
})

test('todo_write rawInput renders as a checklist instead of pretty JSON', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({ card: 'generic', title: 'Update todo list', kind: 'other', rawInput: {
        todos: [
          { content: 'fix tests', status: 'in_progress' },
          { content: 'ship it', status: 'pending' },
          { content: 'done thing', status: 'completed' },
        ],
      } }),
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'todo_write',
    args: JSON.stringify({ todos: [
      { content: 'fix tests', status: 'in_progress' },
      { content: 'ship it', status: 'pending' },
      { content: 'done thing', status: 'completed' },
    ] }),
    result: '', status: 'running',
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('● fix tests'), `active item missing:\n${view}`)
  assert.ok(view.includes('○ ship it'), `pending item missing:\n${view}`)
  assert.ok(view.includes('✓ done thing'), `completed item missing:\n${view}`)
  assert.ok(!view.includes('"todos"'), `raw JSON leaked:\n${view}`)
  app.stop()
})

test('exit_plan_mode renders its content plan body while running', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({
        card: 'generic', title: 'The Plan', kind: 'other',
        content: [{ type: 'text', text: '# The Plan\nStep one.\nStep two.' }],
      }),
      result: () => undefined,
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'exit_plan_mode',
    args: JSON.stringify({ plan: '# The Plan\nStep one.\nStep two.' }),
    result: '', status: 'running',
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('Step one.'), `plan body missing:\n${view}`)
  assert.ok(view.includes('Step two.'), `plan body truncated:\n${view}`)
  assert.ok(!view.includes('"plan"'), `raw JSON leaked:\n${view}`)
  app.stop()
})

test('a SETTLED exit_plan_mode card keeps the full plan body and appends the outcome', async () => {
  // The plan is the CALL's content for the card's whole life: the settled
  // result is the review OUTCOME, never a replacement for the plan (the
  // Transcript is the only long-term reading entry).
  const plan = `# Settled Plan\n## Scope\n- keep the body\n${'x'.repeat(120)}\ntail-of-plan-marker`
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => ({ card: 'generic', title: 'Settled Plan', kind: 'other', content: [{ type: 'text', text: plan }] }),
      result: () => ({ card: 'generic', title: 'Plan review', content: [{ type: 'text', text: 'Plan approved — carry it out.' }] }),
    },
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'exit_plan_mode',
    args: JSON.stringify({ plan }), result: 'Plan approved — carry it out.', status: 'ok',
    resultBlocks: [{ type: 'text', text: 'Plan approved — carry it out.' }],
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('## Scope'), `the settled card lost the plan body:\n${view}`)
  assert.ok(view.includes('keep the body'), `the settled card lost the plan body lines:\n${view}`)
  assert.ok(view.includes('tail-of-plan-marker'), `the settled card lost the plan tail:\n${view}`)
  assert.ok(view.includes('Plan approved — carry it out.'), `the review outcome is missing:\n${view}`)
  assert.ok(!view.includes('"plan"'), `raw JSON leaked:\n${view}`)
  app.stop()
})

test('a replayed Remote-shape settled exit_plan_mode card derives the plan body from the arguments', async () => {
  // The Remote branch has no Host registry: the Client presenter derives the
  // same generic card from the logged arguments, so a replayed Session (a
  // settled tool row) still reads the plan body.
  const plan = '# Remote Plan\n## Steps\n- one\n- two'
  const presenter = createClientToolPresenter()
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { present: presenter })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'exit_plan_mode',
    args: JSON.stringify({ plan }), result: 'The user chose to keep planning; revise the plan and present it again.', status: 'error',
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('## Steps'), `the replayed Remote card lost the plan body:\n${view}`)
  assert.ok(view.includes('- one') && view.includes('- two'), `the replayed Remote card lost plan lines:\n${view}`)
  app.stop()
})

test('generic result content renders instead of the raw model-facing text', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: {
      call: () => undefined,
      result: () => ({ card: 'generic', title: 'Plan review', content: [{ type: 'text', text: 'The plan was approved.' }] }),
    },
  })
  app.start()

  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'exit_plan_mode',
    args: '{"plan":"x"}', result: 'raw plan review', status: 'ok',
    resultBlocks: [{ type: 'text', text: 'raw plan review' }],
  }])
  app.setTranscriptDetailExpanded(true)
  const view = await viewport(vt)
  assert.ok(view.includes('The plan was approved.'), `generic result content missing:\n${view}`)
  assert.ok(!view.includes('raw plan review'), `raw result text leaked:\n${view}`)
  app.stop()
})

test('folded todo cards preview done/total counts', async () => {
  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'todo_write',
    args: JSON.stringify({ todos: [
      { content: 'one', status: 'completed' },
      { content: 'two', status: 'completed' },
      { content: 'three', status: 'pending' },
    ] }),
    result: '', status: 'ok',
  }])
  const view = await viewport(vt)
  assert.ok(view.includes('2/3 done'), `folded todo count missing:\n${view}`)
  assert.ok(view.includes('three'), `first active item missing:\n${view}`)
})

test('folded web cards preview the query/url without repeating the header', async () => {
  const { vt, app } = startApp()
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'web_search', args: JSON.stringify({ queries: ['dsh cards'] }), result: 'x', status: 'ok' },
    { kind: 'tool', turn: 0, name: 'web_fetch', args: '{"url":"https://example.com/p"}', result: 'x', status: 'ok' },
  ])
  const view = await viewport(vt)
  // The header summary already carries the query/url (SUMMARY_KEYS), so the
  // folded row shows it once — never duplicated by a preview suffix.
  assert.ok(view.includes('Search dsh cards'), `folded web_search query missing:\n${view}`)
  assert.ok(view.includes('https://example.com/p'), `folded web_fetch url missing:\n${view}`)
  const searchRow = view.split('\n').find(line => line.includes('dsh cards'))
  assert.ok(searchRow !== undefined && !searchRow.includes('— dsh cards'), `query duplicated on the folded row:\n${view}`)
})

test('webCardLines pure helper renders both search and fetch shapes', () => {
  assert.deepEqual(webCardLines({
    card: 'web', kind: 'search', truncated: true, answer: 'A.',
    sources: [{ url: 'https://e.com', title: 'T', snippet: 'S.' }],
  }), ['A.', '• T — https://e.com', '  S.', '… truncated — more sources omitted'])
  assert.deepEqual(webCardLines({
    card: 'web', kind: 'fetch', url: 'https://e.com', statusCode: 404, truncated: false,
  }), ['https://e.com — HTTP 404'])
})

test('apply_patch cards render real diffs, relative paths, and stopped state', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: createClientToolPresenter(),
    workspaceRoot: '/ws',
  })
  app.start()
  startedApps.add(app)
  const input = [
    '*** Begin Patch',
    '*** Update File: /ws/src/a.ts',
    '@@',
    '-const oldVal = 1;',
    '+const newVal = 2;',
    '*** End Patch',
  ].join('\n')
  const diffs = [{ path: '/ws/src/a.ts', oldText: 'const oldVal = 1;', newText: 'const newVal = 2;' }]
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: JSON.stringify({ input }),
    result: 'Success. Updated the following files:\nM /ws/src/a.ts',
    status: 'ok',
    meta: { diffs, stopped: false },
  }])
  let view = stripTerminalSequences(await viewport(vt))
  let header = view.split('\n').find(line => line.includes('Apply patch')) ?? ''
  assert.ok(header.includes('Apply patch src/a.ts [ok]'), `apply_patch header missing:\n${view}`)
  assert.ok(header.includes('+1 -1'), `apply_patch header stats missing:\n${view}`)
  assert.ok(view.includes('const newVal = 2;'), `apply_patch diff body missing:\n${view}`)
  assert.ok(!view.includes('/ws/src/a.ts'), `apply_patch leaked an absolute path:\n${view}`)

  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: JSON.stringify({ input }),
    result: 'Patch stopped after 0 of 2 operations.',
    status: 'ok',
    meta: { diffs, stopped: true },
  }])
  view = stripTerminalSequences(await viewport(vt))
  header = view.split('\n').find(line => line.includes('Apply patch')) ?? ''
  assert.ok(header.includes('Apply patch src/a.ts [ok]'), `stopped apply_patch header missing:\n${view}`)
  assert.ok(header.includes('— stopped (partial)'), `stopped folded marker missing:\n${view}`)
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  view = stripTerminalSequences(vt.getViewport().join('\n'))
  assert.ok(view.includes('Stopped — patch partially applied'), `stopped expanded warning missing:\n${view}`)

  const stoppedCall = [
    '*** Begin Patch',
    '*** Add File: /ws/src/new.ts',
    '+created',
    '*** Update File: /ws/src/b.ts',
    '@@',
    '-b',
    '+B',
    '*** End Patch',
  ].join('\n')
  app.setTranscriptDetailExpanded(false)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: JSON.stringify({ input: stoppedCall }),
    result: 'Patch stopped after 1 of 2 operations.\nCompleted:\nA src/new.ts',
    status: 'ok',
    meta: { diffs: [], stopped: true },
  }])
  view = stripTerminalSequences(await viewport(vt))
  header = view.split('\n').find(line => line.includes('Apply patch')) ?? ''
  assert.ok(header.includes('— stopped (partial)'), `stopped no-diff folded marker missing:\n${view}`)
  assert.ok(!view.includes('+1 -1') && !view.includes('+0'), `stopped no-diff card fabricated applied stats:\n${view}`)
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  view = stripTerminalSequences(vt.getViewport().join('\n'))
  assert.ok(view.includes('Stopped — patch partially applied'), `stopped no-diff expanded warning missing:\n${view}`)
  assert.ok(view.includes('Patch stopped after 1 of 2 operations.') && view.includes('A src/new.ts'),
    `stopped no-diff result text missing:\n${view}`)

  const multiInput = [
    '*** Begin Patch',
    '*** Update File: /ws/src/a.ts',
    '@@',
    '-a',
    '+A',
    '*** Update File: /ws/src/b.ts',
    '@@',
    '-b',
    '+B',
    '*** End Patch',
  ].join('\n')
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: JSON.stringify({ input: multiInput }),
    result: 'Success. Updated the following files:\nM /ws/src/a.ts\nM /ws/src/b.ts',
    status: 'ok',
    meta: {
      diffs: [
        { path: '/ws/src/a.ts', oldText: 'a', newText: 'A' },
        { path: '/ws/src/b.ts', oldText: 'b', newText: 'B' },
      ],
      stopped: false,
    },
  }])
  view = stripTerminalSequences(await viewport(vt))
  assert.ok(view.includes('Apply patch src/a.ts (+1) [ok]'), `multi-file header summary missing:\n${view}`)
  const lines = view.split('\n')
  assert.ok(lines.some(line => line.includes('+1 -1 src/a.ts')), `first per-file diff header missing:\n${view}`)
  assert.ok(lines.some(line => line.includes('+1 -1 src/b.ts')), `second per-file diff header missing:\n${view}`)
  assert.ok(!view.includes('/ws/'), `multi-file apply_patch leaked absolute paths:\n${view}`)
  app.stop()
})

test('apply_patch delete-only and error cards never claim unapplied stats', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: createClientToolPresenter(),
    workspaceRoot: '/ws',
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: JSON.stringify({ input: '*** Begin Patch\n*** Delete File: /ws/src/old.ts\n*** End Patch' }),
    result: 'Success. Updated the following files:\nD src/old.ts',
    status: 'ok',
  }])
  let view = stripTerminalSequences(await viewport(vt))
  let header = view.split('\n').find(line => line.includes('Apply patch')) ?? ''
  assert.ok(header.includes('Apply patch src/old.ts [ok]'), `delete-only header missing:\n${view}`)
  assert.ok(header.includes('D src/old.ts'), `delete-only result text missing:\n${view}`)
  assert.ok(!header.includes('+'), `delete-only card fabricated add stats:\n${view}`)

  const errorInput = [
    '*** Begin Patch',
    '*** Update File: /ws/src/a.ts',
    '@@',
    '-OLD_ATTEMPT',
    '+NEW_ATTEMPT',
    '*** End Patch',
  ].join('\n')
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'apply_patch',
    args: JSON.stringify({ input: errorInput }),
    result: 'Error: patch conflict',
    status: 'error',
    meta: { diffs: [{ path: '/ws/src/a.ts', oldText: 'OLD_ATTEMPT', newText: 'NEW_ATTEMPT' }], stopped: false },
  }])
  view = stripTerminalSequences(await viewport(vt))
  header = view.split('\n').find(line => line.includes('Apply patch')) ?? ''
  assert.ok(header.includes('Apply patch src/a.ts [error]'), `error apply_patch header missing:\n${view}`)
  assert.ok(header.includes('Error: patch conflict'), `error apply_patch text missing:\n${view}`)
  assert.ok(view.includes('OLD_ATTEMPT') && view.includes('NEW_ATTEMPT'), `attempted call diff missing:\n${view}`)
  assert.ok(!view.includes('+1 -1'), `error apply_patch fabricated applied stats:\n${view}`)
  app.setTranscriptDetailExpanded(true)
  await vt.waitForRender()
  view = stripTerminalSequences(vt.getViewport().join('\n'))
  assert.ok(view.includes('Apply patch src/a.ts [error]'), `expanded error apply_patch header missing:\n${view}`)
  assert.ok(view.includes('OLD_ATTEMPT') && view.includes('NEW_ATTEMPT'), `expanded attempted call diff missing:\n${view}`)
  assert.ok(!view.includes('+1 -1'), `expanded error apply_patch fabricated applied stats:\n${view}`)
  app.stop()
})

test('tool headers use real titles, subagent identity, and relative document paths', async () => {
  const patchInput = '*** Begin Patch\n*** Update File: /ws/src/a.ts\n@@\n-a\n+b\n*** End Patch'
  assert.deepEqual(toolCardHeader('apply_patch', JSON.stringify({ input: patchInput }), '/ws'), {
    title: 'Apply patch', summary: 'src/a.ts',
  })
  assert.deepEqual(toolCardHeader('apply_patch', JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }), '/ws'), {
    title: 'Apply patch', summary: '',
  })
  assert.deepEqual(toolCardHeader('todo_write', JSON.stringify({ todos: [{ content: 'one', status: 'pending' }] })), {
    title: 'Update todo list', summary: '0/1 done · one',
  })
  assert.deepEqual(toolCardHeader('read_image', JSON.stringify({ file_path: '/ws/img.png' }), '/ws'), {
    title: 'Read image', summary: 'img.png',
  })
  assert.deepEqual(toolCardHeader('document_render', JSON.stringify({ input: '/ws/report.docx' }), '/ws'), {
    title: 'Render document', summary: 'report.docx',
  })
  assert.deepEqual(toolCardHeader('document_convert', JSON.stringify({ input: '/ws/report.docx', format: 'pdf' }), '/ws'), {
    title: 'Convert document', summary: 'report.docx',
  })
  assert.deepEqual(toolCardHeader('document_recalculate', JSON.stringify({ input: '/ws/sheet.xlsx', format: 'xlsx' }), '/ws'), {
    title: 'Recalculate document', summary: 'sheet.xlsx',
  })
  assert.deepEqual(toolCardHeader('session_send_message', JSON.stringify({ session_id: 's1', message: 'hello' })), {
    title: 'Send session message', summary: 's1',
  })
  assert.deepEqual(toolCardHeader('subagent', JSON.stringify({ prompt: 'PROMPT_SECRET', name: 'reviewer', description: 'Audit diff' })), {
    title: 'Subagent', summary: 'reviewer · Audit diff',
  })
  assert.deepEqual(toolCardHeader('subagent_fork', JSON.stringify({ prompt: 'PROMPT_SECRET', name: 'reviewer', description: 'Audit diff' })), {
    title: 'Subagent fork', summary: 'reviewer · Audit diff',
  })
  assert.deepEqual(toolCardHeader('subagent', JSON.stringify({ prompt: 'PROMPT_SECRET', description: 'Audit diff' })), {
    title: 'Subagent', summary: 'Audit diff',
  })
  assert.equal(toolIconSemantic('subagent_fork'), 'subagent')
  assert.deepEqual(toolCardHeader('web_search', JSON.stringify({ queries: ['dsh', 'cards'] })), {
    title: 'Search', summary: 'dsh, cards',
  })

  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'subagent_fork',
    args: JSON.stringify({ prompt: 'PROMPT_SECRET', name: 'reviewer', description: 'Audit diff' }),
    result: 'started subagent reviewer', status: 'ok',
  }])
  const view = stripTerminalSequences(await viewport(vt))
  assert.ok(view.includes('Subagent fork reviewer · Audit diff [ok]'), `subagent_fork card header missing:\n${view}`)
  assert.ok(!view.includes('PROMPT_SECRET'), `subagent prompt leaked into the header:\n${view}`)
  app.stop()
})

test('first-party job, subagent-model and Cordis inspection tools keep explicit card titles', () => {
  assert.deepEqual(toolCardHeader('job_output', JSON.stringify({ job_id: 'j1' })), {
    title: 'Job output', summary: 'j1',
  })
  assert.deepEqual(toolCardHeader('job_list', '{}'), { title: 'List jobs', summary: '' })
  assert.deepEqual(toolCardHeader('job_kill', JSON.stringify({ reason: 'cleanup', job_id: 'j1' })), {
    title: 'Stop job', summary: 'j1',
  })
  assert.deepEqual(toolCardHeader('list_subagent_models', '{}'), { title: 'List subagent models', summary: '' })
  assert.deepEqual(toolCardHeader('list_subagent_models', JSON.stringify({ provider: 'deepseek', model: 'reasoner' })), {
    title: 'List subagent models', summary: 'deepseek · reasoner',
  })
  assert.deepEqual(toolCardHeader('cordis_inspect', '{}'), { title: 'Inspect', summary: '' })
  assert.deepEqual(toolCardHeader('cordis_inspect', JSON.stringify({
    query: { platform: 'host', provider: 'jobs', method: 'list' },
  })), {
    title: 'Inspect', summary: 'host · jobs · list',
  })
  assert.equal(toolIconSemantic('job_output'), 'tool-read')
  assert.equal(toolIconSemantic('job_list'), 'tool-read')
  assert.equal(toolIconSemantic('job_kill'), 'tool-generic')
  assert.equal(toolIconSemantic('list_subagent_models'), 'tool-read')
  assert.equal(toolIconSemantic('cordis_inspect'), 'tool-read')
})

test('prototype-named unknown tools keep safe string titles and Focus lines', async () => {
  for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    const header = toolCardHeader(name, '{}')
    assert.equal(typeof header.title, 'string')
    assert.equal(header.title, 'Tool call')
    assert.equal(header.summary, `${name} · {}`)
    assert.doesNotThrow(() => sanitizedPhysicalLine(header.title))
    assert.doesNotThrow(() => sanitizedPhysicalLine(header.summary))
    assert.equal(focusToolDisplay({ name, args: '{}' }), `${name} {}`)
    assert.doesNotThrow(() => sanitizedPhysicalLine(focusToolDisplay({ name, args: '{}' })))
    assert.deepEqual(toolCardHeader(name, ''), { title: 'Tool call', summary: '' })
    assert.equal(focusToolDisplay({ name, args: '' }), name)
  }

  const { vt, app } = startApp()
  app.setTranscript([{
    kind: 'tool', turn: 0, name: 'toString',
    args: '{}', result: 'ok', status: 'ok',
  }])
  const view = stripTerminalSequences(await viewport(vt))
  assert.ok(view.includes('Tool call'), `the prototype-named card must still render safely:\n${view}`)
})

test('subagentModelDisplay extracts model/provider from subagent-family calls only', () => {
  // subagent_route top-level shape: both parts present.
  assert.equal(
    subagentModelDisplay('subagent_route', JSON.stringify({ description: 'x', prompt: 'y', provider: 'ollama', model: 'deepseek-v4' })),
    'deepseek-v4 · ollama',
  )
  // Either part alone renders alone.
  assert.equal(subagentModelDisplay('subagent_router', JSON.stringify({ model: 'm1' })), 'm1')
  assert.equal(subagentModelDisplay('subagent_route', JSON.stringify({ provider: 'p1' })), 'p1')
  // agentOptions shape (compat with other dispatchers).
  assert.equal(subagentModelDisplay('subagent_fork', JSON.stringify({ agentOptions: { provider: 'p', model: 'm' } })), 'm · p')
  // No override in the args → undefined (the official subagent tool's model
  // lives in deployment config and never renders).
  assert.equal(subagentModelDisplay('subagent', JSON.stringify({ description: 'a', prompt: 'b' })), undefined)
  assert.equal(subagentModelDisplay('subagent_route', JSON.stringify({ description: 'a', prompt: 'b' })), undefined)
  // Unknown names / malformed / non-object args → undefined (compat: zero
  // rendering change for every other tool).
  assert.equal(subagentModelDisplay('bash', JSON.stringify({ model: 'x' })), undefined)
  assert.equal(subagentModelDisplay('workflow', JSON.stringify({ model: 'x' })), undefined)
  assert.equal(subagentModelDisplay('subagent_route', 'not-json'), undefined)
  assert.equal(subagentModelDisplay('subagent_route', ''), undefined)
  assert.equal(subagentModelDisplay('subagent_route', '[]'), undefined)
  assert.equal(subagentModelDisplay('subagent_route', 'null'), undefined)
})

test('genericRawInputLines structures todo/session/terminal payloads', () => {
  assert.deepEqual(genericRawInputLines('todo_write', {
    todos: [
      { content: 'a', status: 'in_progress' },
      { content: 'b', status: 'completed' },
    ],
  }), ['● a', '✓ b'])
  // The real todo_write presenter ships the todos ARRAY itself
  // (presentCall: rawInput: args.todos), not a wrapped object.
  assert.deepEqual(genericRawInputLines('todo_write', [
    { content: 'a', status: 'in_progress' },
    { content: 'b', status: 'completed' },
  ]), ['● a', '✓ b'])
  assert.deepEqual(genericRawInputLines('session_event_read', { seq: 7, session_id: 's1' }), ['s1 · seq 7'])
  assert.deepEqual(genericRawInputLines('terminal_send', { sessionId: 'main', text: 'go' }), ['session main: go'])
  assert.deepEqual(genericRawInputLines('unknown_tool', { a: 1 }), ['{', '  "a": 1', '}'])
  assert.deepEqual(genericRawInputLines('skill', 'my-skill'), ['my-skill'])
})

test('foldedCallPreview pure helper derives todo/web/skill previews', () => {
  assert.equal(foldedCallPreview('todo_write', JSON.stringify({ todos: [
    { content: 'one', status: 'completed' },
    { content: 'two', status: 'pending' },
  ] })), ' — 1/2 done · two')
  assert.equal(foldedCallPreview('web_search', '{"query":"dsh"}'), ' — dsh')
  assert.equal(foldedCallPreview('web_search', JSON.stringify({ queries: ['dsh', 'cards'] })), ' — dsh, cards')
  assert.equal(foldedCallPreview('web_fetch', '{"url":"https://e.com"}'), ' — https://e.com')
  assert.equal(foldedCallPreview('skill', '{"name":"reclaim"}'), ' — reclaim')
  assert.equal(foldedCallPreview('bash', '{"command":"ls"}'), '')
})

test('resultTextLines flattens blocks with the Web resultText semantics', () => {
  assert.deepEqual(resultTextLines([{ type: 'text', text: 'one\ntwo' }]), ['one', 'two'])
  assert.deepEqual(resultTextLines([{ type: 'reasoning', text: 'think' }]), ['{\n  "type": "reasoning",\n  "text": "think"\n}'])
  assert.deepEqual(resultTextLines([], { name: 'Error', code: 'E_BAD' }), ['Error: E_BAD'])
  assert.deepEqual(resultTextLines([]), [])
})

// ── The transcript right gutter (transcript right-gutter width contract) ───────────────

test('transcriptContentWidth reserves the right gutter and never goes negative', () => {
  assert.equal(TRANSCRIPT_RIGHT_GUTTER, 2)
  // The plan §7 table: a 1-3 cell terminal still yields 1 cell.
  const cases: Array<[number, number]> = [
    [1, 1], [2, 1], [3, 1], [4, 2], [8, 6], [80, 78], [120, 118],
  ]
  for (const [terminal, expected] of cases) {
    assert.equal(transcriptContentWidth(terminal), expected, `width ${terminal} must yield ${expected}`)
  }
})

test('TranscriptGutterComponent renders the child at the content width and is NON-OWNING', () => {
  const observed: number[] = []
  let invalidated = 0
  let disposed = 0
  const child = {
    invalidate: () => { invalidated += 1 },
    dispose: () => { disposed += 1 },
    render: (width: number): string[] => {
      observed.push(width)
      return ['x']
    },
  }
  const wrapped = new TranscriptGutterComponent(child)
  assert.deepEqual(wrapped.render(80), ['x'])
  assert.deepEqual(observed, [78], 'the wrapper must render the child at width minus the gutter')
  assert.deepEqual(wrapped.render(3), ['x'])
  assert.deepEqual(observed, [78, 1], 'a tiny terminal must still yield a 1-cell content width')
  assert.equal(wrapped.wantsKeyRelease, undefined)
  wrapped.invalidate()
  assert.equal(invalidated, 1, 'invalidate() must forward to the child (non-destructive)')
  // The ownership contract: the wrapper is a NON-OWNING projection — a
  // messagesView.clear() (every rebuildMessages) calls dispose() on the
  // wrapper, which must NOT dispose the CACHED child the cache reuses
  // right after (an ImageThumbnail would drop its loader subscription).
  wrapped.dispose()
  assert.equal(disposed, 0, 'dispose() must NOT forward: the component caches own the child lifecycle')
})

test('assistant long text wraps inside the transcript gutter (40 cols → 38)', async () => {
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscript([{ kind: 'assistant', turn: 0, text: 'x'.repeat(60) }])
  await vt.waitForRender()
  const lines = vt.getViewport()
  const assistant = lines.findIndex(line => line.includes('x'))
  assert.ok(assistant >= 0, `assistant rows missing:\n${lines.join('\n')}`)
  // The whale bullet (4 cells) + the wrapped inner: the FIRST row fills
  // exactly the transcript content width — wrapping happened at 38, not
  // at the 40-col terminal edge.
  assert.equal(visibleWidth(lines[assistant]!), transcriptContentWidth(40),
    `the first row must fill exactly the 38-col content width:\n${lines[assistant]}`)
  for (const line of lines.slice(assistant, assistant + 2)) {
    assert.ok(visibleWidth(line) <= transcriptContentWidth(40),
      `an assistant row exceeds the 38-col content width: ${JSON.stringify(line)}`)
  }
  // Continuation rows indent under the bullet (never repeat it).
  assert.ok(!lines[assistant + 1]!.includes('🐋'), `continuation must not repeat the bullet:\n${lines[assistant + 1]}`)
  app.stop()
})

test('the user bubble background ends at the transcript content width, not the terminal edge', async () => {
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.applyTheme('dark')
  app.start()

  startedApps.add(app)
  app.setTranscript([{ kind: 'user', turn: 0, text: 'y'.repeat(60) }])
  await vt.waitForRender()
  const lines = vt.getViewport()
  const user = lines.findIndex(line => line.includes('❯'))
  assert.ok(user >= 0, `user row missing:\n${lines.join('\n')}`)
  // The bubble covers the content width (38 at 40 cols): marker, body and
  // the padded tail all carry roleUserBg; the LAST TWO cells stay the TUI
  // background — the bubble ends at the gutter, like every other block.
  assert.equal(vt.getCellBgRgb(user, 0), 0x2c2c2f, `bubble must start at column 0:\n${lines.join('\n')}`)
  assert.equal(vt.getCellBgRgb(user, transcriptContentWidth(40) - 1), 0x2c2c2f,
    `bubble must cover the last content cell (col ${transcriptContentWidth(40) - 1}):\n${lines.join('\n')}`)
  assert.equal(vt.getCellBgRgb(user, transcriptContentWidth(40)), undefined,
    `the gutter cell (col ${transcriptContentWidth(40)}) must NOT carry the bubble:\n${lines.join('\n')}`)
  assert.equal(vt.getCellBgRgb(user, 39), undefined,
    `the terminal-edge cell must NOT carry the bubble:\n${lines.join('\n')}`)
  // The content still wraps INSIDE the content width (inner = 38 - marker).
  for (const line of lines.slice(user, user + 2)) {
    assert.ok(visibleWidth(line) <= transcriptContentWidth(40),
      `a bubble row exceeds the 38-col content width: ${JSON.stringify(line)}`)
  }
  app.stop()
})

test('assistant markdown with CJK, emoji and inline code stays inside the gutter', async () => {
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscript([{
    kind: 'assistant', turn: 0,
    text: '这是一段非常长的中文内容用来验证窄终端换行必须发生在内容宽度内部 🎉 同时还有一段 `inline code` 片段需要保持完整',
  }])
  await vt.waitForRender()
  const lines = vt.getViewport()
  const joined = lines.join('\n')
  assert.ok(joined.includes('🎉'), `the emoji must survive intact:\n${joined}`)
  assert.ok(joined.includes('inline code'), `the inline code must survive intact:\n${joined}`)
  for (const line of lines) {
    if (line.includes('中文') || line.includes('inline')) {
      assert.ok(visibleWidth(line) <= transcriptContentWidth(40),
        `a markdown row exceeds the 38-col content width: ${JSON.stringify(line)}`)
    }
  }
  app.stop()
})

test('folded tool / system / compaction rows respect the transcript gutter', async () => {
  const vt = new VirtualTerminal(40, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscript([
    { kind: 'tool', turn: 0, name: 'bash', args: JSON.stringify({ command: `echo ${'x'.repeat(80)}` }), result: 'y'.repeat(120), status: 'ok' },
    { kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell', args: `echo ${'z'.repeat(80)}`, result: 'w'.repeat(200), status: 'ok' },
    { kind: 'system', turn: 0, label: 'workspace-instructions', summary: 's'.repeat(60), text: 'body' },
    { kind: 'compaction', turn: 0, items: 40, tokens: 12345, text: 'summary body' },
  ])
  await vt.waitForRender()
  const lines = vt.getViewport()
  // The editor border (a full-width rule) is chrome, not a transcript
  // row: only check the rows above it.
  const border = lines.findIndex(line => /^[─═]+$/.test(line.trim()))
  const rows = lines.slice(0, border === -1 ? lines.length : border)
    // The welcome card is surface chrome, not a transcript block: the compact
    // shell card keeps the frame short enough that it can stay in view here.
    .filter(line => line.trim() !== '' && !line.includes('dsh-pi-tui'))
  for (const line of rows) {
    assert.ok(visibleWidth(line) <= transcriptContentWidth(40),
      `a folded card row exceeds the 38-col content width: ${JSON.stringify(line)}`)
  }
  // The folded command row must still show its prompt + a truncated command.
  assert.ok(rows.some(line => line.includes('$ ')), `command row missing:\n${lines.join('\n')}`)
  app.stop()
})

test('apply_patch and subagent card rows stay within the transcript gutter at 80 and 44 columns', async () => {
  const input = [
    '*** Begin Patch',
    '*** Update File: /ws/src/a-long-file-name.ts',
    '@@',
    '-old line',
    '+new line',
    '*** End Patch',
  ].join('\n')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    present: createClientToolPresenter(),
    workspaceRoot: '/ws',
  })
  app.start()
  startedApps.add(app)
  app.setTranscript([
    {
      kind: 'tool', turn: 0, name: 'apply_patch',
      args: JSON.stringify({ input }),
      result: 'stopped text',
      status: 'ok',
      meta: { stopped: true, diffs: [{ path: '/ws/src/a-long-file-name.ts', oldText: 'old line', newText: 'new line' }] },
    },
    {
      kind: 'tool', turn: 1, name: 'subagent',
      args: JSON.stringify({ name: 'reviewer-with-a-very-long-name', description: 'A very long delegated task description for the narrow layout' }),
      result: 'started subagent reviewer-with-a-very-long-name',
      status: 'ok',
    },
  ])
  for (const width of [80, 44]) {
    if (width !== 80) {
      vt.resize(width, 24)
      await vt.waitForRender()
    }
    for (const expanded of [false, true]) {
      app.setTranscriptDetailExpanded(expanded)
      await vt.waitForRender()
      const lines = vt.getViewport()
      const border = lines.findIndex(line => /^[─═]+$/.test(line.trim()))
      const rows = lines.slice(0, border === -1 ? lines.length : border)
        .filter(line => line.trim() !== '' && !line.includes('dsh-pi-tui'))
      for (const line of rows) {
        assert.ok(
          visibleWidth(line) <= transcriptContentWidth(width),
          `${width} cols (expanded=${expanded}): row exceeds content width: ${JSON.stringify(line)}`,
        )
      }
    }
  }
  app.stop()
})

test('a terminal resize re-bakes the folded rows at the new content width (never wrap)', async () => {
  // The width cache identity (review round 1, P1): folded rows truncate at
  // BUILD time to the transcript content width. A 100 → 20 resize must
  // rebuild them at the new width — a stale 98-col bake would wrap at the
  // 18-col paint width and turn one folded row into several.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()

  startedApps.add(app)
  app.setTranscript([
    { kind: 'system', turn: 0, label: 'workspace-instructions', summary: 's'.repeat(80), text: 'body' },
    { kind: 'tool', turn: 0, name: 'bash', args: JSON.stringify({ command: `echo ${'x'.repeat(80)}` }), result: 'y'.repeat(80), status: 'ok' },
  ])
  await vt.waitForRender()
  // Baseline at 100: the system fold is ONE row directly above the tool
  // card (one blank spacer row between the blocks). Locate by the 📎
  // marker — the label truncates at narrow widths ('Context injec…').
  let lines = vt.getViewport()
  let sysIdx = lines.findIndex(line => line.includes('📎'))
  let toolIdx = lines.findIndex(line => line.includes('🖥️'))
  assert.ok(sysIdx >= 0 && toolIdx > sysIdx, `folded rows missing at 100:\n${lines.join('\n')}`)
  assert.equal(toolIdx - sysIdx, 2, `precondition: the system fold is ONE row at 100:\n${lines.join('\n')}`)
  vt.resize(20, 24)
  await vt.waitForRender()
  lines = vt.getViewport()
  sysIdx = lines.findIndex(line => line.includes('📎'))
  toolIdx = lines.findIndex(line => line.includes('🖥️'))
  assert.ok(sysIdx >= 0 && toolIdx > sysIdx, `folded rows missing after resize:\n${lines.join('\n')}`)
  assert.equal(toolIdx - sysIdx, 2,
    `the system fold must stay ONE row after the resize (a stale 100-col bake would wrap):\n${lines.join('\n')}`)
  assert.ok(visibleWidth(lines[sysIdx]!) <= transcriptContentWidth(20),
    `the re-baked fold must fit the 18-col content width: ${JSON.stringify(lines[sysIdx])}`)
  app.stop()
})

test('assistant bullet, thinking and compaction follow the symbols palette', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { iconStyle: 'symbols' })
  app.start()

  startedApps.add(app)
  app.setTranscript([
    { kind: 'assistant', turn: 0, text: 'para one\n\npara two' },
    { kind: 'thinking', turn: 0, text: 'reasoning preview line' },
    { kind: 'compaction', turn: 0, text: 'summary', items: 3, tokens: 100 },
  ])
  const view = await viewport(vt)
  assert.ok(view.includes('∙  para one'), `symbols bullet missing:\n${view}`)
  assert.ok(view.includes('∿ Thinking'), `symbols thinking title missing:\n${view}`)
  assert.ok(view.includes('↧ Context compacted'), `symbols compaction title missing:\n${view}`)
  // The header brand whale stays by design; the content-area glyphs must all be symbols.
  assert.ok(!view.includes('🌊') && !view.includes('🗜') && !view.includes('🐋  para'), `emoji glyphs leaked into symbols:\n${view}`)
})

test('minimal keeps the bullet and semantic queue marker; thinking/compaction titles go bare', async () => {
  const vt = new VirtualTerminal(100, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { iconStyle: 'minimal' })
  app.start()

  startedApps.add(app)
  app.setTranscript([
    { kind: 'assistant', turn: 0, text: 'para one' },
    { kind: 'thinking', turn: 0, text: 'reasoning preview line' },
    { kind: 'compaction', turn: 0, text: 'summary', items: 3, tokens: 2 },
  ])
  app.setQueueItems([{ id: 'j-1', text: 'job done: exit 0', mode: 'steer' }])
  const view = await viewport(vt)
  const lines = view.split('\n').map(stripTerminalSequences)
  assert.ok(lines.some(line => line.startsWith('∙  para one')), `the bullet must survive minimal:\n${view}`)
  assert.ok(lines.some(line => line.startsWith('Thinking')), `thinking title must go bare (no leading space):\n${view}`)
  assert.ok(lines.some(line => line.startsWith('Context compacted')), `compaction title must go bare:\n${view}`)
  assert.ok(view.includes('❯ job done: exit 0'), `the semantic queue marker must survive minimal:\n${view}`)
})

// ── untrusted terminal output hardening: the transcript wire contract ──────

/** One hostile payload covering every control family the projection drops. */
const HOSTILE_PAYLOAD =
  'safe-start'
  + '\u001b]52;c;YXR0YWNr\u0007' // OSC 52 clipboard
  + '\u001b]0;hijacked-title\u001b\\' // OSC 0 title (ST-terminated)
  + '\u001b[2J\u001b[H' // clear + home
  + '\u001b[?1049h' // alternate screen
  + '\u001b[?1000h' // mouse mode
  + '\u001bPbad\u001b\\' // device control string
  + '\u009b2J' // raw 8-bit C1 CSI
  + '\u001b[38;2;999;1;1m' // malformed SGR (dropped whole)
  + 'needle-text'
  + '\rprogress'
  + '\tend'

const RAW_HAZARDS = ['YXR0YWNr', 'hijacked-title', '\u001bPbad', '\u001b[38;2;999;1;1m', '\u009b']

test('untrusted transcript text never carries its own terminal controls to the wire', async () => {
  for (const preset of ['full', 'compact', 'focus'] as const) {
    const { vt, app, writes } = startAppWithWrites()
    app.setDisplayPreset(preset)
    const user: TranscriptMessage = { kind: 'user', turn: 0, text: HOSTILE_PAYLOAD }
    const assistant: TranscriptMessage = { kind: 'assistant', turn: 0, text: HOSTILE_PAYLOAD }
    const thinking: TranscriptMessage = { kind: 'thinking', turn: 0, text: HOSTILE_PAYLOAD }
    const system: TranscriptMessage = {
      kind: 'system', turn: 0, text: HOSTILE_PAYLOAD, label: HOSTILE_PAYLOAD, summary: HOSTILE_PAYLOAD, context: true,
    }
    const command: TranscriptMessage = {
      kind: 'command',
      commandId: CommandId('cmd-hostile'),
      seq: SessionSeq(1),
      time: 1,
      name: HOSTILE_PAYLOAD,
      args: HOSTILE_PAYLOAD,
      outcome: { kind: 'success', text: HOSTILE_PAYLOAD },
    }
    const tool: TranscriptMessage = {
      kind: 'tool', turn: 0, name: 'bash', args: '{"command":"echo hi"}', result: HOSTILE_PAYLOAD, status: 'ok',
    }
    app.setTranscript([user, assistant, thinking, system, command, tool])
    const view = await viewport(vt)
    const stream = writes.join('')
    for (const hazard of RAW_HAZARDS) {
      assert.ok(!stream.includes(hazard),
        `${preset}: hostile bytes reached the terminal stream: ${JSON.stringify(hazard)}`)
    }
    assert.match(view, /safe-start/, `${preset}: the payload's readable text survives:\n${view}`)
    // The source objects stay byte-exact (one display projection, no mutation).
    assert.equal(user.text, HOSTILE_PAYLOAD, `${preset}: the user source text is untouched`)
    assert.equal(command.outcome?.text, HOSTILE_PAYLOAD, `${preset}: the command outcome is untouched`)
    assert.equal(tool.result, HOSTILE_PAYLOAD, `${preset}: the tool result is untouched`)
    // stop() does not release the process's single-live-TUI slot; dispose does.
    startedApps.delete(app)
    app.dispose()
  }
})

test('a bash tool result keeps whitelisted log SGR at the TTY', async () => {
  const { vt, app, writes } = startAppWithWrites()
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'bash', args: '{"command":"printf"}',
    result: 'plain \u001b[38;5;196mred\u001b[0m tail', status: 'ok',
  }
  app.setTranscript([tool])
  await viewport(vt)
  const stream = writes.join('')
  assert.ok(stream.includes('\u001b[38;5;196m'), 'the whitelisted 256-color SGR reaches the TTY')
  assert.equal(tool.result, 'plain \u001b[38;5;196mred\u001b[0m tail', 'the raw result is preserved')
  app.stop()
})

test('hostile attachment, deliverable and ambient-cluster text never reaches the wire raw', async () => {
  const { vt, app, writes } = startAppWithWrites()
  const hostile = 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jname'
  const user = {
    kind: 'user', turn: 0, text: 'prompt',
    content: [{ type: 'file', attachment: { id: 'a1', name: hostile, bytes: 12 } }],
  } as unknown as TranscriptMessage
  const assistant = {
    kind: 'assistant', turn: 0, text: 'done',
    deliverables: [{ path: hostile, description: hostile }],
  } as unknown as TranscriptMessage
  const ambient = (text: string): TranscriptMessage => ({
    kind: 'system', turn: 0, text, context: true,
    label: hostile, summary: hostile,
    source: { kind: 'context', form: 'instructions' },
  }) as unknown as TranscriptMessage
  app.setTranscript([user, assistant, ambient('first'), ambient('second')])
  const view = await viewport(vt)
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'), 'no OSC 52 payload from an attachment/deliverable/cluster reaches the stream')
  assert.ok(!stream.includes('\u009b'), 'no raw C1 byte reaches the stream')
  assert.ok(!view.includes('YXR0YWNr'), `the painted frame carries no payload:\n${view}`)
  assert.match(view, /evilname/, 'the hostile names remain readable after removing controls')
  app.stop()
})

test('an unknown user content block fallback never reaches the wire raw', async () => {
  const { vt, app, writes } = startAppWithWrites()
  // JSON.stringify escapes ESC (< U+0020) but leaves C1 characters literal, so
  // the unknown-block fallback is the path where a raw C1 byte can survive.
  const hostile = 'evil\u009b2J\u009d0;PWNED\u0007name'
  const user = {
    kind: 'user', turn: 0, text: 'prompt',
    content: [
      { type: 'text', text: 'ok' },
      { type: 'future-test-block', payload: { value: hostile } },
    ],
  } as unknown as TranscriptMessage
  app.setTranscript([user])
  const view = await viewport(vt)
  const stream = writes.join('')
  assert.ok(!stream.includes('\u009b'), 'no raw C1 CSI from an unknown block reaches the terminal stream')
  assert.ok(!stream.includes('\u009d'), 'no raw C1 OSC from an unknown block reaches the terminal stream')
  assert.match(view, /evil/, `the readable unknown-block text survives:\n${view}`)
  app.stop()
})

test('a diff-shaped terminal result keeps its whitelisted log SGR', async () => {
  const { vt, app, writes } = startAppWithWrites()
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'bash', args: '{"command":"git diff"}',
    result: 'head\n@@ -1 +1 @@\n\u001b[38;5;196mred line\u001b[0m', status: 'ok',
  }
  app.setTranscript([tool])
  ;(app as unknown as { toggleMessageExpanded: (m: TranscriptMessage) => void }).toggleMessageExpanded(tool)
  await viewport(vt)
  assert.ok(writes.join('').includes('\u001b[38;5;196m'),
    'the whitelisted SGR survives a diff-shaped terminal result instead of being re-projected as plain text')
  app.stop()
})

test('a real Session fold carries hostile text to a safe transcript paint', async () => {
  const hostile = 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jname'
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 0 } } as SessionEvent,
    { type: 'step/start', seq: 1, time: 2, data: { turn: 0, step: 0 } } as SessionEvent,
    {
      type: 'user/message', seq: 2, time: 3,
      data: { id: 'u-hostile', role: 'user', content: [{ type: 'text', text: hostile }], source: { kind: 'user' } },
    } as unknown as SessionEvent,
  ])
  folder.applyLiveInput({
    kind: 'chunk', sessionId: 'test', attemptId: 'attempt', turn: 0, step: 0, time: 4,
    chunk: { type: 'text-delta', index: 0, text: hostile },
  })
  const messages = folder.messages()
  assert.ok(messages.length > 0, 'the fold materialized the hostile rows')

  const { vt, app, writes } = startAppWithWrites()
  app.setTranscript(messages)
  const view = await viewport(vt)
  const stream = writes.join('')
  assert.ok(!stream.includes('YXR0YWNr'), 'no OSC 52 payload reaches the TTY from a real fold')
  assert.ok(!stream.includes('\u009b'), 'no raw C1 byte reaches the TTY from a real fold')
  assert.match(view, /evil/, `the readable text survives:\n${view}`)
  const user = messages.find(message => message.kind === 'user')
  assert.ok(user, 'the official user event materialized')
  assert.equal(user.text, hostile, 'the canonical transcript text is untouched')
  app.stop()
})

test('a hostile command/tool identity is folded onto ONE header row in every preset', async () => {
  // The command title/args, the tool card header and the Activity/Focus stat
  // tails are SINGLE-row compositions (truncateToWidth + search-region
  // columns + the width-degradation ladder). An embedded LF/TAB/CR must be
  // folded before those rows are built, never left to the Text layout.
  const hostileCommand = 'Evil\nCommand\tTabbed'
  const hostileTool = 'Evil\r\nTool\tTabbed'
  for (const preset of ['full', 'compact', 'focus'] as const) {
    const { vt, app } = startAppWithWrites()
    app.setDisplayPreset(preset)
    const command: TranscriptMessage = {
      kind: 'command',
      commandId: CommandId('cmd-single-row'),
      seq: SessionSeq(1),
      time: 1,
      name: hostileCommand,
      args: '',
      outcome: null,
    }
    const tool: TranscriptMessage = {
      kind: 'tool', turn: 0, name: hostileTool, args: '{"x":"y"}', result: '', status: 'running',
    }
    app.setTranscript([command, tool])
    const view = await viewport(vt)
    const lines = view.split('\n').map(stripTerminalSequences)
    assert.ok(lines.some(line => line.includes('/Evil Command   Tabbed')),
      `${preset}: the command name/args share one head row:\n${view}`)
    if (preset === 'full') {
      assert.ok(lines.some(line => line.includes('Evil Tool   Tabbed · y')),
        `${preset}: the tool name/summary share one head row:\n${view}`)
    } else if (preset === 'compact') {
      // Compact folds the tool row into the Activity header stat tail: the
      // raw subtype name must not break that single header row. (Focus
      // renders no Work span for this bare fixture; its header tail is the
      // same projected parts list, covered by the Activity assertion.)
      assert.ok(lines.some(line => line.includes('Evil Tool   Tabbed ×1')),
        `${preset}: the action stat tail stays on its header row:\n${view}`)
      assert.ok(!lines.some(line => line.trim().startsWith('Tool   Tabbed ×1')),
        `${preset}: no orphan wrapped stat row leaked out of the header:\n${view}`)
    }
    assert.equal(command.name, hostileCommand, `${preset}: the command source name is untouched`)
    assert.equal(tool.name, hostileTool, `${preset}: the tool source name is untouched`)
    app.dispose()
  }
})

test('a folded bash preview keeps the app-owned log reset when the style crosses the preview cut', async () => {
  const { vt, app, writes } = startAppWithWrites()
  // The whitelisted style starts on line 1; the ONLY reset sits at the end of
  // line 4, i.e. past the folded preview's 3-line cut. Projecting the full log
  // first would put the app-owned reset after the cut and let bold/background
  // bleed into the next physical row.
  const raw = '\u001b[1mfirst\nsecond\nthird\nfourth\u001b[0m'
  // The real Ctrl+O master OFF state folds every process card (the production
  // `renderToolCard` folded-preview path under test).
  app.setTranscriptDetailExpanded(false)
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'bash', args: '{"command":"printf"}', result: raw, status: 'ok',
  }
  app.setTranscript([tool])
  await viewport(vt)
  const stream = writes.join('')
  const marker = stream.indexOf('first second third')
  assert.ok(marker >= 0, `the folded preview was painted:\n${stream.slice(-3000)}`)
  // Take the WHOLE physical row around the marker, including the style that
  // opens before its first visible character.
  const rowStart = Math.max(0, stream.lastIndexOf('\n', marker) + 1)
  const rowEnd = stream.indexOf('\n', marker)
  const painted = stream.slice(rowStart, rowEnd === -1 ? undefined : rowEnd)
  assert.ok(painted.includes('\u001b[1m'), 'the whitelisted style survives the folded preview')
  // The frame itself ends in an app-owned reset; the contract under test is the
  // reset that CLOSES the external style immediately after its last preview
  // character (a trailing frame reset would mask a leak).
  assert.ok(painted.includes('third…\u001b[0m'),
    `the app-owned reset immediately follows the styled preview (and its dropped-record marker):\n${JSON.stringify(painted)}`)
  assert.equal(tool.result, raw, 'the raw result is untouched')
  app.stop()
})

test('a CR-progress folded preview measures the LOG-PROJECTED records, not raw zero-width CRs', async () => {
  const { vt, app, writes } = startAppWithWrites()
  app.setTranscriptDetailExpanded(false)
  // 61 x-records separated by lone CRs: raw width counts each CR as 0 columns,
  // so measuring BEFORE the log projection misses the 60 spaces the policy
  // introduces and the folded row would widen past its budget.
  const raw = `${'x\r'.repeat(60)}x`
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'bash', args: '{"command":"printf"}', result: raw, status: 'ok',
  }
  app.setTranscript([tool])
  const view = await viewport(vt)
  const stream = writes.join('')
  const marker = stream.indexOf('— x x x')
  assert.ok(marker >= 0, `the folded preview was painted:\n${stream.slice(-2000)}`)
  const rowStart = Math.max(0, stream.lastIndexOf('\n', marker) + 1)
  const rowEnd = stream.indexOf('\n', marker)
  const row = stripTerminalSequences(stream.slice(rowStart, rowEnd === -1 ? undefined : rowEnd)).trimEnd()
  assert.ok(row.endsWith('— x x x…'),
    `the folded preview shows the first three SAFE records AND the dropped-record marker on ONE bounded row: ${JSON.stringify(row)}`)
  assert.ok(visibleWidth(row) <= 100, `the folded row stays inside the terminal width: ${JSON.stringify(row)}`)
  assert.equal(tool.result, raw, 'the raw result is untouched')
  app.stop()
})

test('a folded preview marks records dropped by COUNT, not only by width', async () => {
  const { vt, app } = startAppWithWrites()
  app.setTranscriptDetailExpanded(false)
  const four: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'generic_tool', args: '{"x":"y"}', result: 'one\ntwo\nthree\nfour', status: 'ok',
  }
  const exactly: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'generic_tool', args: '{"x":"z"}', result: 'alpha\nbeta\ngamma', status: 'ok',
  }
  // The common shell shape: the third record is followed by a trailing LF. It
  // TERMINATES the record; it is not a hidden fourth record.
  const trailingLf: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'generic_tool', args: '{"x":"lf"}', result: 'eins\nzwei\ndrei\n', status: 'ok',
  }
  // Symmetric style tail: the only content after the final LF is a reset.
  const trailingReset: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'generic_tool', args: '{"x":"sgr"}', result: 'red\nblue\ngreen\n\u001b[0m', status: 'ok',
  }
  app.setTranscript([four, exactly, trailingLf, trailingReset])
  const view = await viewport(vt)
  const lines = view.split('\n').map(line => stripTerminalSequences(line).trimEnd())
  assert.ok(lines.some(line => line.endsWith('— one two three…')),
    `a dropped fourth record must be marked: \n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.includes('four')), 'the dropped record must not leak into the row')
  assert.ok(lines.some(line => line.endsWith('— alpha beta gamma')),
    `exactly the preview's record budget needs no marker: \n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.endsWith('— alpha beta gamma…')), 'exactly three records is not a truncation')
  assert.ok(lines.some(line => line.endsWith('— eins zwei drei')),
    `a trailing LF terminates the third record; it is not a hidden fourth:\n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.endsWith('— eins zwei drei…')), 'the trailing LF itself must not add a marker')
  assert.ok(lines.some(line => line.endsWith('— red blue green')),
    `an SGR-only tail after the final LF is not a hidden record:\n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.endsWith('— red blue green…')), 'the style-only tail must not add a marker')
  app.stop()
})

test('a width-clipped ANSI/CJK folded preview keeps exactly ONE hidden-content marker and its reset', async () => {
  const { vt, app, writes } = startAppWithWrites(200, 24)
  app.setTranscriptDetailExpanded(false)
  const raw = `\u001b[1m${'界'.repeat(70)}\u001b[0m\nsecond\nthird\nfourth`
  const tool: TranscriptMessage = {
    kind: 'tool', turn: 0, name: 'bash', args: '{"command":"printf"}', result: raw, status: 'ok',
  }
  app.setTranscript([tool])
  await viewport(vt)
  const stream = writes.join('')
  const marker = stream.indexOf('界')
  assert.ok(marker >= 0, `the folded CJK preview was painted:\n${stream.slice(-2000)}`)
  const rowStart = Math.max(0, stream.lastIndexOf('\n', marker) + 1)
  const rowEnd = stream.indexOf('\n', marker)
  const rawRow = stream.slice(rowStart, rowEnd === -1 ? undefined : rowEnd)
  const plainRow = stripTerminalSequences(rawRow).trimEnd()
  assert.ok(plainRow.endsWith('…'), `a width-clipped preview ends in the hidden-content marker:\n${JSON.stringify(plainRow)}`)
  assert.equal((plainRow.match(/…/g) ?? []).length, 1,
    `the count and width markers are never doubled:\n${JSON.stringify(plainRow)}`)
  assert.ok(visibleWidth(plainRow) <= 200, `the row stays inside the terminal width:\n${JSON.stringify(plainRow)}`)
  assert.ok(rawRow.includes('\u001b[1m'), 'the whitelisted style survives the clip')
  assert.ok(rawRow.includes('\u001b[0m'), 'the app-owned reset closes the clipped style')
  assert.ok(!plainRow.includes('second'), 'the records past the width cut are not painted')
  assert.equal(tool.result, raw, 'the raw result is untouched')
  app.stop()
})

test('a bare URL stops before a balanced full-width parenthetical at the assistant transcript sink', async () => {
  // Hyperlinks are a terminal CAPABILITY: the headless sink emits OSC 8 only
  // when the capability is declared, so pin it for this production-shaped case.
  setCapabilities({ images: null, trueColor: true, hyperlinks: true })
  try {
    const { vt, app, writes } = startAppWithWrites(100)
    const source = '见 https://example.com/issues/521（说明） 的说明'
    const message: TranscriptMessage = { kind: 'assistant', turn: 0, text: source }
    app.setTranscript([message])
    await vt.waitForRender()

    const stream = writes.join('')
    assert.ok(stream.includes('\u001b]8;;https://example.com/issues/521\u001b\\'),
      'the OSC 8 target stops before the full-width parenthesis')
    assert.ok(!/\u001b\]8;;[^\u001b]*（/.test(stream), 'no hyperlink target contains CJK punctuation')
    const painted = vt.getViewport().join('')
    assert.ok(painted.includes('（说明）'), 'the following parenthetical stays visible and unlinked')
    assert.equal(message.text, source, 'the display projection never rewrites the raw transcript text')
    app.stop()
  } finally {
    resetCapabilitiesCache()
  }
})

/** A structural compaction event (dsh-compaction is not a peer). */
function compactionEvent(
  type: 'compaction/start' | 'compaction/summary' | 'compaction/end',
  data: Record<string, unknown>,
): never {
  return { type, seq: 1, time: 1, data } as never
}

test('the transcript folds compaction/start + summary + end into one card', () => {
  const folder = new TranscriptFolder()
  folder.apply([compactionEvent('compaction/start', { compactionId: 'c1', turn: null })])
  let messages = folder.messages()
  assert.equal(messages.length, 1)
  const running = messages[0]!
  assert.equal(running.kind, 'compaction')
  assert.ok(running.kind === 'compaction')
  assert.equal(running.running, true, 'the card starts in-progress')

  folder.apply([compactionEvent('compaction/summary', {
    compactionId: 'c1',
    summary: [{ type: 'text', text: 'the summary body' }],
    shadowedSeqs: [1, 2, 3],
    shadowedTokenCount: 4200,
  })])
  messages = folder.messages()
  const filled = messages[0]!
  assert.equal(filled.kind, 'compaction')
  assert.ok(filled.kind === 'compaction')
  assert.equal(filled.text, 'the summary body')
  assert.equal(filled.items, 3)
  assert.equal(filled.tokens, 4200)

  folder.apply([compactionEvent('compaction/end', { compactionId: 'c1', turn: null })])
  messages = folder.messages()
  const settled = messages[0]!
  assert.equal(settled.kind, 'compaction')
  assert.ok(settled.kind === 'compaction')
  assert.equal(settled.running, false, 'the end settles the card')
  assert.equal(settled.error, undefined)
})

test('a compaction/end with an error marks the card failed', () => {
  const folder = new TranscriptFolder()
  folder.apply([compactionEvent('compaction/start', { compactionId: 'c1', turn: null })])
  folder.apply([compactionEvent('compaction/end', { compactionId: 'c1', turn: null, error: 'llm failed' })])
  const card = folder.messages()[0]!
  assert.equal(card.kind, 'compaction')
  assert.ok(card.kind === 'compaction')
  assert.equal(card.error, 'llm failed')
})

test('the compaction card renders title, counts and expandable body', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  const folder = new TranscriptFolder()
  folder.apply([
    compactionEvent('compaction/start', { compactionId: 'c1', turn: 0 }),
    compactionEvent('compaction/summary', { compactionId: 'c1', summary: [{ type: 'text', text: 'the summary body' }], shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4200 }),
    compactionEvent('compaction/end', { compactionId: 'c1', turn: 0 }),
  ])
  app.setTranscript(folder.messages())
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('Context compacted'), `title missing:\n${view}`)
  assert.ok(view.includes('Compacted 3 history items (~4200 tokens)'), `counts missing:\n${view}`)

  // Expand (Ctrl+O) reveals the summary body.
  vt.sendInput('\x0f')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('the summary body'), `expanded body missing:\n${view}`)
  app.stop()
})

test('a failed compaction card renders the failure title', async () => {
  const { vt, app } = startApp()
  await vt.waitForRender()
  app.setTranscript([{ kind: 'compaction', turn: 0, text: '', items: 0, tokens: 0, error: 'llm failed' }])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('Compaction failed'), `failure title missing:\n${view}`)
  app.stop()
})

test('a session/end-seed settles stale open compaction cards', () => {
  const folder = new TranscriptFolder()
  // The seed's unclosed compaction/start, then the seed boundary: the
  // card must settle (never a forever-running "Compacting context…").
  folder.apply([compactionEvent('compaction/start', { compactionId: 'c1', turn: null })])
  folder.apply([{ type: 'session/end-seed', seq: 2, time: 1, data: {} } as never])
  const card = folder.messages()[0]!
  assert.equal(card.kind, 'compaction')
  assert.ok(card.kind === 'compaction')
  assert.equal(card.running, false, 'the seed-boundary must settle the stale card')
  assert.equal(card.error, undefined, 'a stale start is not a failure')
  // A compaction started AFTER the boundary stays live until its end.
  const folder2 = new TranscriptFolder()
  folder2.apply([compactionEvent('compaction/start', { compactionId: 'c1', turn: null })])
  folder2.apply([{ type: 'session/end-seed', seq: 2, time: 1, data: {} } as never])
  folder2.apply([compactionEvent('compaction/start', { compactionId: 'c2', turn: null })])
  const live = folder2.messages()
  assert.equal(live.length, 2, 'the live compaction adds its own card')
  const second = live[1]!
  assert.equal(second.kind, 'compaction')
  assert.ok(second.kind === 'compaction')
  assert.equal(second.running, true)
})


function presetEvent(type: string, data: Record<string, unknown>, seq: number): SessionEvent {
  return { type, seq, time: 1_700_000_000_000 + seq, data } as SessionEvent
}

/** One real window that carries a proven same-turn Agent relay AND a proven
 * same-turn subagent settlement inside a single Work. */
function mixedA2AWindow(): TranscriptFolder {
  const relayMessage = {
    id: MessageId('preset-mixed-relay'), role: 'user',
    content: [{ type: 'text', text: 'PRESET_MIXED_RELAY_PAYLOAD' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-preset-child' },
  }
  const settledMessage = {
    id: MessageId('preset-mixed-settled'), role: 'user',
    content: [{ type: 'text', text: 'PRESET_MIXED_SETTLED_PAYLOAD' }],
    source: { kind: 'subagent-settled', form: 'notice', summary: 'PRESET_MIXED_SETTLED_SUMMARY', senderSessionId: 'session-preset-child' },
  }
  const folder = new TranscriptFolder()
  folder.apply([
    presetEvent('turn/start', { turn: 0 }, 0),
    presetEvent('tool/call', { turn: 0, step: 0, callId: 'preset-mixed-c1', name: 'read', arguments: '{}' }, 1),
    presetEvent('tool/result', {
      turn: 0, step: 0,
      message: { id: MessageId('preset-mixed-r1'), role: 'tool', toolCallId: 'preset-mixed-c1', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: 'preset-mixed-c1' } },
    }, 2),
    presetEvent('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [relayMessage] }, 3),
    presetEvent('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, 4),
    presetEvent('user/message', relayMessage, 5),
    presetEvent('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [settledMessage] }, 6),
    presetEvent('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] }, 7),
    presetEvent('user/message', settledMessage, 8),
    presetEvent('tool/call', { turn: 0, step: 1, callId: 'preset-mixed-c2', name: 'bash', arguments: '{}' }, 9),
    presetEvent('tool/result', {
      turn: 0, step: 1,
      message: { id: MessageId('preset-mixed-r2'), role: 'tool', toolCallId: 'preset-mixed-c2', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: 'preset-mixed-c2' } },
    }, 10),
    presetEvent('assistant/message', {
      turn: 0, step: 2,
      message: { id: MessageId('preset-mixed-final'), role: 'assistant', content: [{ type: 'text', text: 'PRESET_MIXED_FINAL_ANSWER' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, 11),
    presetEvent('turn/end', { turn: 0, reason: { kind: 'completed' } }, 12),
  ])
  return folder
}

test('Compact and Focus fold the proven relay AND settlement while Full keeps every raw Context row', async () => {
  const folder = mixedA2AWindow()
  const relay = folder.messages().find(message => message.kind === 'system' && message.text === 'PRESET_MIXED_RELAY_PAYLOAD')
  const settled = folder.messages().find(message => message.kind === 'system' && message.text === 'PRESET_MIXED_SETTLED_PAYLOAD')
  assert.ok(relay !== undefined && relay.kind === 'system')
  assert.ok(settled !== undefined && settled.kind === 'system')
  assert.equal(relay.contextPresentation?.sameTurnNextStep, true, 'fixture: proven Working relay')
  assert.equal(settled.contextPresentation?.sameTurnNextStep, true, 'fixture: proven Working settlement')
  const before = folder.messages().map(message => message.kind)
  const render = async (preset: DisplayState['preset']): Promise<{ view: string; vt: VirtualTerminal; app: TuiApp }> => {
    const vt = new VirtualTerminal(120, 40)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset } })
    app.start()
    app.setTranscript(folder.messages(), folder.turnActivities())
    await vt.waitForRender()
    return {
      vt,
      app,
      view: vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n'),
    }
  }

  const compact = await render('compact')
  try {
    assert.ok(!compact.view.includes('PRESET_MIXED_RELAY_PAYLOAD'), `Compact folds the proven relay:\n${compact.view}`)
    assert.ok(!compact.view.includes('PRESET_MIXED_SETTLED_PAYLOAD'), `Compact folds the proven settlement:\n${compact.view}`)
    compact.vt.sendInput('\x0f') // Ctrl+O
    await compact.vt.waitForRender()
    const expanded = compact.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
    assert.ok(expanded.includes('PRESET_MIXED_RELAY_PAYLOAD'), `opening the Work restores the relay:\n${expanded}`)
    assert.ok(expanded.includes('PRESET_MIXED_SETTLED_PAYLOAD'), `opening the Work restores the settlement:\n${expanded}`)
    assert.ok(expanded.indexOf('PRESET_MIXED_RELAY_PAYLOAD') < expanded.indexOf('PRESET_MIXED_SETTLED_PAYLOAD'),
      'both carried Context rows keep their raw chronology')
    assert.ok(expanded.indexOf('PRESET_MIXED_SETTLED_PAYLOAD') < expanded.indexOf('PRESET_MIXED_FINAL_ANSWER'))
  } finally {
    compact.app.dispose()
  }

  const focus = await render('focus')
  try {
    assert.ok(!focus.view.includes('PRESET_MIXED_RELAY_PAYLOAD'), `Focus hides the proven relay:\n${focus.view}`)
    assert.ok(!focus.view.includes('PRESET_MIXED_SETTLED_PAYLOAD'), `Focus hides the proven settlement:\n${focus.view}`)
    assert.match(focus.view, /\d+ actions/)
    focus.vt.sendInput('\x0f')
    await focus.vt.waitForRender()
    const expanded = focus.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
    assert.ok(expanded.includes('PRESET_MIXED_RELAY_PAYLOAD'), `opening the Thought restores the relay:\n${expanded}`)
    assert.ok(expanded.includes('PRESET_MIXED_SETTLED_PAYLOAD'), `opening the Thought restores the settlement:\n${expanded}`)
    assert.ok(expanded.indexOf('PRESET_MIXED_RELAY_PAYLOAD') < expanded.indexOf('PRESET_MIXED_SETTLED_PAYLOAD'))
    assert.ok(expanded.indexOf('PRESET_MIXED_SETTLED_PAYLOAD') < expanded.indexOf('PRESET_MIXED_FINAL_ANSWER'))
  } finally {
    focus.app.dispose()
  }

  const full = await render('full')
  try {
    assert.ok(full.view.includes('PRESET_MIXED_RELAY_PAYLOAD'), `Full keeps the relay card:\n${full.view}`)
    // Full keeps the settlement CARD in raw order; its body stays behind the
    // card's own ordinary disclosure (the same as any standalone Notice).
    assert.ok(full.view.includes('PRESET_MIXED_SETTLED_SUMMARY'), `Full keeps the settlement card:\n${full.view}`)
    assert.ok(!full.view.includes('PRESET_MIXED_SETTLED_PAYLOAD'))
    assert.ok(full.view.indexOf('PRESET_MIXED_RELAY_PAYLOAD') < full.view.indexOf('PRESET_MIXED_SETTLED_SUMMARY'))
    assert.ok(full.view.indexOf('PRESET_MIXED_SETTLED_SUMMARY') < full.view.indexOf('PRESET_MIXED_FINAL_ANSWER'))
  } finally {
    full.app.dispose()
  }

  assert.deepEqual(folder.messages().map(message => message.kind), before,
    'the three presets consume the same untouched raw window')
})

/** One real window with an initial catalog and a complete update inside the
 * same real Activity. The update is a direct pre-step append (no inbox claim). */
function catalogWindow(): TranscriptFolder {
  const folder = new TranscriptFolder()
  folder.apply([
    presetEvent('turn/start', { turn: 0 }, 0),
    presetEvent('user/message', {
      id: MessageId('preset-catalog-initial'), role: 'user',
      content: [{ type: 'text', text: 'CATALOG_INITIAL_BODY' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'alpha', description: 'first skill' }] },
    }, 1),
    presetEvent('tool/call', { turn: 0, step: 0, callId: 'preset-catalog-c1', name: 'read', arguments: '{}' }, 2),
    presetEvent('tool/result', {
      turn: 0, step: 0,
      message: { id: MessageId('preset-catalog-r1'), role: 'tool', toolCallId: 'preset-catalog-c1', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: 'preset-catalog-c1' } },
    }, 3),
    presetEvent('user/message', {
      id: MessageId('preset-catalog-update'), role: 'user',
      content: [{ type: 'text', text: 'CATALOG_UPDATE_BODY' }],
      source: {
        kind: 'skill-catalog', form: 'catalog', update: true,
        entries: [{ name: 'alpha', description: 'first skill' }, { name: 'beta', description: 'second skill' }],
      },
    }, 4),
    presetEvent('tool/call', { turn: 0, step: 1, callId: 'preset-catalog-c2', name: 'bash', arguments: '{}' }, 5),
    presetEvent('tool/result', {
      turn: 0, step: 1,
      message: { id: MessageId('preset-catalog-r2'), role: 'tool', toolCallId: 'preset-catalog-c2', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: 'preset-catalog-c2' } },
    }, 6),
    presetEvent('assistant/message', {
      turn: 0, step: 2,
      message: { id: MessageId('preset-catalog-final'), role: 'assistant', content: [{ type: 'text', text: 'PRESET_CATALOG_FINAL_ANSWER' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    }, 7),
    presetEvent('turn/end', { turn: 0, reason: { kind: 'completed' } }, 8),
  ])
  return folder
}

test('a complete catalog update folds with the Activity while the initial catalog stays independent', async () => {
  const folder = catalogWindow()
  const rows = folder.messages()
  const initial = rows.find(message => message.kind === 'system' && message.text === 'CATALOG_INITIAL_BODY')
  const update = rows.find(message => message.kind === 'system' && message.text === 'CATALOG_UPDATE_BODY')
  assert.ok(initial !== undefined && initial.kind === 'system')
  assert.ok(update !== undefined && update.kind === 'system')
  assert.equal(initial.contextPresentation?.completeCatalogUpdate, undefined, 'fixture: initial publication')
  assert.equal(update.contextPresentation?.completeCatalogUpdate, true, 'fixture: complete replacement')
  assert.equal(update.contextPresentation?.sameTurnNextStep, undefined, 'fixture: direct pre-step append')
  const before = rows.map(message => message.kind)
  const render = async (preset: DisplayState['preset']): Promise<{ view: string; vt: VirtualTerminal; app: TuiApp }> => {
    const vt = new VirtualTerminal(120, 40)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset } })
    app.start()
    app.setTranscript(folder.messages(), folder.turnActivities())
    await vt.waitForRender()
    return {
      vt,
      app,
      view: vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n'),
    }
  }

  const compact = await render('compact')
  try {
    assert.equal(compact.view.split('Context injection skill-catalog').length - 1, 1,
      `Compact keeps only the initial catalog visible as its own boundary:\n${compact.view}`)
    assert.ok(!compact.view.includes('CATALOG_UPDATE_BODY'),
      `Compact hides the complete update inside the Activity:\n${compact.view}`)
    compact.vt.sendInput('\x0f') // Ctrl+O: the regular transcript disclosure master
    await compact.vt.waitForRender()
    const expanded = compact.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
    assert.equal(expanded.split('Context injection skill-catalog').length - 1, 2,
      `opening the Work restores the update row exactly once:\n${expanded}`)
    const firstCatalog = expanded.indexOf('Context injection skill-catalog')
    const secondCatalog = expanded.indexOf('Context injection skill-catalog', firstCatalog + 1)
    assert.ok(secondCatalog > firstCatalog && secondCatalog < expanded.indexOf('PRESET_CATALOG_FINAL_ANSWER'),
      'the restored update keeps its raw chronology before the final answer')
  } finally {
    compact.app.dispose()
  }

  const focus = await render('focus')
  try {
    assert.equal(focus.view.split('Context injection skill-catalog').length - 1, 1,
      `Focus keeps the opening initial catalog visible before the Thought:\n${focus.view}`)
    assert.ok(!focus.view.includes('CATALOG_UPDATE_BODY'),
      `Focus hides the complete update inside the Thought:\n${focus.view}`)
    focus.vt.sendInput('\x0f')
    await focus.vt.waitForRender()
    const expanded = focus.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
    assert.equal(expanded.split('Context injection skill-catalog').length - 1, 2,
      `opening the Thought restores the update row exactly once:\n${expanded}`)
    const firstCatalog = expanded.indexOf('Context injection skill-catalog')
    const secondCatalog = expanded.indexOf('Context injection skill-catalog', firstCatalog + 1)
    assert.ok(secondCatalog > firstCatalog && secondCatalog < expanded.indexOf('PRESET_CATALOG_FINAL_ANSWER'))
  } finally {
    focus.app.dispose()
  }

  const full = await render('full')
  try {
    assert.equal(full.view.split('Context injection skill-catalog').length - 1, 2,
      `Full keeps both catalog cards in raw order:\n${full.view}`)
    const firstCatalog = full.view.indexOf('Context injection skill-catalog')
    const secondCatalog = full.view.indexOf('Context injection skill-catalog', firstCatalog + 1)
    assert.ok(firstCatalog < secondCatalog && secondCatalog < full.view.indexOf('PRESET_CATALOG_FINAL_ANSWER'),
      'Full keeps the raw catalog chronology')
  } finally {
    full.app.dispose()
  }

  assert.deepEqual(folder.messages().map(message => message.kind), before,
    'the three presets consume the same untouched raw window')
})
