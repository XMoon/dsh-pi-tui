/**
 * M3-5 PR2 viewer-lifecycle structural guards (F1/F2 review findings).
 *
 * `ViewerRuntime` owns a Remote child generation (`tuiChildView`) plus its live
 * ingress. Two lifecycle rules cannot be observed from a pure unit harness —
 * they are end-of-life ordering rules across the composition root — so they are
 * pinned structurally here, next to the real-runner L6 that drives the positive
 * path (`test/app/runner-remote-task-center.vitest.ts`):
 *
 * - F1: a PENDING open has already retained its child generation, so EVERY
 *   supersession/end path must ABORT the open controller, not merely invalidate
 *   the request token;
 * - F2: the runner's surface disposal must tear the viewer down (ingress before
 *   reference) BEFORE the surface/app and the adapter → Client disposal chain.
 * @module @xmoon76/dsh-pi-tui/viewer-lifecycle-release.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  createViewerRuntime,
  type ViewerChildLiveSinks,
  type ViewerChildSource,
  type ViewerChildView,
  type ViewerRuntimeDeps,
} from '../../src/app/surface/viewer-runtime.ts'
import type { SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { compositionSource } from '../support/composition-surface.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'

const viewerSource = readFileSync(
  new URL('../../src/app/surface/viewer-runtime.ts', import.meta.url),
  'utf8',
)
const bootstrapSource = readFileSync(
  new URL('../../src/app/bootstrap.ts', import.meta.url),
  'utf8',
)

/** The contiguous source span from one marker to the next. */
function span(from: string, to: string, source = viewerSource): string {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `cannot slice "${from}" .. "${to}"`)
  return source.slice(start, end)
}

test('the pending open controller is owned across supersession, swap and disposal', () => {
  const enter = span('const enterView = async (', 'const releaseViewHandle = ')
  assert.ok(enter.includes('openingAbort?.abort()'),
    'a NEW open must abort the previous in-flight one (its retained generation)')
  assert.ok(enter.indexOf('openingAbort?.abort()') < enter.indexOf('openingAbort = openController'),
    'the predecessor is aborted BEFORE the successor controller replaces the slot')
  assert.ok(enter.includes('if (openingAbort === openController) openingAbort = undefined'),
    'a settled open clears its own slot in the finally (never a successor\'s)')
  const swap = span('const teardownForSessionSwap = (): void => {', 'const dispose = (): void => {')
  // REACHABILITY, not text presence: `teardownViewerForSessionSwap` returns
  // before its callback when `!mounted`, so a FIRST pending open (nothing mounted
  // yet) must be cancelled OUTSIDE that callback.
  const swapAbortAt = swap.indexOf('openingAbort?.abort()')
  const swapHelperAt = swap.indexOf('teardownViewerForSessionSwap(')
  assert.ok(swapAbortAt >= 0, 'a session swap must cancel a pending open')
  assert.ok(swapAbortAt < swapHelperAt,
    'the swap abort must run BEFORE the mounted-only helper, never inside its callback (unreachable when nothing is mounted)')
  assert.ok(swap.indexOf('openingAbort = undefined') < swapHelperAt,
    'the swap must also clear the pending-open slot before the mounted-only helper runs')
  const dispose = span('const dispose = (): void => {', 'return {')
  assert.ok(dispose.includes('openingAbort?.abort()'), 'surface disposal must cancel a pending open')
  assert.ok(dispose.includes('viewerOpen.invalidate()'), 'surface disposal must invalidate the open token')
  assert.ok(dispose.indexOf('openingAbort?.abort()') < dispose.indexOf('releaseViewHandle()'),
    'the pending open is cancelled before the mounted handle is released')
})

test('the viewer dispose retires its state and handles before release callbacks', () => {
  const dispose = span('const dispose = (): void => {', 'return {')
  assert.ok(dispose.indexOf('viewing = undefined') >= 0, 'the mounted viewer state is dropped')
  assert.ok(dispose.includes('releaseViewHandle()'),
    'the child handle is released through the ONE release path')
  assert.ok(dispose.includes('viewerSessionAbort?.abort()'),
    'an in-flight follow-up of the dying viewer is cancelled')
  const release = span('const releaseViewHandle = (): void => {', '/** S3-R0: the ONE child re-fold pump.')
  assert.ok(release.indexOf('viewHandle = undefined') < release.indexOf('() => live?.dispose()'),
    'the retained binding slot is retired BEFORE the ingress callback runs')
  assert.ok(release.indexOf('viewLiveDispose = undefined') < release.indexOf('() => live?.dispose()'),
    'the ingress slot is retired BEFORE its callback runs')
})

test('the runner surface disposal tears the viewer down before the surface/app teardown', () => {
  // TS2 §11 moved the idempotent client-surface teardown into the bootstrap
  // composition zone (`app/bootstrap/lifecycle.ts`), which now receives an
  // explicit `disposeViewer` seam. The ordering invariant is unchanged, and the
  // late-binding half is asserted on the seam's provider: a startup failure can
  // run this teardown before the viewer owner exists, so it must never capture a
  // `viewer` value (TDZ) — it reads `viewerRef` at call time.
  const zone = compositionSource()
  const disposal = span('const disposeSurface = (', 'const registerRunnerDisposal', zone)
  const viewerDisposeAt = disposal.indexOf('() => disposeViewer(),')
  const surfaceDisposeAt = disposal.indexOf('surface.dispose()')
  assert.ok(viewerDisposeAt >= 0, 'the runner must release the mounted/pending viewer on surface disposal')
  assert.ok(surfaceDisposeAt > viewerDisposeAt,
    'the viewer (client child generation + ingress) must go down before the surface/app and the Client Context')
  assert.ok(!disposal.includes('viewer.dispose()'),
    'the teardown must go through the late-bound seam, never a captured viewer')
  assert.equal(zone.split('disposeViewer: () => viewerRef?.dispose(),').length - 1, 1,
    'the viewer seam must read the late-bound `viewerRef` exactly once')
})

test('the Remote image read fails closed without a captured display subject, never late-selecting one', () => {
  const readImage = span('readImage: (ref, context) => {', '\n      present,', bootstrapSource)
  assert.ok(readImage.includes('typeof subject'),
    'the Remote branch must require the captured display-subject token')
  assert.ok(readImage.includes("typeof subject.sessionId !== 'string'"),
    'the token must carry the asking Session id')
  assert.ok(/throw new ImageLoadError/u.test(readImage),
    'a mount without the capture seam must fail closed (a visible load failure)')
  assert.ok(!readImage.includes('viewer.read()'),
    'the read must never late-resolve the viewer subject after the ask')
  assert.ok(!readImage.includes('ownership.currentSessionId()'),
    'the read must never late-resolve the current main session after the ask')
  assert.ok(readImage.includes('readDurableImage(') && readImage.includes('subject.sessionId')
    && readImage.includes('subject.transportToken'),
  'the captured subject — INCLUDING its exact binding lifetime — is the only thing the Remote read may address')
  // The capture seam is part of the MOUNT CONTRACT (not an optional extra): the
  // surface deps must declare it required, so a future mount cannot silently omit
  // the ask-time subject and fall back to a late selection.
  const surfaceDeps = readFileSync(
    new URL('../../src/app/surface/runtime.ts', import.meta.url),
    'utf8',
  )
  assert.ok(surfaceDeps.includes('readonly imageScope: () => unknown'),
    'the presentation scopes must be a REQUIRED mount input')
  assert.ok(!surfaceDeps.includes('imageScope?:'),
    'the presentation-scope seam must never be optional again')
})

test('the image scope identity is the presentation LIFETIME, and the renderer stamps it at construction', () => {
  const scopeProvider = span('imageScope: () => {', 'readImage: (ref, context) => {', bootstrapSource)
  assert.ok(scopeProvider.includes('viewer.read()'),
    'the token follows the viewed child while its viewer is mounted')
  assert.ok(scopeProvider.includes('ownership.generation()'),
    'the main subject scope follows the owner generation, not the bare session id')
  assert.ok(scopeProvider.includes('imageScopeMain.key === key'),
    'the MAIN lifetime token is memoized in its own slot (a plain re-render reuses the SAME scope object)')
  assert.ok(scopeProvider.includes('imageScopeChild.key === key'),
    'the CHILD lifetime token is memoized in its own slot, so a child visit never re-mints the main token')
  assert.ok(scopeProvider.includes('sideSurfaceRef?.read()'),
    'the token follows the active Side before the viewed child')
  assert.ok(scopeProvider.includes("side === undefined ? 'child' : 'side'")
    && scopeProvider.includes('getViewerGeneration()'),
    'a Side lifetime is keyed by its generation/session id, distinct from the child slot')
  // The loader itself must key bytes/in-flight/errors by the captured scope.
  const loader = readFileSync(new URL('../../src/client/media/image/loader.ts', import.meta.url), 'utf8')
  assert.ok(loader.includes('private scopeOf(scope: unknown): LoaderScope'),
    'the loader resolves one state scope per CALLER-PASSED scope')
  assert.ok(!loader.includes('captureContext'),
    'the loader must never resolve an ambient subject itself')
  assert.ok(loader.includes('get(ref: ImageAttachmentRefLike, scope?: unknown)'),
    'every state read takes the owning presentation\'s scope explicitly')
  assert.ok(loader.includes('subscribe(attachmentId: string, listener: () => void, scope?: unknown)'),
    'the SUBSCRIBER identity is scoped too, so a sibling scope\'s settle never wakes it')
  // The renderer samples the presentation scope ONCE per component construction
  // and the component keeps it: no ambient re-resolution on any read path.
  const appTypes = readFileSync(new URL('../../src/tui/app/types.ts', import.meta.url), 'utf8')
  assert.ok(appTypes.includes('imageScope?: () => unknown'),
    'the renderer receives the presentation-scope provider')
  const projectionController = readFileSync(
    new URL('../../src/tui/surface/transcript/projection-controller.ts', import.meta.url),
    'utf8',
  )
  assert.ok(projectionController.includes('this.imageScope?.(),'),
    'the scope is sampled where the thumbnail is CONSTRUCTED')
  const thumbnail = readFileSync(
    new URL('../../src/tui/components/media/image-thumbnail.ts', import.meta.url),
    'utf8',
  )
  assert.ok(thumbnail.includes('this.loader.get(this.ref, this.scope)'),
    'the component reads through its IMMUTABLE scope')
  assert.ok(thumbnail.includes('this.loader.load(this.ref, this.scope)'),
    'the component loads through its IMMUTABLE scope')
  assert.ok(thumbnail.includes('}, scope)'),
    'the component subscribes through its IMMUTABLE scope')
  // P1 (reviewer ROUND6): the scope must carry the EXACT binding lifetime into the
  // read — a surviving generation label is not enough, because the Remote source
  // would otherwise re-borrow `sessions.binding(id)` and let a retired presentation
  // read through a successor binding.
  assert.ok(scopeProvider.includes('captureTransportToken(sessionId)'),
    'the lifetime token is captured with the scope, once per lifetime')
  const presentation = readFileSync(
    new URL('../../src/app/remote/presentation-source.ts', import.meta.url),
    'utf8',
  )
  assert.ok(presentation.includes('expectedLifetime: RemoteTransportLifetime'),
    'the durable read REQUIRES the owning presentation’s exact lifetime (no ambient fallback)')
  const portType = readFileSync(
    new URL('../../src/app/application-runtime.ts', import.meta.url),
    'utf8',
  )
  assert.ok(portType.includes('export interface RemoteTransportLifetime'),
    'the lifetime is a structural type, not an opaque unknown')
  assert.ok(!/expectedLifetime\?:/u.test(portType),
    'the lifetime argument must never be optional again — the seam itself expresses the invariant')
  assert.ok(!presentation.includes('expectedLifetime?'),
    'the implementation must never accept a missing lifetime')
  const applicationRuntime = readFileSync(
    new URL('../../src/app/application-runtime.ts', import.meta.url),
    'utf8',
  )
  assert.ok(applicationRuntime.includes('expectedLifetime: RemoteTransportLifetime'),
    'the port contract REQUIRES the expected lifetime')
})

test('the permissionCycle authority binds the active Side scope, transport token, and Side writer', () => {
  const cycle = span('permissionCycle: {', 'generation: () => ownership.generation()', bootstrapSource)
  assert.ok(cycle.includes('captureLiveScope: () => activeSurfaceScope.capture()'),
    'Shift+Tab captures the mounted Side scope before the main scope')
  assert.ok(cycle.includes('isScopeCurrent: (scope) => activeSurfaceScope.isCurrent(scope)'),
    'the Side scope currentness route is side-aware')
  assert.ok(cycle.includes("kind: 'side'") && cycle.includes('side.sideSessionId'),
    'the transport token is bound to the exact Side identity')
  assert.ok(cycle.includes('if (sideSurfaceRef?.isActive() === true) return false'),
    'a Main transport token is stale while a Side is displayed')
  assert.ok(cycle.includes('resolveActiveSurfaceWriterTarget(')
    && cycle.includes('sideSurfaceRef!.withSideWriter(side, () =>'),
    'a Side permission apply runs through the Side writer fence')
})

/**
 * M3-6 PR3: the child live-ingress disposer is fault-injected through the REAL
 * owner. The retained child binding must still be released exactly once, the
 * ingress attempt must precede it, and the collected failure must surface
 * after both attempts — a second dispose is inert (the plan's D2 form).
 */
test('child re-folds are serialized, and a refused commit never overwrites the newer fold', async (t) => {
  // C4/§2.5 owner-level barrier: read A is already in flight when a second
  // requirement is coalesced; the FIFO serializes them, A is refused as
  // superseded (writes NOTHING), and only the newer fold commits. Deterministic
  // gates, no sleeps; the held read is released in `t.after` even on failure.
  const writes: Array<{ revision: number; accepted: boolean }> = []
  let releaseA: (() => void) | undefined
  let aStarted: (() => void) | undefined
  const aStartedPromise = new Promise<void>(resolve => { aStarted = resolve })
  let reads = 0
  let capturedSinks: ViewerChildLiveSinks<SessionPresentationEvent> | undefined
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: 'child-1',
    parentSessionId: 'parent-1',
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
    rehydrate: async () => {
      reads += 1
      const revision = reads
      if (revision === 1) {
        // Read A starts and is HELD until the test releases it.
        aStarted?.()
        await new Promise<void>(resolve => { releaseA = resolve })
      }
      return {
        durableEvents: [],
        liveInputs: [],
        activity: 'inactive',
        cwd: '',
        revision,
        commit: (write: () => void): boolean => {
          if (revision === 1) { writes.push({ revision, accepted: false }); return false }
          // A notification already covered by this successful read must be
          // consumed by its acknowledgement, not start a redundant third fold.
          if (revision === 2) capturedSinks?.onWindowRefoldRequired()
          write()
          writes.push({ revision, accepted: true })
          return true
        },
      }
    },
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: (sinks) => {
      capturedSinks = sinks
      return { dispose() {} }
    },
    release: () => {},
  }
  t.onTestFinished(() => { releaseA?.() })
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  const surface = {
    routeSessionEvent: () => {},
    repaint: () => {},
    schedulePaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    app: {
      enterFocusViewerScope: () => {},
      setViewerMode: () => {},
    },
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  let pumpSettled: Promise<void> = Promise.resolve()
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => 'parent-1',
    liveParentSessionId: () => 'parent-1',
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: (_name, run) => { pumpSettled = run() },
  } satisfies ViewerRuntimeDeps<SessionPresentationEvent>)

  await viewer.enterView('child-1', 'child', 'one-shot', 'parent-1', 'inactive')
  assert.equal(reads, 0, 'the open folds the snapshot it already holds (no extra read)')
  assert.ok(capturedSinks !== undefined, 'the child live sinks are captured')
  // Two requirements while read A is held: the pump coalesces them and the FIFO
  // starts no second read before A settles.
  capturedSinks!.onWindowRefoldRequired()
  capturedSinks!.onWindowRefoldRequired()
  await aStartedPromise
  assert.equal(reads, 1, 'read A is in flight; no second read starts')
  releaseA?.()
  await pumpSettled
  assert.deepEqual(writes.map(write => write.accepted), [false, true],
    'the refused older fold wrote nothing; the newer fold committed')
  assert.equal(reads, 2, 'exactly one follow-up read ran (the coalesced requirement)')
  // A genuinely new notification AFTER that acknowledgement is not covered by
  // the old proof and must queue the next fold.
  capturedSinks!.onWindowRefoldRequired()
  await pumpSettled
  assert.equal(reads, 3, 'a post-acknowledgement notification starts one new read')
  assert.deepEqual(writes.map(write => write.accepted), [false, true, true],
    'only the two current proofs commit; the refused older fold wrote nothing')
  viewer.dispose()
})

test('a pending refold from child A cannot retarget a same-id child B or reopened A viewer', async (t) => {
  interface ControlledView {
    readonly view: ViewerChildView<SessionPresentationEvent>
    readonly sinks: { current?: ViewerChildLiveSinks<SessionPresentationEvent> }
    reads: number
    releaseRead?: () => void
    started?: () => void
  }
  const views: ControlledView[] = []
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => {
      let controlled!: ControlledView
      const view: ViewerChildView<SessionPresentationEvent> = {
        childSessionId: 'child-1',
        parentSessionId: 'parent-1',
        snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
        rehydrate: async () => {
          controlled.reads += 1
          if (views.length === 1) {
            controlled.started?.()
            await new Promise<void>(resolve => { controlled.releaseRead = resolve })
          }
          return {
            durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: controlled.reads,
            commit: (write: () => void): boolean => { write(); return true },
          }
        },
        loadOlder: async () => {},
        currentActivity: () => 'inactive',
        subscribe: sinks => {
          controlled.sinks.current = sinks
          return { dispose() {} }
        },
        release: () => {},
      }
      controlled = { view, sinks: {}, reads: 0 }
      views.push(controlled)
      return view
    },
    childWriterSubject: () => undefined,
  }
  let repaints = 0
  const surface = {
    routeSessionEvent: () => {},
    repaint: () => { repaints += 1 },
    schedulePaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    app: {
      enterFocusViewerScope: () => {},
      exitFocusViewerScope: () => {},
      clearNotify: () => {},
      setViewerMode: () => {},
    },
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const pumps: Promise<void>[] = []
  const settlePumps = async (): Promise<void> => {
    while (pumps.length > 0) await pumps.shift()
  }
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => 'parent-1',
    liveParentSessionId: () => 'parent-1',
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: (_name, run) => { pumps.push(run()) },
  } satisfies ViewerRuntimeDeps<SessionPresentationEvent>)
  t.onTestFinished(() => { views[0]?.releaseRead?.() })

  await viewer.enterView('child-1', 'child A', 'one-shot', 'parent-1', 'inactive')
  const a = views[0]!
  const aStarted = new Promise<void>(resolve => { a.started = resolve })
  a.sinks.current!.onWindowRefoldRequired()
  a.sinks.current!.onWindowRefoldRequired()
  await aStarted
  assert.equal(a.reads, 1, 'child A owns the held read')

  assert.equal(viewer.exitView(), true)
  await viewer.enterView('child-1', 'child B', 'one-shot', 'parent-1', 'inactive')
  const b = views[1]!
  const bFolder = viewer.read()!.folder
  repaints = 0
  // The retired callback still fires, but its exact acquired handle is no
  // longer current even though the child Session id is identical.
  a.sinks.current!.onWindowRefoldRequired()
  a.releaseRead?.()
  await settlePumps()
  assert.equal(a.reads, 1, 'the retired child A read is not retried into child B')
  assert.equal(b.reads, 0, 'child A pending work dispatches no child B read')
  assert.equal(viewer.read()!.folder, bFolder, 'child A cannot replace child B fold identity')
  assert.equal(repaints, 0, 'child A cannot repaint the child B surface')

  b.sinks.current!.onWindowRefoldRequired()
  await settlePumps()
  assert.equal(b.reads, 1, 'child B own notification still drives its pump')
  assert.equal(repaints, 1, 'child B current proof commits and repaints once')

  assert.equal(viewer.exitView(), true)
  await viewer.enterView('child-1', 'child A reopened', 'one-shot', 'parent-1', 'inactive')
  const reopenedA = views[2]!
  const reopenedFolder = viewer.read()!.folder
  repaints = 0
  a.sinks.current!.onWindowRefoldRequired()
  await settlePumps()
  assert.equal(reopenedA.reads, 0, 'the original child A callback cannot address a later same-id open')
  assert.equal(viewer.read()!.folder, reopenedFolder, 'the reopened same-id fold keeps its own identity')
  assert.equal(repaints, 0, 'the retired callback cannot repaint the reopened viewer')

  reopenedA.sinks.current!.onWindowRefoldRequired()
  await settlePumps()
  assert.equal(reopenedA.reads, 1, 'the current same-id open accepts its own notification')
  assert.equal(repaints, 1, 'the current same-id proof commits once')
  viewer.dispose()
})

test('a throwing ingress disposer cannot strand the retained child binding', async () => {
  const order: string[] = []
  const ingressError = new Error('ingress dispose failed')
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: 'child-1',
    parentSessionId: 'parent-1',
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: undefined },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: () => ({
      dispose() {
        order.push('ingress')
        throw ingressError
      },
    }),
    release: () => { order.push('release') },
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  const surface = {
    routeSessionEvent: () => {},
    repaint: () => {},
    schedulePaint: () => {},
    refreshPendingInput: () => {},
    // The viewer's admission reads the renderer-neutral capability seam.
    display: displaySeamStub(),
    app: {
      enterFocusViewerScope: () => {},
      setViewerMode: () => {},
    },
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => 'parent-1',
    liveParentSessionId: () => 'parent-1',
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  } satisfies ViewerRuntimeDeps<SessionPresentationEvent>)

  await viewer.enterView('child-1', 'child', 'one-shot', 'parent-1', 'inactive')
  assert.equal(viewer.isViewing(), true)

  assert.throws(() => viewer.dispose(), (error: unknown) => error === ingressError)
  assert.deepEqual(order, ['ingress', 'release'],
    'the binding release runs exactly once after the throwing ingress, and the failure surfaces after both')

  const releases = order.length
  viewer.dispose()
  assert.equal(order.length, releases, 'a second dispose does not re-run either release')
})

test('a viewed child\'s inbox projection re-joins the CHILD pending pane, and a retired viewer callback cannot', async () => {
  let capturedSinks: ViewerChildLiveSinks<SessionPresentationEvent> | undefined
  const refreshedSubjects: Array<string | undefined> = []
  const statusRefreshes = { count: 0 }
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: 'child-1',
    parentSessionId: 'parent-1',
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: sinks => {
      capturedSinks = sinks
      return { dispose() {} }
    },
    release: () => {},
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  // The surface stub records the CURRENT pending subject at each refresh: the
  // contract under test is that the child's projection refresh targets the
  // viewed child, never the parent's queue.
  const holder: { viewer?: { pendingSubjectId(): string | undefined } } = {}
  const surface = {
    routeSessionEvent: () => {},
    repaint: () => {},
    schedulePaint: () => {},
    refreshPendingInput: () => { refreshedSubjects.push(holder.viewer?.pendingSubjectId()) },
    display: displaySeamStub(),
    app: {
      enterFocusViewerScope: () => {},
      exitFocusViewerScope: () => {},
      discardFocusViewerScope: () => {},
      setViewerMode: () => {},
      clearLocalMessages: () => {},
      clearNotify: () => {},
    },
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => 'parent-1',
    liveParentSessionId: () => 'parent-1',
    childView,
    refreshStatus: () => { statusRefreshes.count += 1 },
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  } satisfies ViewerRuntimeDeps<SessionPresentationEvent>)
  holder.viewer = viewer

  await viewer.enterView('child-1', 'research', 'continuable', 'parent-1', 'inactive')
  assert.equal(viewer.isViewing(), true)
  assert.equal(viewer.pendingSubjectId(), 'child-1',
    'a viewed continuable child owns the pending subject while it is displayed')
  assert.ok(capturedSinks !== undefined, 'the child live sinks are captured')
  // The entry refresh is not the fact under test: count only the projection
  // notification that follows.
  refreshedSubjects.length = 0
  statusRefreshes.count = 0
  capturedSinks!.onProjectionsChanged(['tokenUsage'])
  assert.deepEqual(refreshedSubjects, [],
    'an unrelated tokenUsage projection never re-joins the pending pane')
  assert.equal(statusRefreshes.count, 1, 'an unrelated projection still refreshes status')
  capturedSinks!.onProjectionsChanged(['piTuiPerformance'])
  assert.deepEqual(refreshedSubjects, [],
    'a high-frequency performance projection never re-joins the pending pane')
  assert.equal(statusRefreshes.count, 2)
  capturedSinks!.onProjectionsChanged(['tokenUsage', 'inbox'])
  assert.deepEqual(refreshedSubjects, ['child-1'],
    'the child inbox projection change re-joins the pending pane for the CHILD subject')
  assert.equal(statusRefreshes.count, 3, 'the inbox projection also refreshes status')
  // A retired viewer's callback must not refresh the parent's queue after the
  // editor seat returns to the main surface.
  viewer.exitView()
  refreshedSubjects.length = 0
  capturedSinks!.onProjectionsChanged(['inbox'])
  assert.deepEqual(refreshedSubjects, [],
    'a retired child callback cannot refresh the current pending pane')
  viewer.dispose()
})

test('rehydrateViewedChild replaces stale Preparing previews on committed refold and preserves them on refused commit', async () => {
  let capturedSinks: ViewerChildLiveSinks<SessionPresentationEvent> | undefined
  let acceptCommit = false
  const settledEvents = [
    { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"git status"}' } },
    { type: 'step/end', seq: 3, time: 3, data: { turn: 1, step: 1 } },
  ] as unknown as SessionPresentationEvent[]
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: 'child-1',
    parentSessionId: 'parent-1',
    snapshot: { durableEvents: [], liveInputs: [], activity: 'running', cwd: '', revision: 1 },
    rehydrate: async () => ({
      durableEvents: settledEvents,
      liveInputs: [],
      activity: 'running',
      cwd: '',
      revision: 2,
      commit: (write: () => void): boolean => {
        if (!acceptCommit) return false
        write()
        return true
      },
    }),
    loadOlder: async () => {},
    currentActivity: () => 'running',
    subscribe: sinks => {
      capturedSinks = sinks
      return { dispose() {} }
    },
    release: () => {},
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  const surface = {
    routeSessionEvent: () => {},
    repaint: () => {},
    schedulePaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    app: {
      enterFocusViewerScope: () => {},
      setViewerMode: () => {},
    },
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  let pumpSettled: Promise<void> = Promise.resolve()
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => 'parent-1',
    liveParentSessionId: () => 'parent-1',
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: (_name, run) => { pumpSettled = run() },
  } satisfies ViewerRuntimeDeps<SessionPresentationEvent>)

  await viewer.enterView('child-1', 'child', 'one-shot', 'parent-1', 'running')
  capturedSinks!.onLiveInput({
    kind: 'chunk',
    sessionId: 'child-1',
    attemptId: 'att-1',
    turn: 1,
    step: 1,
    time: 10,
    chunk: { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'bash', argumentsDelta: '{"command":"git status"}' },
  })
  assert.equal(viewer.read()!.previews.size, 1, 'live delta populates one Preparing preview')

  acceptCommit = false
  capturedSinks!.onWindowRefoldRequired()
  await pumpSettled
  assert.equal(viewer.read()!.previews.size, 1, 'a refused refold commit leaves existing Preparing previews intact')

  acceptCommit = true
  capturedSinks!.onWindowRefoldRequired()
  await pumpSettled
  assert.equal(viewer.read()!.previews.size, 0, 'a committed refold clears stale Preparing previews whose calls settled in durableEvents')
  viewer.dispose()
})
