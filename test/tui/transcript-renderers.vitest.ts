/**
 * Transcript renderer unit regressions (Phase 2A).
 *
 * Covers the three load-bearing contracts of the migrated pure renderers:
 * 1. the message component cache reuses unchanged cards and rebuilds on the
 *    width-baked, theme, timeline-receipt and action-card cache identities;
 * 2. image-occurrence capture restores the previous capture buffer in
 *    `finally` when a host build throws, and commits the partial list;
 * 3. a throwing extension renderer or a view whose compilation throws is
 *    isolated to the host fallback card without poisoning the cache.
 * @module @xmoon76/dsh-pi-tui/tui/transcript-renderers.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { RendererRegistry } from '../../src/extension/internal/renderer-registry.ts'
import type { ExtensionView } from '../../src/extension/public-types.ts'
import type { TranscriptImageOccurrence } from '../../src/tui/app/types.ts'
import {
  TranscriptMessageRenderer,
  type TranscriptRendererHost,
} from '../../src/tui/surface/transcript/index.ts'
import type { TranscriptMessage } from '../../src/transcript.ts'

interface RendererHostState {
  themeRev: number
  actionCardRev: number
  actionCardTail: ReturnType<TranscriptRendererHost['actionCardTailProposal']>
  timelineReceiptRev: number
  workflowDisclosureRev: number
  subCallExpandedRev: number
  searchPresentationRev: number
  keymapRev: number
  width: number
  capturedImageOccurrences: TranscriptImageOccurrence[] | undefined
  errors: Array<{ id: string; error: unknown; slot?: 'message' | 'tool'; owner: string }>
  recovered: Array<{ id: string; slot?: 'message' | 'tool'; owner: string }>
}

function createHost(
  configure?: (state: RendererHostState) => Partial<TranscriptRendererHost>,
): { host: TranscriptRendererHost; state: RendererHostState } {
  const state: RendererHostState = {
    themeRev: 1,
    actionCardRev: 0,
    actionCardTail: undefined,
    timelineReceiptRev: 0,
    workflowDisclosureRev: 0,
    subCallExpandedRev: 0,
    searchPresentationRev: 0,
    keymapRev: 0,
    width: 80,
    capturedImageOccurrences: undefined,
    errors: [],
    recovered: [],
  }
  const renderOwner = {}
  const host: TranscriptRendererHost = {
    messageComponents: new Map(),
    visualFigureHandles: new Map(),
    visualAssistantBodies: new Map(),
    subCallHitsByMessage: new Map(),
    workflowHitsByMessage: new Map(),
    searchSourceRegionsByMessage: new Map(),
    messageImageOccurrences: new Map(),
    visualEpoch: () => 0,
    isVisualSelected: () => false,
    clearVisualSelectionFor: () => {},
    iconStyle: () => 'emoji',
    imageTheme: () => undefined,
    workspaceRoot: () => '/workspace',
    displayWorkspaceRoot: () => '/workspace',
    isFullscreen: () => false,
    imageLoader: () => undefined,
    svgRasterLoader: () => undefined,
    graphics: () => undefined,
    imageProtocolPreference: () => 'auto',
    keybindings: () => ({ revision: () => state.keymapRev, keyHint: () => 'ctrl+o' }),
    present: () => undefined,
    renderers: () => undefined,
    themeRevision: () => state.themeRev,
    searchPresentationRevision: () => state.searchPresentationRev,
    subCallExpandedRevision: () => state.subCallExpandedRev,
    actionCardRevision: () => state.actionCardRev,
    hasActionCardPort: () => false,
    timelineReceiptRevision: () => state.timelineReceiptRev,
    workflowDisclosureRevision: () => state.workflowDisclosureRev,
    timelineReceiptDecimals: () => 1,
    transcriptRenderWidth: () => state.width,
    userExpandBoundary: () => 0,
    messageRenderState: () => ({
      expanded: false,
      fullReveal: false,
      expandHint: undefined,
      deliverableSurface: '',
      actionCardSurface: '',
    }),
    subCallExpanded: () => false,
    forcesSubCallExpandedTemporarily: () => false,
    workflowRunOpen: () => false,
    workflowPhaseOpen: () => false,
    searchContextMember: () => undefined,
    actionCardTailProposal: () => state.actionCardTail,
    withActionCardTail: body => body,
    deliveredFilesPointerOwned: () => false,
    deliveredFilesEntryAvailable: () => false,
    contextSenderDisplayNameOf: () => undefined,
    expandHint: () => 'ctrl+o',
    localShellSubmissionOf: () => undefined,
    questionAnswerText: message => message.result,
    userDisclosureAffordanceAvailable: () => true,
    messageFoldDisclosureAvailable: () => true,
    userCompactMarker: () => '',
    renderOwner: () => renderOwner,
    capturedImageOccurrences: {
      get: () => state.capturedImageOccurrences,
      set: value => { state.capturedImageOccurrences = value },
    },
    recordImageOccurrence: () => {},
    imageThumbnail: () => { throw new Error('the fake host has no image loader') },
    occurrenceCollapsedRef: () => () => false,
    settleThumbnailRender: () => {},
    copyVisualPayload: () => {},
    openSvgViewer: () => {},
    onRendererError: record => { state.errors.push(record) },
    onRendererRecovered: record => { state.recovered.push(record) },
  }
  return { host: { ...host, ...configure?.(state) }, state }
}

const toolMessage = (): Extract<TranscriptMessage, { kind: 'tool' }> => ({
  kind: 'tool',
  turn: 1,
  name: 'bash',
  args: '{"command":"echo hi"}',
  result: 'hi',
  status: 'ok',
})

const assistantMessage = (text: string): Extract<TranscriptMessage, { kind: 'assistant' }> => ({
  kind: 'assistant',
  turn: 2,
  text,
})

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')

test('the message renderer reuses unchanged cards and rebuilds on width, theme, timeline-receipt and action-card revisions', () => {
  const { host, state } = createHost()
  const renderer = new TranscriptMessageRenderer(host)
  const tool = toolMessage()

  const first = renderer.componentForMessage(tool, 0, 80, 0)
  assert.equal(host.messageComponents.get(tool)?.component, first)
  assert.equal(host.messageComponents.get(tool)?.builtWidth, 80, 'the folded tool card bakes its width')
  assert.equal(renderer.componentForMessage(tool, 0, 80, 0), first, 'unchanged content reuses the cache entry')

  const wider = renderer.componentForMessage(tool, 0, 100, 0)
  assert.notEqual(wider, first, 'a width change rebuilds a width-baked card')
  assert.equal(host.messageComponents.get(tool)?.component, wider)

  state.themeRev += 1
  const themed = renderer.componentForMessage(tool, 0, 100, 0)
  assert.notEqual(themed, wider, 'a theme revision rebuilds the cached card')

  const beforeReceipt = host.messageComponents.get(tool)
  assert.ok(beforeReceipt !== undefined)
  state.timelineReceiptRev += 1
  assert.equal(renderer.componentStale(beforeReceipt, tool), true,
    'the timeline receipt revision marks a cached tool card stale')
  const receipt = renderer.componentForMessage(tool, 0, 100, 0)
  assert.notEqual(receipt, themed, 'a timeline receipt revision rebuilds the cached card')

  state.actionCardTail = {} as NonNullable<ReturnType<TranscriptRendererHost['actionCardTailProposal']>>
  const assistant = assistantMessage('ready')
  const carded = renderer.componentForMessage(assistant, 0, 80, 0)
  assert.equal(host.messageComponents.get(assistant)?.actionCardTail, true)
  state.actionCardRev += 1
  const recarded = renderer.componentForMessage(assistant, 0, 80, 0)
  assert.notEqual(recarded, carded, 'an action-card revision rebuilds a tail-bearing assistant card')
})

test('withCapturedImageOccurrences restores the previous capture buffer when the host build throws', () => {
  const { host, state } = createHost()
  const renderer = new TranscriptMessageRenderer(host)
  const message = toolMessage()
  const outer: TranscriptImageOccurrence[] = []
  state.capturedImageOccurrences = outer
  const partial = { message, imageIndex: 0, ref: {} as never, scope: {} } satisfies TranscriptImageOccurrence

  assert.throws(() => {
    renderer.withCapturedImageOccurrences(message, () => {
      assert.notEqual(state.capturedImageOccurrences, outer, 'the build receives its own capture buffer')
      state.capturedImageOccurrences?.push(partial)
      throw new Error('render failed')
    })
  }, /render failed/)
  assert.equal(state.capturedImageOccurrences, outer, 'the previous capture buffer is restored in finally')
  assert.deepEqual(host.messageImageOccurrences.get(message), [partial],
    'the partial occurrence list is committed despite the throw')

  const completed = { message, imageIndex: 1, ref: {} as never, scope: {} } satisfies TranscriptImageOccurrence
  const result = renderer.withCapturedImageOccurrences(message, () => {
    state.capturedImageOccurrences?.push(completed)
    return 'rendered'
  })
  assert.equal(result, 'rendered')
  assert.equal(state.capturedImageOccurrences, outer, 'a successful build also restores the previous buffer')
  assert.deepEqual(host.messageImageOccurrences.get(message), [completed])
})

test('a failing extension renderer falls back to the host card without poisoning the cache', () => {
  const registry = new RendererRegistry()
  let throwingCalls = 0
  let brokenViewCalls = 0
  registry.registerMessageRenderer({
    id: 'throwing-renderer',
    kind: 'assistant',
    render: () => {
      throwingCalls += 1
      throw new Error('renderer boom')
    },
  }, 'plugin-owner')
  registry.registerMessageRenderer({
    id: 'broken-view-renderer',
    kind: 'assistant',
    render: () => {
      brokenViewCalls += 1
      return {
        get kind(): never {
          throw new Error('view boom')
        },
      } as unknown as ExtensionView
    },
  }, 'view-owner')
  const { host, state } = createHost(() => ({ renderers: () => registry }))
  const renderer = new TranscriptMessageRenderer(host)
  const message = assistantMessage('host fallback text')

  const component = renderer.componentForMessage(message, 0, 80, 0)
  const entry = host.messageComponents.get(message)
  assert.ok(entry !== undefined)
  assert.equal(entry.rendererId, undefined, 'the host renderer owns the fallback card')
  assert.equal(entry.rendererRevision, registry.revisionOf())
  assert.equal(throwingCalls, 1)
  assert.equal(brokenViewCalls, 1)
  assert.equal(state.errors.length, 2, 'both failures are isolated and reported')
  const byId = new Map(state.errors.map(record => [record.id, record]))
  assert.equal(byId.get('throwing-renderer')?.owner, 'plugin-owner')
  assert.equal(byId.get('throwing-renderer')?.slot, 'message')
  assert.match(String((byId.get('throwing-renderer')?.error as Error).message), /renderer boom/)
  assert.equal(byId.get('broken-view-renderer')?.owner, 'view-owner')
  assert.equal(byId.get('broken-view-renderer')?.slot, 'message')
  assert.match(String((byId.get('broken-view-renderer')?.error as Error).message), /view boom/)
  assert.ok(stripAnsi(component.render(80).join('\n')).includes('host fallback text'),
    'the default host rendering is painted after extension failure')
  assert.equal(renderer.componentForMessage(message, 0, 80, 0), component, 'the fallback card is cached')
  assert.equal(throwingCalls, 1, 'unchanged content never re-runs the failed renderer')
  assert.equal(brokenViewCalls, 1)
})
