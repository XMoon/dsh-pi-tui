/**
 * Continuable subagent viewer image intake: clipboard + pasted-path staging,
 * the composer preview and its `x` removal, image-only prompt dispatch with
 * pin/consume/restore settlement, and live-draft pruning across slots.
 * @module @xmoon76/dsh-pi-tui/subagent-viewer-image-intake.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { createApplicationEvents, type ApplicationEventsDeps } from '../../src/app/surface/application-events.ts'
import { createViewerRuntime, type ViewerChildSource, type ViewerChildView } from '../../src/app/surface/viewer-runtime.ts'
import { createPastedImageIntakeOwner, PASTE_PENDING_NOTICE, type PastedImageIntakeOwner, type PastedImageIntakePort } from '../../src/app/surface/pasted-image-intake.ts'
import { createArtifactsCommands } from '../../src/tui/commands/artifacts.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import type { SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import { TuiApp, type TuiAppEvents } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { pruneUnreferencedDraftAttachments } from '../../src/client/media/draft-attachments.ts'
import { setImageReadForTest, type ImageFileIntake } from '../../src/client/media/image/intake.ts'
import type { ClipboardReadResult } from '../../src/client/clipboard/read.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { SubagentPromptOutcome, SubagentViewerSubmitRequest } from '../../src/runtime/subagent-port.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'

const { started, disposeAll } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeAll()
  setImageReadForTest(undefined)
})

const PARENT = 'session-parent'
const CHILD = 'session-child'
const CHILD2 = 'session-child-2'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

interface MountOptions {
  readonly clipboard?: () => Promise<ClipboardReadResult>
  readonly promptHandler?: (request: SubagentViewerSubmitRequest) => Promise<SubagentPromptOutcome> | SubagentPromptOutcome
}

function mountViewer(options: MountOptions = {}) {
  const vt = new VirtualTerminal(100, 32)
  const images = new DraftImageStore()
  const files = new DraftFileStore()
  const notices: string[] = []
  const promptCalls: SubagentViewerSubmitRequest[] = []
  const clipboardCalls = { count: 0 }
  let clipboardHandler = options.clipboard ?? (async () => ({ kind: 'unsupported' as const }))
  let promptHandler = options.promptHandler
  let archive: 'current' | 'archived' | 'unknown' = 'current'
  let releases = 0
  let active = 0
  let realEvents: TuiAppEvents | undefined
  let pastedOwner: PastedImageIntakeOwner | undefined
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  let app!: TuiApp
  const forwarding: TuiAppEvents = {
    onSubmit: () => {},
    onExit: () => {},
    onSubagentSubmit: request => realEvents?.onSubagentSubmit?.(request),
    onClipboardPaste: () => realEvents?.onClipboardPaste?.(),
    onTerminalPastedPath: receipt => realEvents?.onTerminalPastedPath?.(receipt),
    shouldRememberInput: () => false,
  }
  const pastedPort: PastedImageIntakePort = {
    accept: receipt => pastedOwner?.accept(receipt),
    blocksDelivery: text => pastedOwner?.blocksDelivery(text) ?? false,
  }
  app = new TuiApp(vt, forwarding, {
    draftImagePreviewSource: { values: () => images.values() },
    draftImagePreviewLiveDraft: read => images.setLiveDraftTextSource(read),
    draftImagePreviewReserve: text => images.pinReferenced(text),
    draftImagePreviewUndo: {
      registerUndoOwner: (owner, retireDraftImage) => images.registerUndoOwner(owner, retireDraftImage),
      releaseUndoForOwner: owner => images.releaseUndoForOwner(owner),
      reconcileUndoOwner: (owner, placeholders) => images.reconcileUndoOwner(owner, placeholders),
    },
    terminalPastedPath: pastedPort,
    imageTheme: { fallbackColor: text => text },
  })
  app.start()
  started.add(app)
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => { notices.push(text); originalNotify(text, kind) }

  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async target => {
      const view: ViewerChildView<SessionPresentationEvent> = {
        childSessionId: target.childSessionId,
        parentSessionId: target.parentSessionId,
        snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
        rehydrate: async () => undefined,
        loadOlder: async () => {},
        currentActivity: () => 'inactive',
        subscribe: () => ({ dispose() {} }),
        release: () => {},
      }
      return view
    },
    childWriterSubject: () => undefined,
  }
  const surface = {
    app,
    routeSessionEvent: () => {},
    repaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    restoreMainTranscriptAnchor: () => {},
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  })
  pastedOwner = createPastedImageIntakeOwner({
    drafts: { images, files },
    composer: () => app,
    clientCwd: () => '/tmp',
    imageLimits: () => undefined,
    lifecycle: {
      generation: () => 1,
      currentSessionId: () => PARENT,
      isCleanedUp: () => false,
      runOwned: (label, task, owned) => {
        runOwned(label, task, { diag, sessionId: owned.sessionId, onError: owned.onError })
      },
    },
  })
  const deps = {
    surface: {
      app,
      display: { getViewerGeneration: () => app.getViewerGeneration() },
      composer: app,
      handleTerminalFocus: () => {},
      noteUserInput: () => {},
      openTasksBrowser: () => {},
    },
    viewer,
    settings: { busyEnter: () => false },
    archiveEligibility: () => archive,
    submission: {
      composerHoldActive: () => false,
      beginClientWrite: () => {
        active += 1
        let released = false
        return () => {
          if (released) return
          released = true
          active -= 1
          releases += 1
        }
      },
    },
    drafts: { images, files },
    client: {
      readClipboardImage: () => {
        clipboardCalls.count += 1
        return clipboardHandler()
      },
    },
    imageLimits: () => undefined,
    pastedImageIntake: pastedOwner,
    subagentDelivery: {
      queueSubjectFor: () => ({ session: { id: CHILD } }),
      pendingInputReader: { snapshot: () => ({ running: false, items: [] }) as never },
      writer: {
        prompt: async () => { throw new Error('unexpected writer prompt') },
        updateQueue: async () => ({ kind: 'committed' as const }),
      },
      writerSection: async <T,>(task: () => Promise<T>) => await task(),
      subagent: {
        prompt: async (request: SubagentViewerSubmitRequest): Promise<SubagentPromptOutcome> => {
          promptCalls.push(request)
          return promptHandler === undefined ? { kind: 'ok', messageId: 'msg-1' } : await promptHandler(request)
        },
      },
      hostFile: { canonicalizeMentions: async (_scope: unknown, text: string) => text },
    },
    lifecycle: {
      isCleanedUp: () => false,
      requestExit: () => {},
      liveAgent: () => ({ session: { id: PARENT } }),
      generation: () => 1,
      currentSessionId: () => PARENT,
      navigationEpoch: () => 0,
      signal: () => new AbortController().signal,
      runOwned: (label: string, task: () => unknown, owned?: Record<string, unknown>) => {
        runOwned(label, task, { diag, ...(owned ?? {}) } as never)
      },
    },
  }
  const inert: unknown = new Proxy(function () {}, {
    get: (_target, key) => key === 'then' ? undefined : inert,
    apply: () => inert,
  })
  const full = new Proxy(deps as object, {
    get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : inert,
  }) as unknown as ApplicationEventsDeps
  realEvents = createApplicationEvents(full).events
  return {
    vt, app, images, files, notices, clipboardCalls, promptCalls, viewer, events: realEvents,
    get active() { return active },
    get releases() { return releases },
    get archived() { return archive },
    setArchive(state: 'current' | 'archived' | 'unknown') { archive = state },
    setClipboard(handler: () => Promise<ClipboardReadResult>) { clipboardHandler = handler },
    setPromptHandler(handler: ((request: SubagentViewerSubmitRequest) => Promise<SubagentPromptOutcome> | SubagentPromptOutcome) | undefined) {
      promptHandler = handler
    },
    async enter(childId = CHILD, mode: 'continuable' | 'one-shot' = 'continuable', depth?: number): Promise<void> {
      await viewer.enterView(childId, 'child', mode, PARENT, 'inactive', depth)
      await vt.waitForRender()
    },
    addImage(name = 'shot.png') {
      return images.add({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name })
    },
  }
}

test('clipboard paste stages into the child draft, renders the viewer preview, and x removes only the child occurrence', async () => {
  const h = mountViewer({
    clipboard: async () => ({ kind: 'image', bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100 }),
  })
  h.app.setDraft('main text')
  await h.enter()
  h.app.setEditorText('child text ')
  await h.vt.waitForRender()

  // Ctrl+V in the interactive viewer reaches the clipboard intake (the viewer
  // no longer blocks pasteMedia; one-shot/nested are covered below).
  h.vt.sendInput('\x16')
  await vi.waitFor(() => assert.equal(h.images.size(), 1))
  const image = h.images.values()[0]!
  assert.equal(h.app.getDraft(), `child text ${image.placeholder} `)
  assert.equal(h.app.mainDraft(), 'main text', 'the parked main draft is untouched')
  assert.ok(h.notices.some(text => text.includes(`attached ${image.placeholder}`)))

  // Fullscreen preview band renders the child's image and its x control.
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  const lines = h.vt.getViewport().join('\n').split('\n')
  const labelRow = lines.findIndex(line => line.includes(`#${image.id}/1`))
  assert.notEqual(labelRow, -1, `the preview identity is painted:\n${h.vt.getViewport().join('\n')}`)
  const labelText = lines[labelRow]!.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(labelText.trimEnd().endsWith('x'), `the x control is on the identity row:\n${labelText}`)
  // The x hit sits on the far-right cell (column 100).
  h.vt.sendInput(`\x1b[<0;100;${labelRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;100;${labelRow + 1}m`)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'child text ', 'x removes the child occurrence')
  assert.equal(h.app.mainDraft(), 'main text', 'x never mutates the main draft')
  assert.equal(h.images.size(), 1, 'the removed image stays as an undo lease')
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
})

test('viewer image-only submit sends image content, pins during dispatch, consumes on sent and preserves the draft on rejection', async () => {
  let outcome: SubagentPromptOutcome = { kind: 'ok', messageId: 'msg-1' }
  let pinDuringDispatch: boolean | undefined
  let pinAtRestore: boolean | undefined
  let h!: ReturnType<typeof mountViewer>
  h = mountViewer({
    promptHandler: () => {
      pinDuringDispatch = h.images.isPinned(image.id)
      return outcome
    },
  })
  const image = h.addImage()
  await h.enter()
  h.app.setEditorText(image.placeholder)
  await h.vt.waitForRender()
  const originalSetEditorText = h.app.setEditorText
  h.app.setEditorText = function (text: string) {
    if (text.includes(image.placeholder)) pinAtRestore = h.images.isPinned(image.id)
    return originalSetEditorText.call(this, text)
  }
  try {
    // Rejection (`subagent/attachment-invalid` classified by the port as a
    // rejected reason error) restores the draft and preserves the bytes.
    outcome = { kind: 'rejected', reason: { kind: 'error', message: 'Attachment rejected by the Host' } }
    h.app.submitDraft('enter')
    await vi.waitFor(() => assert.equal(h.releases, 1))
    assert.equal(pinDuringDispatch, true, 'the image is pinned while the prompt is in flight')
    assert.equal(pinAtRestore, true, 'restore runs before the business pin is released')
    assert.equal(h.promptCalls.length, 1)
    assert.equal(h.app.getDraft(), image.placeholder, 'the rejected child draft is restored exactly')
    assert.notEqual(h.images.get(image.id), undefined, 'the staged bytes survive for a retry')
    assert.ok(h.notices.some(text => text.includes('Attachment rejected by the Host')))

    // Retry: the same placeholder again produces an image-only content part,
    // and the accepted prompt consumes exactly the submitted image.
    h.app.setEditorText(image.placeholder)
    await h.vt.waitForRender()
    outcome = { kind: 'ok', messageId: 'msg-2' }
    h.app.submitDraft('enter')
    await vi.waitFor(() => assert.equal(h.releases, 2))
    assert.equal(h.promptCalls.length, 2)
    const content = h.promptCalls[1]!.content
    assert.deepEqual(content, [{
      type: 'image',
      mediaType: 'image/png',
      data: Buffer.from(PNG_BYTES).toString('base64'),
      name: 'shot.png',
    }], 'image-only submits carry only the image part (no empty text part)')
    assert.equal(h.images.get(image.id), undefined, 'sent consumes the submitted image')
    assert.equal(h.app.getDraft(), '', 'the accepted prompt keeps the child draft empty')
  } finally {
    h.app.setEditorText = originalSetEditorText
  }
})

test('an indeterminate viewer prompt restores nothing and leaves concurrently needed images intact', async () => {
  let outcome: SubagentPromptOutcome = { kind: 'indeterminate', message: 'carrier lost' }
  const h = mountViewer({ promptHandler: () => outcome })
  const image = h.addImage()
  await h.enter()
  h.app.setEditorText(image.placeholder)
  await h.vt.waitForRender()
  h.app.submitDraft('enter')
  await vi.waitFor(() => assert.equal(h.releases, 1))
  assert.equal(h.app.getDraft(), '', 'an indeterminate delivery is never restored as unsent')
  assert.notEqual(h.images.get(image.id), undefined, 'indeterminate does not consume the image')
  assert.equal(h.images.consume(image.id), true, 'indeterminate released the business pin (consume is not blocked)')
  assert.ok(h.notices.some(text => text.includes('unconfirmed')))
})

test('archive refusal restores the image draft before releasing its pin and dispatches nothing', async () => {
  let pinAtRestore: boolean | undefined
  const h = mountViewer()
  const image = h.addImage()
  await h.enter()
  h.app.setEditorText(image.placeholder)
  await h.vt.waitForRender()
  const originalSetEditorText = h.app.setEditorText
  h.app.setEditorText = function (text: string) {
    if (text.includes(image.placeholder)) pinAtRestore = h.images.isPinned(image.id)
    return originalSetEditorText.call(this, text)
  }
  try {
    h.setArchive('archived')
    h.app.submitDraft('enter')
    assert.equal(h.promptCalls.length, 0, 'archived child dispatches no prompt')
    assert.equal(h.app.getDraft(), image.placeholder, 'archive refusal restores the exact draft')
    assert.equal(pinAtRestore, true, 'restore precedes pin release')
    assert.notEqual(h.images.get(image.id), undefined)
    assert.equal(h.images.consume(image.id), true, 'the refused dispatch left no submission pin behind')
    assert.ok(h.notices.includes('Session archived — resolve or unarchive'))
  } finally {
    h.app.setEditorText = originalSetEditorText
  }
})

test('all live drafts protect staged images from attach-time pruning across the main, active and stashed child slots', async () => {
  const h = mountViewer()
  const main = h.images.add({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'main.png' })
  const first = h.images.add({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'first.png' })
  const second = h.images.add({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'second.png' })
  h.app.setDraft(main.placeholder)
  await h.vt.waitForRender()
  await h.enter(CHILD)
  h.app.setEditorText(first.placeholder)
  await h.vt.waitForRender()
  await h.enter(CHILD2)
  h.app.setEditorText(second.placeholder)
  await h.vt.waitForRender()
  assert.deepEqual(new Set(h.app.getAllLiveDrafts()), new Set([main.placeholder, first.placeholder, second.placeholder]))
  const liveText = (h.app as unknown as { draftImageLiveText(): string }).draftImageLiveText()
  assert.ok(liveText.includes(main.placeholder)
    && liveText.includes(first.placeholder)
    && liveText.includes(second.placeholder),
  'the store live-draft classifier sees every draft slot')
  pruneUnreferencedDraftAttachments(h.app.getAllLiveDrafts(), h.images, h.files)
  assert.equal(h.images.size(), 3, 'no unpinned draft referenced by any live slot is pruned')

  // Remove the active child draft and let prune drop only that unreferenced image.
  h.app.setDraft('')
  await h.vt.waitForRender()
  assert.deepEqual(new Set(h.app.getAllLiveDrafts()), new Set([main.placeholder, first.placeholder]))
  const extra = h.images.add({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'extra.png' })
  pruneUnreferencedDraftAttachments(h.app.getAllLiveDrafts(), h.images, h.files)
  assert.equal(h.images.get(extra.id), undefined, 'an image no live draft references is pruned')
  assert.notEqual(h.images.get(main.id), undefined, 'the parked main image stays protected')
  assert.notEqual(h.images.get(first.id), undefined, 'the stashed sibling-child image stays protected')
  assert.notEqual(h.images.get(second.id), undefined, 'an undo-referenced image stays retained')
})

test('sending one child image consumes only its image and preserves parent and sibling slot images', async () => {
  const h = mountViewer({ promptHandler: () => ({ kind: 'ok', messageId: 'msg-1' }) })
  const main = h.addImage('main.png')
  const first = h.addImage('first.png')
  const second = h.addImage('second.png')
  h.app.setDraft(main.placeholder)
  await h.vt.waitForRender()
  await h.enter(CHILD)
  h.app.setEditorText(first.placeholder)
  await h.vt.waitForRender()
  await h.enter(CHILD2)
  h.app.setEditorText(second.placeholder)
  await h.vt.waitForRender()
  h.app.submitDraft('enter')
  await vi.waitFor(() => assert.equal(h.releases, 1))
  assert.equal(h.images.get(second.id), undefined, 'sent consumes only the submitted child image')
  assert.notEqual(h.images.get(main.id), undefined, 'the parked main image survives')
  assert.notEqual(h.images.get(first.id), undefined, 'the sibling child slot image survives')
  assert.equal(h.app.getDraft(), '')
  h.viewer.exitView()
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), main.placeholder, 'the main draft still references its own image')
  await h.enter(CHILD)
  assert.equal(h.app.getDraft(), first.placeholder, 'the sibling child draft still references its own image')
})

test('viewer generation fences an in-flight clipboard read after a viewer switch', async () => {
  let resolveClipboard!: (result: ClipboardReadResult) => void
  let clipboardStarted!: () => void
  const started = new Promise<void>(resolve => { clipboardStarted = resolve })
  const h = mountViewer({
    clipboard: () => new Promise<ClipboardReadResult>(resolve => {
      resolveClipboard = resolve
      clipboardStarted()
    }),
  })
  await h.enter(CHILD)
  h.events.onClipboardPaste!()
  await started
  await h.enter(CHILD2)
  resolveClipboard({ kind: 'image', bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.images.size(), 0, 'the stale clipboard image is never staged')
  assert.equal(h.app.getDraft(), '')
  assert.ok(!h.notices.some(text => text.includes('attached')))
})

test('one-shot viewers never probe the clipboard and ignore the paste intent', async () => {
  const h = mountViewer({
    clipboard: async () => ({ kind: 'image', bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100 }),
  })
  await h.enter(CHILD, 'one-shot')
  h.vt.sendInput('\x16')
  await h.vt.waitForRender()
  assert.equal(h.clipboardCalls.count, 0, 'one-shot viewers keep pasteMedia inert')
  h.events.onClipboardPaste!()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.clipboardCalls.count, 0, 'even a programmatic paste intent is fenced from a one-shot viewer')
  assert.equal(h.images.size(), 0)
})

test('pasted image paths stage in the interactive viewer, block submission while pending, and drop after a viewer switch', async () => {
  let resolveRead: ((value: ImageFileIntake) => void) | undefined
  let readStarted!: () => void
  let started = new Promise<void>(resolve => { readStarted = resolve })
  setImageReadForTest(async (rawPath) => {
    readStarted()
    return await new Promise<ImageFileIntake>(resolve => { resolveRead = resolve })
  })
  const h = mountViewer()
  await h.enter()
  h.vt.sendInput('\x1b[200~/tmp/fake-image.png \x1b[201~')
  await started
  assert.equal(h.app.getDraft(), '/tmp/fake-image.png ', 'the terminal pasted the path as editable text')
  h.app.submitDraft('enter')
  assert.equal(h.promptCalls.length, 0, 'a pending pasted path refuses submission')
  assert.ok(h.notices.includes(PASTE_PENDING_NOTICE))
  assert.equal(h.app.getDraft(), '/tmp/fake-image.png ', 'the refusal keeps the live draft')

  // Switch children before the read settles: the viewer-generation receipt
  // fence must drop the stale conversion and leave no placeholder.
  await h.enter(CHILD2)
  resolveRead!({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'fake-image.png', path: '/tmp/fake-image.png' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.images.size(), 0, 'a stale pasted path stages no image')
  assert.doesNotMatch(h.app.getDraft(), /\[image #/u)

  // Positive control in the replacement viewer: the path now converts.
  started = new Promise<void>(resolve => { readStarted = resolve })
  setImageReadForTest(async () => {
    readStarted()
    return await new Promise<ImageFileIntake>(resolve => { resolveRead = resolve })
  })
  h.vt.sendInput('\x1b[200~/tmp/fake-image.png \x1b[201~')
  await started
  resolveRead!({ bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100, name: 'fake-image.png', path: '/tmp/fake-image.png' })
  await vi.waitFor(() => assert.equal(h.images.size(), 1))
  assert.match(h.app.getDraft(), /\[image #1 \(800×100\)\]/u)
})

test('viewer attachment intake keeps parked main/sibling images while pruning only unreferenced drafts', async () => {
  const h = mountViewer()
  const mainImage = h.addImage('main.png')
  const siblingImage = h.addImage('sibling.png')
  const extraInline = h.addImage('extra-inline.png')
  h.app.setDraft(mainImage.placeholder)
  await h.vt.waitForRender()
  await h.enter(CHILD)
  h.app.setEditorText(siblingImage.placeholder)
  await h.vt.waitForRender()
  await h.enter(CHILD2)
  h.app.setEditorText('/tmp/inline.png ')
  await h.vt.waitForRender()

  const scope = { sessionId: PARENT } as never
  let registered: {
    readonly name: string
    readonly aliasHandlers?: { readonly image: (invocation: { readonly rawInput: string; readonly signal?: AbortSignal }) => unknown }
  } | undefined
  const commands = createArtifactsCommands({
    runner: {
      app: h.app,
      captureSessionScope: () => scope,
      copyToClipboard: async () => true,
      currentSessionId: PARENT,
      cwd: '/tmp',
      deliveredFilesSnapshot: () => undefined,
      diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
      fileStore: h.files,
      imageStore: h.images,
      imageLimits: () => undefined,
      isSessionScopeCurrent: () => true,
      lastAssistantText: async () => undefined,
      requireLiveSessionScope: async () => ({}) as never,
      sessionTransitionPending: () => false,
      signal: new AbortController().signal,
    } as never,
    app: h.app,
    composer: () => h.app,
    registerOne: () => {},
    registerTuiCommand: (spec) => { registered = spec as typeof registered },
    detach: (_label, task) => { task() },
    notifyOutcome: () => {},
  })
  commands.registerAttach()
  setImageReadForTest(async (rawPath) => ({
    bytes: PNG_BYTES,
    mediaType: 'image/png',
    width: 800,
    height: 100,
    name: rawPath.split('/').at(-1) ?? 'shot.png',
    path: rawPath,
  }))

  // Inline completion path: the accepted fragment becomes the image token.
  commands.inlineAttachmentStager()({
    command: 'image',
    path: '/tmp/inline.png',
    rawDraft: '/tmp/inline.png ',
    span: { start: 0, end: '/tmp/inline.png'.length } as never,
    current: () => true,
    draft: () => h.app.getDraft(),
    commit: (placeholder) => {
      const current = h.app.getDraft()
      if (!current.includes('/tmp/inline.png')) return false
      h.app.setEditorText(current.replace('/tmp/inline.png', placeholder))
      return true
    },
    notify: (message) => { h.notices.push(message) },
  })
  await vi.waitFor(() => assert.match(h.app.getDraft(), /\[image #\d+ \(800×100\)\]/u))
  assert.notEqual(h.images.get(mainImage.id), undefined, 'the parked main image survives inline intake')
  assert.notEqual(h.images.get(siblingImage.id), undefined, 'the sibling child slot image survives inline intake')
  assert.equal(h.images.get(extraInline.id), undefined, 'the unreferenced parked image is pruned by inline intake')

  // Leading `/image` command path also prunes against every live draft.
  const before = h.images.size()
  const extraLeading = h.addImage('extra-leading.png')
  const outcome = await registered!.aliasHandlers!.image({ rawInput: '/tmp/leading.png' })
  assert.deepEqual(outcome, { kind: 'success' })
  await vi.waitFor(() => assert.equal(h.images.size(), before + 1))
  assert.notEqual(h.images.get(mainImage.id), undefined, 'the parked main image survives leading intake')
  assert.notEqual(h.images.get(siblingImage.id), undefined, 'the sibling child slot image survives leading intake')
  assert.equal(h.images.get(extraLeading.id), undefined, 'the unreferenced parked image is pruned by leading intake')
})

test('readonly-nested viewers hide the preview and keep paste/submit inert even with a parked image draft', async () => {
  const h = mountViewer({
    clipboard: async () => ({ kind: 'image', bytes: PNG_BYTES, mediaType: 'image/png', width: 800, height: 100 }),
  })
  const image = h.addImage()
  h.app.setDraft(image.placeholder)
  await h.vt.waitForRender()
  await h.viewer.enterView(CHILD, 'nested', 'continuable', PARENT, 'inactive', 2)
  await h.vt.waitForRender()
  assert.equal(h.viewer.read()?.access, 'readonly-nested')
  assert.equal(h.app.getDraft(), image.placeholder, 'a read-only viewer returns the parked main draft without editing it')
  assert.equal((h.app as unknown as { draftPreviewText(): string }).draftPreviewText(), '',
    'the preview projection stays empty for a readonly-nested viewer')
  assert.equal((h.app as unknown as { draftImagePreviewMaxRows(width: number): number }).draftImagePreviewMaxRows(100), 0)
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  assert.ok(!h.vt.getViewport().join('\n').includes('#1/1'), 'no preview band is painted in a readonly-nested viewer')
  h.vt.sendInput('\x16')
  await h.vt.waitForRender()
  h.events.onClipboardPaste!()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.clipboardCalls.count, 0, 'readonly-nested never probes the clipboard')
  assert.equal(h.images.size(), 1, 'the parked main image is untouched')
  h.app.setFullscreen(false)
})

test('a viewer switch between the preview x press and release retires the stale removal gesture', async () => {
  const h = mountViewer()
  const image = h.addImage()
  h.app.setDraft('main text')
  await h.enter()
  h.app.setEditorText(image.placeholder)
  await h.vt.waitForRender()
  h.app.setFullscreen(true)
  await h.vt.waitForRender()
  const lines = h.vt.getViewport().join('\n').split('\n')
  const labelRow = lines.findIndex(line => line.includes('#1/1'))
  assert.notEqual(labelRow, -1)
  // Press x, then switch viewers before the release.
  h.vt.sendInput(`\x1b[<0;100;${labelRow + 1}M`)
  h.viewer.exitView()
  await h.vt.waitForRender()
  h.vt.sendInput(`\x1b[<0;100;${labelRow + 1}m`)
  await h.vt.waitForRender()
  assert.equal(h.app.getDraft(), 'main text', 'the stale release never edits the restored main draft')
  assert.equal(h.images.get(image.id) !== undefined, true)
  await h.enter()
  assert.equal(h.app.getDraft(), image.placeholder, 'the child slot still holds its untouched draft')
  h.app.setFullscreen(false)
})

test('generic file placeholders stay literal text and are never consumed by viewer image submit', async () => {
  const h = mountViewer({ promptHandler: () => ({ kind: 'ok', messageId: 'msg-1' }) })
  const file = h.files.add({
    name: 'report.pdf',
    byteLength: 123,
    source: {
      type: 'path',
      path: '/tmp/report.pdf',
      fingerprint: { dev: 1n, ino: 2n, size: 123n, mtimeNs: 4n },
    },
  })
  await h.enter()
  h.app.setEditorText(`see ${file.placeholder}`)
  await h.vt.waitForRender()
  h.app.submitDraft('enter')
  await vi.waitFor(() => assert.equal(h.releases, 1))
  assert.equal(h.promptCalls.length, 1)
  assert.deepEqual(h.promptCalls[0]!.content, [{
    type: 'text',
    text: `see ${file.placeholder}`,
  }], 'a generic file placeholder stays literal content, never an image block')
  assert.notEqual(h.files.get(file.id), undefined, 'the generic file store is not consumed by the image-only settlement')
  assert.equal(h.app.getDraft(), '')
})
