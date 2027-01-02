import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { TranscriptSearchController } from '../../src/tui/surface/transcript/index.ts'
import type { TranscriptMessage, TranscriptSearchMatch } from '../../src/transcript.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const controllerOf = (app: TuiApp): TranscriptSearchController =>
  (app as unknown as { transcriptSearch: TranscriptSearchController }).transcriptSearch

function startApp(options: { onSearchOpen?: (scope: 'view' | 'full') => boolean | void } = {}): {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
} {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    ...(options.onSearchOpen === undefined ? {} : { onSearchOpen: options.onSearchOpen }),
  })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

function userMessage(turn: number, text: string): TranscriptMessage {
  return { kind: 'user', turn, text }
}

function userMatch(turn: number): TranscriptSearchMatch {
  return {
    id: -1,
    turn,
    occurrence: 0,
    source: { kind: 'message' },
    sourceOccurrence: 0,
    normalizedSourceRange: { start: 0, end: 'needle'.length },
  }
}

test('a temporary fullscreen search reader consumes its transition permit, cancels cleanly, and returns to Regular', async () => {
  let admit = true
  const openedScopes: Array<'view' | 'full'> = []
  const { vt, app } = startApp({
    onSearchOpen: scope => {
      openedScopes.push(scope)
      return admit
    },
  })
  await vt.waitForRender()
  const controller = controllerOf(app)

  app.startTranscriptSearch('view')
  await vt.waitForRender()
  assert.deepEqual(openedScopes, ['view'])
  assert.equal(app.isFullscreen(), true, 'Regular Find leases the temporary fullscreen reader')
  assert.equal(app.isTemporarySearchReader(), true)
  assert.equal(app.isSearching(), true)
  assert.ok(app.searchOverlayForTest() !== undefined, 'the Search overlay is mounted')
  assert.ok(app.searchComponentForTest() !== undefined, 'the Search input component is mounted')
  assert.equal(controller.consumeTemporarySearchReaderTransitionPermit(), false,
    'the reader transition consumed its one-shot permit at the call boundary')

  app.closeTranscriptSearch()
  await vt.waitForRender()
  assert.equal(app.isFullscreen(), false, 'closing the Search overlay returns to Regular')
  assert.equal(app.isTemporarySearchReader(), false)
  assert.equal(app.isSearching(), false)
  assert.equal(app.searchOverlayForTest(), undefined)
  assert.equal(app.searchComponentForTest(), undefined)

  admit = false
  app.startTranscriptSearch('view')
  await vt.waitForRender()
  assert.equal(app.isSearching(), false, 'a refused admission never leaves Search mounted')
  assert.equal(app.isFullscreen(), false, 'a refused admission rolls the temporary reader back to Regular')
  assert.equal(app.isTemporarySearchReader(), false)
  assert.equal(app.searchOverlayForTest(), undefined)
  assert.equal(app.searchComponentForTest(), undefined)

  admit = true
  app.startTranscriptSearch('view')
  await vt.waitForRender()
  assert.equal(app.isTemporarySearchReader(), true)
  app.setFullscreen(false)
  await vt.waitForRender()
  assert.equal(app.isFullscreen(), false, 'manual exit leaves the temporary fullscreen mode')
  assert.equal(app.isSearching(), false, 'manual exit retires the mounted Search')
  assert.equal(app.isTemporarySearchReader(), false, 'manual exit drops the temporary-reader rollback flag')
  assert.equal(app.searchOverlayForTest(), undefined)
  assert.equal(app.searchComponentForTest(), undefined)
})

test('structural rebuilds advance the search qualification epoch while ordinary search presentation does not', async () => {
  const { vt, app } = startApp()
  const message = userMessage(0, 'needle first body')
  const match = userMatch(0)
  await vt.waitForRender()
  const initialEpoch = app.searchQualificationEpochForRuntime()

  app.setTranscript([message])
  const structuralEpoch = app.searchQualificationEpochForRuntime()
  assert.ok(structuralEpoch > initialEpoch, 'a structural transcript commit advances the qualification epoch')

  app.setTranscriptSearchPresentation({
    matchMessages: new Set([message]),
    target: { query: 'needle', match, message },
    grantReveal: true,
  })
  assert.equal(app.searchQualificationEpochForRuntime(), structuralEpoch,
    'ordinary search presentation navigation does not expire structural qualification')

  const controller = controllerOf(app)
  const presentationRevision = controller.currentSearchPresentationRevision()
  app.clearSessionOverrides()
  assert.equal(app.transcriptSearchPresentationForTest(), undefined, 'a session switch retires the old search target')
  assert.ok(controller.currentSearchPresentationRevision() > presentationRevision,
    'a session switch advances the search presentation revision')
  app.setTranscript([userMessage(1, 'needle replacement body')], new Map())
  assert.ok(app.searchQualificationEpochForRuntime() > structuralEpoch,
    'the structural rebuild after a session replacement advances the qualification epoch')
})

test('dispose clears temporary search reader state, rendered-view search, and mounted search handles', async () => {
  const { vt, app } = startApp()
  app.setTranscript([userMessage(0, 'needle visible body')])
  await vt.waitForRender()
  app.startTranscriptSearch('view')
  await vt.waitForRender()
  assert.equal(app.isTemporarySearchReader(), true)
  assert.ok(app.searchOverlayForTest() !== undefined)
  assert.ok(app.searchComponentForTest() !== undefined)
  const viewResult = app.setRenderedViewSearchQuery('needle')
  assert.ok(viewResult.count > 0, 'the rendered-view search has a live occurrence before dispose')
  assert.ok(app.renderedViewSearchStatus() !== undefined)

  app.dispose()

  assert.equal(app.isTemporarySearchReader(), false, 'dispose clears the temporary reader return flag')
  assert.equal(app.isSearching(), false, 'dispose clears the search overlay state')
  assert.equal(app.searchOverlayForTest(), undefined, 'dispose drops the mounted Search overlay handle')
  assert.equal(app.searchComponentForTest(), undefined, 'dispose drops the Search input component handle')
  assert.equal(app.renderedViewSearchStatus(), undefined, 'dispose clears rendered-view search state')
  assert.equal(app.isFullscreen(), false, 'dispose stops the temporary fullscreen reader')
  assert.equal(controllerOf(app).consumeTemporarySearchReaderTransitionPermit(), false,
    'dispose clears the temporary-reader transition permit')
})

test('a session switch clears search presentation state while keeping the mounted search handles', async () => {
  const { vt, app } = startApp()
  const message = userMessage(0, 'needle body')
  await vt.waitForRender()
  app.setTranscript([message])
  app.startTranscriptSearch('full')
  await vt.waitForRender()
  assert.ok(app.searchOverlayForTest() !== undefined)
  assert.ok(app.searchComponentForTest() !== undefined)
  app.setTranscriptSearchPresentation({
    matchMessages: new Set([message]),
    target: { query: 'needle', match: userMatch(0), message },
    grantReveal: true,
  })
  controllerOf(app).suppressSubCall('child-call')
  assert.equal(app.searchMatchMessagesForTest().size, 1)
  assert.equal(app.searchSuppressedSubCallsForTest().has('child-call'), true)
  assert.equal(app.transcriptSearchPresentationForTest()?.message, message)

  app.clearSessionOverrides()

  assert.equal(app.transcriptSearchPresentationForTest(), undefined, 'the previous session search target is dropped')
  assert.equal(app.searchMatchMessagesForTest().size, 0, 'the previous session representative cards are released')
  assert.equal(app.searchSuppressedSubCallsForTest().size, 0, 'the previous session PTC suppression record is cleared')
  assert.equal(app.currentFullSearchNotice(), undefined, 'the previous session Source-only notice is retired')
  assert.ok(app.searchOverlayForTest() !== undefined, 'session reset keeps the open overlay handle')
  assert.ok(app.searchComponentForTest() !== undefined, 'session reset keeps the mounted Search input handle')
})
