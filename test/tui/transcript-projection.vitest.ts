/**
 * Transcript projection/disclosure/viewport regressions (Phase 2B).
 *
 * Covers:
 * 1. the single-writer pendingTailRows lane (semantic change detection,
 *    viewer/side entry clearing, and dispose clearing);
 * 2. the TranscriptDisclosureStore durable override lifecycle, session-switch
 *    clearing, and monotonic workflow disclosure revisions;
 * 3. TranscriptViewportAnchorController empty-window handling and viewport
 *    anchor capture/restore boundaries (including pending-user anchors).
 * @module @xmoon76/dsh-pi-tui/tui/transcript-projection.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import type { ScrollView } from '@xmoon76/pi-tui'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { TuiApp } from '../../src/tui-app.ts'
import {
  TranscriptDisclosureStore,
  TranscriptProjectionController,
  TranscriptViewportAnchorController,
  type TranscriptViewportAnchorHost,
} from '../../src/tui/surface/transcript/index.ts'
import type {
  FullscreenRowEntry,
  TranscriptViewportAnchor,
  TranscriptViewportAnchorPoint,
} from '../../src/tui/app/types.ts'
import type { PendingTailRow } from '../../src/app/surface/pending-presentation.ts'
import type { WorkflowMemberView, WorkflowRunId, WorkflowRunStatus, TranscriptMessage } from '../../src/transcript.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(): TuiApp {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset: 'compact' } })
  app.start()
  startedApps.add(app)
  return app
}

const userTailRow = (id: string, text: string): PendingTailRow => ({
  kind: 'user',
  row: { id, text },
})

const projectionOf = (app: TuiApp): TranscriptProjectionController =>
  (app as unknown as { transcriptProjection: TranscriptProjectionController }).transcriptProjection

const disclosureOf = (app: TuiApp): TranscriptDisclosureStore =>
  (app as unknown as { transcriptDisclosure: TranscriptDisclosureStore }).transcriptDisclosure

const toolMessage = (): Extract<TranscriptMessage, { kind: 'tool' }> => ({
  kind: 'tool',
  turn: 1,
  name: 'bash',
  args: '{"command":"echo hi"}',
  result: 'hi',
  status: 'ok',
})

const workflowMember = (seq: number, label: string, phaseKey: string, status: WorkflowRunStatus): WorkflowMemberView => ({
  seq,
  label,
  phase: phaseKey,
  childId: `child-${seq}` as never,
  status,
})

const workflowMessage = (
  overrides: Partial<Extract<TranscriptMessage, { kind: 'workflow' }>> = {},
): Extract<TranscriptMessage, { kind: 'workflow' }> => ({
  kind: 'workflow',
  turn: 0,
  runId: 'run-1' as WorkflowRunId,
  name: 'audit',
  status: 'running',
  members: [workflowMember(0, 'a', 'P', 'running')],
  ...overrides,
})

test('pendingTailRows has one writer with semantic change detection', () => {
  const app = startApp()
  const projection = projectionOf(app)
  const rows = [userTailRow('u1', 'hello')]

  assert.deepEqual(projection.pendingTailRows(), [])
  assert.equal(projection.setPendingTailRows(rows), true, 'first write changes empty -> rows')
  assert.deepEqual(projection.pendingTailRows(), rows)
  assert.equal(projection.setPendingTailRows([userTailRow('u1', 'hello')]), false, 'equivalent row content is not a change')
  assert.equal(projection.setPendingTailRows([userTailRow('u1', 'changed')]), true, 'changed row text is a change')
  assert.equal(projection.pendingTailRows()[0]?.kind, 'user')
  assert.equal(projection.setPendingTailRows([]), true, 'clear via single writer reports change')
  assert.deepEqual(projection.pendingTailRows(), [])
  assert.equal(projection.setPendingTailRows([]), false, 'empty -> empty is not a change')
  projection.clearPendingTailRows()
  assert.deepEqual(projection.pendingTailRows(), [])
})

test('entering viewer, entering side, and dispose all clear the pending tail through the single writer', () => {
  const app = startApp()
  const projection = projectionOf(app)

  projection.setPendingTailRows([userTailRow('u1', 'viewer')])
  app.setViewerMode({
    parentSessionId: 'parent',
    childSessionId: 'child',
    label: 'child',
    mode: 'one-shot',
    activity: 'running',
  })
  assert.deepEqual(projection.pendingTailRows(), [], 'entering the viewer clears the tail')
  app.setViewerMode(undefined)

  projection.setPendingTailRows([userTailRow('u2', 'side')])
  app.setSideMode({ parentSessionId: 'main', sideSessionId: 'side-1' })
  assert.deepEqual(projection.pendingTailRows(), [], 'entering the side surface clears the tail')
  app.setSideMode(undefined)

  projection.setPendingTailRows([userTailRow('u3', 'dispose')])
  app.dispose()
  assert.deepEqual(projection.pendingTailRows(), [], 'dispose clears the tail')
})

test('disclosure store owns durable overrides, clears them on session switch, and bumps workflow revisions monotonically', () => {
  const app = startApp()
  const store = disclosureOf(app)
  const tool = toolMessage()
  app.setTranscript([tool])

  // A real per-card disclosure toggle writes the durable override map owned by
  // the store (never a facade field).
  ;(app as unknown as { toggleMessageExpanded(message: TranscriptMessage): void }).toggleMessageExpanded(tool)
  assert.equal(store.expandedOverrides().get(tool), true)
  assert.equal(store.effectiveMessageExpanded(tool, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY), true)
  ;(app as unknown as { toggleMessageExpanded(message: TranscriptMessage): void }).toggleMessageExpanded(tool)
  assert.equal(store.expandedOverrides().get(tool), undefined)

  // Promote other disclosure owners, then observe the session-switch reset.
  const workflow = workflowMessage()
  app.setTranscript([tool, workflow])
  assert.equal(store.promoteExpandedOverride(tool), true)
  assert.equal(store.promoteWorkOwner(tool), true)
  assert.equal(store.promoteFocusTurn(1), true)
  app.clearSessionOverrides()
  assert.equal(store.expandedOverrides().size, 0, 'session switch drops durable message overrides')
  assert.equal(store.expandedWorkOwners().size, 0, 'session switch drops Work disclosures')
  assert.equal(store.focusExpandedTurns().size, 0, 'session switch drops Focus disclosures')
  assert.equal(store.workflowDisclosures().size, 0, 'session switch drops workflow disclosure state')

  // Workflow disclosure revisions only move forward across every transition.
  app.setTranscript([workflow])
  const initial = store.workflowDisclosureRevision()
  store.toggleWorkflowRun('run-1')
  const afterToggle = store.workflowDisclosureRevision()
  assert.ok(afterToggle > initial, 'a workflow toggle advances the disclosure revision')
  store.toggleWorkflowRun('run-1')
  const afterSecondToggle = store.workflowDisclosureRevision()
  assert.ok(afterSecondToggle > afterToggle, 'a reverse toggle also advances the revision')
  app.clearSessionOverrides()
  assert.ok(store.workflowDisclosureRevision() > afterSecondToggle, 'session reset advances the revision')
})

// ── Viewport anchor controller unit boundary ───────────────────────────────

interface FakeScroll {
  scrollTop: number
  viewportHeight: number
  isFollowingEnd: boolean
  layout: { contentHeight: number; viewportHeight: number } | undefined
  scrolls: Array<{ top: number; opts: unknown }>
  endScrolls: number
  updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void
  scrollTo(top: number, options?: unknown): void
  scrollToEnd(): void
}

function fakeScroll(viewportHeight: number, scrollTop: number): FakeScroll {
  const scroll: FakeScroll = {
    scrollTop,
    viewportHeight,
    isFollowingEnd: false,
    layout: undefined,
    scrolls: [],
    endScrolls: 0,
    updateLayout(contentHeight, vh, _requestRender) {
      scroll.layout = { contentHeight, viewportHeight: vh }
    },
    scrollTo(top, opts) {
      scroll.scrolls.push({ top, opts })
      scroll.scrollTop = top
    },
    scrollToEnd() {
      scroll.endScrolls += 1
      scroll.isFollowingEnd = true
    },
  }
  return scroll
}

function createViewportHost(state: {
  scroll: FakeScroll | undefined
  rows: FullscreenRowEntry[]
  welcomeHeight?: number
  transcriptWindow?: { mode: 'latest' | 'history'; hasOlder?: boolean }
  inheritedActive?: boolean
  rawMessages?: readonly TranscriptMessage[]
  inheritedFacts?: { inheritedMessages: ReadonlySet<TranscriptMessage> }
}): { host: TranscriptViewportAnchorHost; refreshes: () => number; renders: () => number } {
  let refreshCount = 0
  let renderCount = 0
  const host: TranscriptViewportAnchorHost = {
    fullscreenScroll: () => state.scroll as unknown as ScrollView | undefined,
    terminalColumns: () => 80,
    welcomeHeight: () => state.welcomeHeight ?? 1,
    refreshMessageRows: () => { refreshCount += 1 },
    renderedTranscriptContentHeight: () => 20,
    requestRender: () => { renderCount += 1 },
    messageRows: () => state.rows,
    focusExpandedTurns: () => new Set<number>(),
    searchTargetTurn: () => undefined,
    planInspectionTurn: () => undefined,
    displayPreset: () => 'compact',
    isFullscreen: () => state.scroll !== undefined,
    transcriptWindow: () => state.transcriptWindow as never,
    rawTranscriptMessages: () => state.rawMessages ?? [],
    inheritedHistoryFacts: () => state.inheritedFacts as never,
    isInheritedHistoryFoldedActive: () => state.inheritedActive ?? false,
  }
  return { host, refreshes: () => refreshCount, renders: () => renderCount }
}

const rowEntry = (overrides: Partial<FullscreenRowEntry>): FullscreenRowEntry => ({
  height: 2,
  attachments: [],
  visuals: [],
  deliverables: [],
  actionCards: [],
  hasTrailingSpacer: false,
  ...overrides,
})

test('viewport anchor controller treats an empty or unscrolled window as having no anchor', () => {
  const message: TranscriptMessage = { kind: 'assistant', turn: 1, text: 'hello' }
  const noScroll = createViewportHost({ scroll: undefined, rows: [rowEntry({ message })] })
  const controller = new TranscriptViewportAnchorController(noScroll.host)
  assert.equal(controller.captureTranscriptViewportAnchor(), undefined, 'no scroll view means no anchor')
  assert.equal(controller.restoreTranscriptViewportAnchor({ scrollTop: 3, top: undefined, bottom: undefined }), false)
  assert.equal(noScroll.refreshes(), 0, 'no-scroll restore does not re-measure')

  const emptyViewportScroll = fakeScroll(0, 0)
  const zeroViewport = createViewportHost({ scroll: emptyViewportScroll, rows: [rowEntry({ message })] })
  const zeroController = new TranscriptViewportAnchorController(zeroViewport.host)
  assert.equal(zeroController.captureTranscriptViewportAnchor(), undefined, 'a zero-height viewport cannot anchor')

  const emptyRows = createViewportHost({
    scroll: fakeScroll(4, 0),
    rows: [],
    welcomeHeight: 2,
    transcriptWindow: { mode: 'latest', hasOlder: true },
  })
  const emptyController = new TranscriptViewportAnchorController(emptyRows.host)
  const emptyAnchor = emptyController.captureTranscriptViewportAnchor()
  assert.deepEqual(emptyAnchor, { scrollTop: 0, top: undefined, bottom: undefined }, 'empty rows produce a scroll-only anchor')
  assert.equal(emptyController.beginningAnchorVisibleInCurrentWindow(), false, 'older pages hide the beginning anchor')
  assert.equal(emptyController.topmostVisibleExpandedFocusTurn(), undefined)
})

test('viewport anchor controller restores a valid semantic anchor and keeps pending-user boundaries closed', () => {
  const message = toolMessage()
  const scroll = fakeScroll(4, 1)
  const state = {
    scroll,
    rows: [rowEntry({ message, height: 2 })],
    welcomeHeight: 1,
  }
  const { host, refreshes } = createViewportHost(state)
  const controller = new TranscriptViewportAnchorController(host)

  const anchor = controller.captureTranscriptViewportAnchor()
  assert.ok(anchor !== undefined)
  assert.equal(anchor.top?.message, message)
  assert.equal(anchor.top?.rowOffset, 0)
  assert.equal(anchor.bottom?.rowOffset, 1)

  // The row map changes height; restoring resolves the SAME semantic message.
  state.rows = [rowEntry({ message, height: 3 })]
  scroll.scrolls.length = 0
  assert.equal(controller.restoreTranscriptViewportAnchor(anchor, 'top'), true)
  assert.equal(refreshes(), 2, 'capture and restore both re-measure the row map')
  assert.deepEqual(scroll.scrolls[0], { top: 1, opts: { disableFollow: true } })

  // Missing top edge falls back to the bottom edge before the raw scrollTop.
  state.rows = [rowEntry({ message, height: 3 })]
  const bottomOnly: TranscriptViewportAnchor = {
    scrollTop: 9,
    top: { ...anchor.top!, message: toolMessage(), turn: 99 },
    bottom: anchor.bottom,
  }
  scroll.scrolls.length = 0
  assert.equal(controller.restoreTranscriptViewportAnchor(bottomOnly, 'top'), true)
  assert.equal(scroll.scrolls.length, 1, 'the bottom edge resolves the anchor')

  // An unresolved pending-user point is semantic-only: it must not copy the
  // pre-mutation absolute scrollTop over the live viewport.
  const pendingPoint: TranscriptViewportAnchorPoint = {
    rowKind: 'pending-user',
    occurrence: 0,
    pendingKey: 'pending-missing',
    rowOffset: 0,
    viewportOffset: 0,
  }
  scroll.scrolls.length = 0
  assert.equal(controller.restoreTranscriptViewportAnchor({ scrollTop: 7, top: pendingPoint }), false)
  assert.equal(scroll.scrolls.length, 0, 'an unresolved pending anchor performs no scrollTo fallback')

  // A non-pending anchor that cannot be found falls back to its saved scrollTop.
  scroll.scrolls.length = 0
  assert.equal(controller.restoreTranscriptViewportAnchor({ scrollTop: 7, top: { ...anchor.top!, message: toolMessage(), turn: 99 } }), false)
  assert.deepEqual(scroll.scrolls[0], { top: 7, opts: { disableFollow: true } })
})

