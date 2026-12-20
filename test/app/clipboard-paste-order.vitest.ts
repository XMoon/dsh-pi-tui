/**
 * The Ctrl+V clipboard-paste intent queue of the application-event owner.
 *
 * The REAL `createApplicationEvents` handler is driven through its returned
 * `events.onClipboardPaste()`; only the OS clipboard probe and the injected
 * owner groups it does not touch are controlled. Every case observes the
 * clipboard probe ORDER and the live composer bytes, so a regression that
 * probes twice, commits into a replaced seat, or commits after the owner
 * moved is visible before the final draft is asserted.
 * @module @xmoon76/dsh-pi-tui/clipboard-paste-order.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createApplicationEvents, type ApplicationEventsDeps } from '../../src/app/surface/application-events.ts'
import type { SubmissionComposerPort } from '../../src/app/submission/composer-port.ts'
import type { ClientActions } from '../../src/app/surface/client-actions.ts'
import {
  readClipboardImage,
  type ClipboardEnvironment,
  type ClipboardReadResult,
  type RunCommand,
} from '../../src/client/clipboard/read.ts'
import { ClipboardImageError } from '../../src/domain/media/errors.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { checkImageLimits } from '../../src/client/media/image/intake.ts'
import { expandAttachmentPlaceholders } from '../../src/client/media/attachment/placeholder.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned as runOwnedReal, type OwnedTaskOptions } from '../../src/runtime/process/tasks.ts'

/** One test-controlled clipboard probe. */
interface Probe {
  readonly promise: Promise<ClipboardReadResult>
  resolve(result: ClipboardReadResult): void
  reject(error: unknown): void
}

/** The caret editor double: the PiTui insert semantics the paste handler uses. */
interface RecordingComposer extends SubmissionComposerPort {
  readonly notices: { text: string; kind: 'info' | 'error' | undefined }[]
  readonly inserts: string[]
  caretAt(index: number): void
}

function recordingComposer(initial = ''): RecordingComposer {
  let text = initial
  let caret = initial.length
  const notices: RecordingComposer['notices'] = []
  const inserts: string[] = []
  return {
    notices,
    inserts,
    getDraft: () => text,
    getAllLiveDrafts: () => (text === '' ? [] : [text]),
    setDraft: (next) => { text = next; caret = next.length },
    setEditorText: (next) => { text = next; caret = next.length },
    insertIntoEditor: (value) => {
      inserts.push(value)
      text = `${text.slice(0, caret)}${value}${text.slice(caret)}`
      caret += value.length
    },
    notify: (message, kind) => { notices.push({ text: message, kind }) },
    setSubmitPending: () => {},
    caretAt: (index) => { caret = index },
  }
}

function probeOf(): { probe: Probe; resolve(result: ClipboardReadResult): void; reject(error: unknown): void } {
  let resolve!: (result: ClipboardReadResult) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<ClipboardReadResult>((res, rej) => { resolve = res; reject = rej })
  return { probe: { promise, resolve, reject }, resolve, reject }
}

/** Drain the microtask/macrotask queue up to the next check-phase turn (no
 *  fixed wait: `setImmediate` is the earliest observable turn boundary). */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

interface Harness {
  paste(): void
  /** Script the NEXT clipboard probe (in trigger order). */
  scriptProbe(): Probe
  /** The probe indices that actually started, in start order. */
  readonly started: number[]
  readonly composer: RecordingComposer
  /** Install a replacement composer seat (the same live `surface.composer`
   *  getter returns it from then on). */
  replaceComposer(next: RecordingComposer): void
  readonly seat: { current: RecordingComposer }
  bumpGeneration(): void
  dispose(): void
  readonly store: DraftImageStore
  readonly generation: { value: number }
  readonly sessionId: { value: string | undefined }
  readonly sideId: { value: string | undefined }
  readonly displayGeneration: { value: number }
  setImageLimits(limits: Parameters<typeof checkImageLimits>[2] | undefined): void
  /** PR2/F2: flip the composer's submission hold for the next committed paste. */
  setComposerHold(active: boolean): void
  /** Resolve once every owned paste task (and its classification) settled. */
  drained(): Promise<void>
}

function harness(options: {
  /**
   * A TEST-ONLY classifier override: the REAL `readClipboardImage()` over a
   * scripted OS runner (or a controlled rejection), used to prove the
   * production classification → `runOwned` → composer-notice chain. When
   * omitted the harness keeps its per-intent pre-classified Probe queue.
   */
  readonly probeImplementation?: () => Promise<ClipboardReadResult>
} = {}): Harness {
  const store = new DraftImageStore()
  const fileStore = new DraftFileStore()
  const seat: { current: RecordingComposer } = { current: recordingComposer() }
  const generation = { value: 1 }
  const sessionId: { value: string | undefined } = { value: 'session-a' }
  const sideId: { value: string | undefined } = { value: undefined }
  const displayGeneration = { value: 0 }
  const started: number[] = []
  const probes: Probe[] = []
  /** PR2/F2: the live submission-ownership fact the paste commit re-reads. */
  const submitHold = { active: false }
  const owned: Promise<void>[] = []
  let cleanedUp = false
  let limits: Parameters<typeof checkImageLimits>[2] | undefined
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

  const deps = {
    // The groups the paste handler does not read (the event table requires
    // them, the clipboard path never calls them).
    submission: {
      composerHoldActive: () => submitHold.active,
    } as unknown as ApplicationEventsDeps['submission'],
    viewer: { read: () => undefined } as unknown as ApplicationEventsDeps['viewer'],
    sideSurface: { activeSideSessionId: () => sideId.value } as unknown as ApplicationEventsDeps['sideSurface'],
    status: {} as ApplicationEventsDeps['status'],
    settings: {} as ApplicationEventsDeps['settings'],
    rewind: {} as ApplicationEventsDeps['rewind'],
    subagentDelivery: {} as ApplicationEventsDeps['subagentDelivery'],
    // The composer SEAT is read live: the identity check compares the object
    // this getter returns at trigger time with the one at commit time.
    surface: {
      get composer() { return seat.current },
      app: { getViewerGeneration: () => 0 },
      display: { getViewerGeneration: () => displayGeneration.value },
      handleTerminalFocus: () => {},
      noteUserInput: () => {},
      openTasksBrowser: () => {},
    } as unknown as ApplicationEventsDeps['surface'],
    client: {
      readClipboardImage: (): Promise<ClipboardReadResult> => {
        const index = started.length
        started.push(index)
        if (options.probeImplementation !== undefined) return options.probeImplementation()
        const probe = probes[index]
        if (probe === undefined) throw new Error(`unscripted clipboard probe #${index}`)
        return probe.promise
      },
    } as unknown as ClientActions,
    drafts: { images: store, files: fileStore },
    imageLimits: () => limits,
    lifecycle: {
      // The production wiring invokes the task factory SYNCHRONOUSLY and
      // pre-attaches diagnostics; the test keeps the REAL classifier so an
      // onError notice is observed exactly like production.
      runOwned: <T>(
        label: string,
        task: () => T | Promise<T>,
        options: Omit<OwnedTaskOptions<T>, 'diag'> | undefined,
      ): void => {
        let taskPromise: Promise<T>
        try {
          taskPromise = Promise.resolve(task())
        } catch (error) {
          taskPromise = Promise.reject(error)
        }
        runOwnedReal(label, () => taskPromise, { ...options, diag })
        // Registered AFTER the real chain: the real classifier's `onError`
        // runs inside the settlement handlers, so awaiting this observer proves
        // the classification (and any notice) already happened.
        owned.push(taskPromise.then(() => undefined, () => undefined))
      },
      isCleanedUp: () => cleanedUp,
      requestExit: () => {},
      liveAgent: () => sessionId.value === undefined ? undefined : { session: { id: sessionId.value } },
      generation: () => generation.value,
      currentSessionId: () => sessionId.value,
      navigationEpoch: () => 0,
      signal: () => new AbortController().signal,
    },
  } as unknown as ApplicationEventsDeps

  const events = createApplicationEvents(deps).events
  assert.ok(events.onClipboardPaste !== undefined, 'the owner exposes the Ctrl+V paste intent')
  return {
    started,
    seat,
    store,
    generation,
    sessionId,
    sideId,
    displayGeneration,
    composer: seat.current,
    scriptProbe: () => {
      const scripted = probeOf()
      probes.push(scripted.probe)
      return scripted.probe
    },
    replaceComposer: (next) => { seat.current = next },
    bumpGeneration: () => { generation.value += 1 },
    setImageLimits: (next) => { limits = next },
    setComposerHold: (active) => { submitHold.active = active },
    dispose: () => { cleanedUp = true },
    paste: () => events.onClipboardPaste!(),
    drained: async () => {
      // Two drains: a task may be queued while the first batch settles.
      await Promise.all(owned)
      await Promise.all(owned)
    },
  }
}

const IMAGE_A = { kind: 'image' as const, bytes: new Uint8Array([1, 1, 1, 1]), mediaType: 'image/png' as const, width: 1, height: 1 }
const IMAGE_B = { kind: 'image' as const, bytes: new Uint8Array([2, 2, 2, 2, 2]), mediaType: 'image/png' as const, width: 2, height: 2 }

test('a slow first clipboard image read commits before a later fast paste', async () => {
  const h = harness()
  const first = h.scriptProbe()
  const second = h.scriptProbe()
  h.paste()
  h.paste()
  await flush()
  assert.deepEqual(h.started, [0], 'only the first probe runs while its read is pending')

  first.resolve(IMAGE_A)
  await flush()
  // The commit landed BEFORE the second probe started: the store holds one
  // image and the second probe runs only after that commit.
  assert.deepEqual(h.started, [0, 1], 'the second probe starts only after the first commit')
  assert.equal(h.store.size(), 1)
  const tokenA = h.store.values()[0]!.placeholder
  assert.equal(h.composer.getDraft(), `${tokenA} `, 'the first token is in the draft at the second probe start')

  second.resolve(IMAGE_B)
  await h.drained()
  const drafts = h.store.values()
  assert.deepEqual(drafts.map(draft => draft.bytes.byteLength), [4, 5])
  assert.equal(h.composer.getDraft(), `${drafts[0]!.placeholder} ${drafts[1]!.placeholder} `,
    'tokens land in paste order, each after its own probe')
  assert.equal(h.composer.notices.length, 2, 'each staged image announces itself once')
  assert.deepEqual(h.started, [0, 1], 'each accepted intent probes the clipboard exactly once')
})

test('a first clipboard read failure does not block the second queued paste', async () => {
  const h = harness()
  const first = h.scriptProbe()
  const second = h.scriptProbe()
  h.paste()
  h.paste()
  first.reject(new Error('clipboard probe exploded'))
  second.resolve(IMAGE_B)
  await h.drained()

  assert.deepEqual(h.started, [0, 1], 'the failed intent still ran exactly one probe and the next one ran too')
  assert.equal(h.store.size(), 1, 'the failed intent staged nothing; the second intent staged its image')
  const token = h.store.values()[0]!.placeholder
  assert.equal(h.composer.getDraft(), `${token} `)
  const errors = h.composer.notices.filter(notice => notice.kind === 'error')
  assert.deepEqual(errors, [{ text: 'clipboard probe exploded', kind: 'error' }],
    'exactly one error notice, on the composer that started the failed paste')
  assert.deepEqual(h.composer.notices.filter(notice => notice.kind !== 'error'), [{ text: `attached ${token} — Enter to send`, kind: undefined }],
    'the successful queued paste announces its own token only')
})

test('a session generation change before a queued probe drops its work without reading', async () => {
  const h = harness()
  const first = h.scriptProbe()
  const second = h.scriptProbe()
  h.paste()
  h.paste()
  await flush()
  assert.deepEqual(h.started, [0])
  h.bumpGeneration()
  assert.equal(h.sessionId.value, 'session-a', 'same literal Session on a new generation')
  first.resolve(IMAGE_A)
  await h.drained()

  assert.deepEqual(h.started, [0], 'the queued intent never probed after the generation changed')
  assert.equal(h.store.size(), 0, 'neither intent staged bytes into the new generation')
  assert.equal(h.seat.current.getDraft(), '', 'no token reached the replaced generation draft')
  assert.deepEqual(h.seat.current.notices, [], 'no notice is published to the new generation')
})

test('a session id change without a generation bump rejects stale paste', async () => {
  const h = harness()
  const first = h.scriptProbe()
  h.paste()
  await flush()
  assert.deepEqual(h.started, [0])
  h.sessionId.value = 'session-b'
  assert.equal(h.generation.value, 1)
  first.resolve(IMAGE_A)
  await h.drained()
  assert.equal(h.store.size(), 0)
  assert.deepEqual(h.composer.inserts, [])
  assert.deepEqual(h.composer.notices, [])
})

test('a composer seat replacement without a session id change rejects stale paste', async () => {
  const h = harness()
  const oldSeat = h.seat.current
  const newSeat = recordingComposer()
  const first = h.scriptProbe()
  h.paste()
  await flush()
  h.replaceComposer(newSeat)
  first.resolve(IMAGE_A)
  await h.drained()

  assert.equal(h.sessionId.value, 'session-a', 'the session id never changed in this case')
  assert.equal(h.generation.value, 1, 'the generation never changed in this case')
  assert.deepEqual(oldSeat.inserts, [], 'the captured seat receives nothing after replacement')
  assert.equal(newSeat.getDraft(), '', 'the replacement seat never receives the old paste')
  assert.equal(h.store.size(), 0, 'the stale image is not staged at all')
  assert.deepEqual(newSeat.notices, [], 'the replacement seat gets no stale notice')
})

test('a plain text clipboard result inserts at the live cursor without auto-submit or a no-image notice', async () => {
  const h = harness()
  const first = h.scriptProbe()
  h.paste()
  await flush()
  // The user types and moves the caret while the OS read is pending.
  h.seat.current.setEditorText('hello world')
  h.seat.current.caretAt(5)
  first.resolve({ kind: 'text', text: 'PASTED' })
  await h.drained()

  assert.equal(h.seat.current.getDraft(), 'helloPASTED world', 'the paste lands at the CURRENT caret, over nothing')
  assert.deepEqual(h.seat.current.notices, [], 'a text paste never reports "no image"')
  assert.equal(h.store.size(), 0, 'a text paste stages nothing')
  assert.deepEqual(h.seat.current.inserts, ['PASTED'], 'exactly one editor insert, no submit')
})

test('an unsupported or empty clipboard result leaves the draft untouched and reports no spurious error', async () => {
  const h = harness()
  const unsupported = h.scriptProbe()
  const empty = h.scriptProbe()
  h.paste()
  h.paste()
  unsupported.resolve({ kind: 'unsupported' })
  empty.resolve({ kind: 'text', text: '' })
  await h.drained()

  assert.deepEqual(h.started, [0, 1], 'both intents were accepted and probed once each')
  assert.equal(h.seat.current.getDraft(), '')
  assert.deepEqual(h.seat.current.inserts, [])
  assert.deepEqual(h.seat.current.notices, [])
  assert.equal(h.store.size(), 0)
})

test('an oversized clipboard image is rejected without inserting an orphan placeholder and later pastes still proceed', async () => {
  const h = harness()
  h.setImageLimits({
    maxImageBytes: 128,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 1024,
    maxImagePixels: 64,
    maxImageDimension: 32,
    mediaTypes: ['image/png'],
  })
  const oversized = h.scriptProbe()
  h.paste()
  // 256 bytes exceeds the 128-byte deployment cap; the payload itself parses.
  oversized.resolve({ ...IMAGE_B, bytes: new Uint8Array(256) })
  await h.drained()

  assert.equal(h.store.size(), 0, 'the byte-cap rejection stages nothing')
  assert.equal(h.seat.current.getDraft(), '', 'no orphan placeholder is inserted')
  assert.equal(h.seat.current.notices.length, 1, 'the rejection is reported exactly once')
  assert.equal(h.seat.current.notices[0]!.kind, 'error')

  // A later paste still commits normally in the same owner lifetime.
  const later = h.scriptProbe()
  h.paste()
  later.resolve(IMAGE_A)
  await h.drained()
  assert.equal(h.store.size(), 1, 'the following paste stages its own image')
  assert.equal(h.seat.current.getDraft(), `${h.store.values()[0]!.placeholder} `)
  assert.equal(h.seat.current.notices.length, 2, 'the recovered paste announces its own token only')
})

test('a composer insert failure drops the just-staged image and reports the failure once', async () => {
  const h = harness()
  const failing: RecordingComposer = {
    ...recordingComposer(),
    // The editor refuses the token BEFORE the text changes.
    insertIntoEditor: () => { throw new Error('the editor seat refused the insert') },
  }
  h.replaceComposer(failing)
  const probe = h.scriptProbe()
  h.paste()
  probe.resolve(IMAGE_A)
  await h.drained()

  assert.equal(h.store.size(), 0, 'the staged bytes are dropped: no orphan draft outlives the failed token')
  assert.equal(failing.getDraft(), '')
  const errors = failing.notices.filter(notice => notice.kind === 'error')
  assert.deepEqual(errors, [{ text: 'the editor seat refused the insert', kind: 'error' }],
    'the real insert failure is reported once, never hidden')
})

test('clipboard paste never commits or notifies after owner disposal', async () => {
  // The probe SETTLES after disposal in both directions: a resolve must not
  // commit, a rejection must not reach the error notice.
  for (const settlement of ['resolve', 'reject'] as const) {
    const h = harness()
    const pending = h.scriptProbe()
    h.paste()
    await flush()
    assert.deepEqual(h.started, [0], `${settlement}: the probe is in flight`)
    h.dispose()
    if (settlement === 'resolve') pending.resolve(IMAGE_A)
    else pending.reject(new Error('probe failed after disposal'))
    await h.drained()

    assert.equal(h.store.size(), 0, `${settlement}: a disposed owner stages nothing`)
    assert.equal(h.seat.current.getDraft(), '', `${settlement}: a disposed owner never writes the composer`)
    assert.deepEqual(h.seat.current.notices, [], `${settlement}: a disposed owner never publishes a notice`)
  }
  // A queued intent created before disposal never probes afterwards.
  const queued = harness()
  const first = queued.scriptProbe()
  queued.scriptProbe()
  queued.paste()
  queued.paste()
  await flush()
  queued.dispose()
  first.resolve(IMAGE_A)
  await queued.drained()
  assert.deepEqual(queued.started, [0], 'a disposed owner starts no further clipboard probe')
  assert.equal(queued.store.size(), 0)
})

test('a committed clipboard image token is consumed by ordinary message preparation', async () => {
  // The C2 chain: the REAL paste handler -> ONE OS probe -> generation/seat
  // fence -> live draft prune -> store add -> caret insert -> the SAME
  // placeholder/store an ordinary submission preparation consumes.
  const h = harness()
  h.seat.current.setEditorText('look at this')
  h.seat.current.caretAt(4)
  const probe = h.scriptProbe()
  h.paste()
  probe.resolve({ ...IMAGE_A, bytes: new Uint8Array(33) })
  await h.drained()

  const draft = h.store.values()[0]!
  assert.equal(h.seat.current.getDraft(), `look${draft.placeholder}  at this`,
    'the canonical token (with its trailing separator) landed at the caret the user left')
  const segments = expandAttachmentPlaceholders(h.seat.current.getDraft(), h.store)
  assert.equal(segments.filter(segment => segment.type === 'image').length, 1,
    'placeholder expansion consumes the clipboard image the handler staged')
  assert.deepEqual(segments.filter(segment => segment.type === 'text').map(segment => segment.text),
    ['look', '  at this'], 'the surrounding text keeps its order around the resolved image')
})

// ── PR2/F2: a held Composer owns the document (no orphan image drafts) ─────

test('PR2: a held composer skips the clipboard probe entirely', async () => {
  const h = harness()
  h.setComposerHold(true)
  h.scriptProbe()
  h.paste()
  await h.drained()
  assert.deepEqual(h.started, [], 'no OS clipboard probe may run for a held composer')
  assert.equal(h.store.size(), 0, 'no image bytes enter the draft store')
  assert.deepEqual(h.composer.inserts, [], 'no placeholder is inserted')
  assert.deepEqual(h.composer.notices, [], 'no "attached" notice is announced')
  h.dispose()
})

test('PR2: a paste started BEFORE the hold that settles during it creates no draft, insert or notice', async () => {
  const h = harness()
  const probe = h.scriptProbe()
  h.paste()
  await flush()
  assert.deepEqual(h.started, [0], 'the probe started before the hold')
  // The read settles AFTER the submission hold began: the commit segment must
  // re-read the ownership and drop the result (no orphan bytes/placeholder).
  h.setComposerHold(true)
  probe.resolve({ kind: 'image', bytes: Buffer.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2 })
  await h.drained()
  assert.equal(h.store.size(), 0, 'the clipboard bytes never become a draft')
  assert.deepEqual(h.composer.inserts, [], 'the draft never receives a placeholder')
  assert.deepEqual(h.composer.notices, [], 'no success notice without a placeholder')
  h.dispose()
})

test('PR2: the same paste settles normally once the hold is released before the commit', async () => {
  const h = harness()
  const probe = h.scriptProbe()
  h.paste()
  await flush()
  h.setComposerHold(true)
  h.setComposerHold(false)
  probe.resolve({ kind: 'image', bytes: Buffer.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2 })
  await h.drained()
  assert.equal(h.store.size(), 1, 'a released composer admits the image')
  assert.equal(h.composer.inserts.length, 1, 'the placeholder lands')
  assert.equal(h.composer.notices.length, 1, 'the success notice follows the placeholder')
  h.dispose()
})

// ── the REAL clipboard classifier feeding the real application-event sink ──

/** A tiny valid PNG header (1×1). */
function pngBytes(): Buffer {
  const bytes = Buffer.alloc(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  bytes.writeUInt32BE(1, 16)
  bytes.writeUInt32BE(1, 20)
  return bytes
}

const WAYLAND_ENV: ClipboardEnvironment = {
  platform: 'linux',
  env: { WAYLAND_DISPLAY: 'wayland-0' },
  exists: () => true,
}

/** A scripted Wayland OS clipboard: its type list advertises image/png and the
 * requested payload is the given bytes. */
function waylandClipboard(payload: Buffer): RunCommand {
  return (async (_command: string, args: readonly string[]) => {
    if (args.includes('--list-types')) {
      return { stdout: Buffer.from('text/plain\nimage/png'), stderr: Buffer.alloc(0), code: 0 }
    }
    return { stdout: payload, stderr: Buffer.alloc(0), code: 0 }
  }) as unknown as RunCommand
}

test('an advertised invalid image is classified by the REAL reader and reports exactly one error notice', async () => {
  // Source → decision → sink: the production readClipboardImage() runs over
  // scripted OS bytes, its ClipboardImageError crosses the existing runOwned
  // classifier, and the captured current composer receives exactly one notice.
  const h = harness({
    probeImplementation: () => readClipboardImage(
      waylandClipboard(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])),
      WAYLAND_ENV,
    ),
  })
  h.paste()
  await h.drained()

  assert.deepEqual(h.started, [0], 'the OS clipboard was probed exactly once')
  assert.deepEqual(h.composer.notices, [{
    text: 'Clipboard image data is invalid or unsupported. Supported: PNG, JPEG, WebP, GIF.',
    kind: 'error',
  }], 'the real classification reaches the captured composer exactly once')
  assert.equal(h.store.size(), 0, 'no image draft is staged')
  assert.equal(h.composer.getDraft(), '', 'no placeholder is inserted')
  assert.deepEqual(h.composer.inserts, [], 'the editor is untouched')
})

test('a failed image classification does not block the next queued paste, which stages its own image', async () => {
  let probe = 0
  const h = harness({
    probeImplementation: () => {
      probe += 1
      return probe === 1
        ? readClipboardImage(waylandClipboard(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])), WAYLAND_ENV)
        : readClipboardImage(waylandClipboard(pngBytes()), WAYLAND_ENV)
    },
  })
  h.paste()
  h.paste()
  await h.drained()

  assert.deepEqual(h.started, [0, 1], 'each intent probed the OS exactly once, in FIFO order')
  assert.equal(h.store.size(), 1, 'only the valid image is staged (the failed read leaves no orphan draft)')
  const token = h.store.values()[0]!.placeholder
  assert.equal(h.composer.getDraft(), `${token} `, 'the valid queued paste commits its own placeholder')
  const errors = h.composer.notices.filter(notice => notice.kind === 'error')
  assert.deepEqual(errors, [{
    text: 'Clipboard image data is invalid or unsupported. Supported: PNG, JPEG, WebP, GIF.',
    kind: 'error',
  }], 'the failed intent reports once')
  assert.deepEqual(h.composer.notices.filter(notice => notice.kind !== 'error'),
    [{ text: `attached ${token} — Enter to send`, kind: undefined }],
    'the successful intent announces only its own token')
})

test('a failed image classification that settles after the ownership moved reports nothing', async () => {
  for (const move of ['generation', 'composer', 'hold'] as const) {
    const pending = probeOf()
    const h = harness({ probeImplementation: () => pending.probe.promise })
    h.paste()
    await flush()
    assert.deepEqual(h.started, [0], `${move}: the real probe started`)
    if (move === 'generation') h.bumpGeneration()
    else if (move === 'composer') h.replaceComposer(recordingComposer())
    else h.setComposerHold(true)
    pending.reject(new ClipboardImageError(
      'Clipboard image data is invalid or unsupported. Supported: PNG, JPEG, WebP, GIF.',
    ))
    await h.drained()
    assert.equal(h.store.size(), 0, `${move}: no image draft is staged`)
    assert.deepEqual(h.composer.notices, [], `${move}: the old seat receives no stale error`)
    assert.deepEqual(h.seat.current.notices, [], `${move}: the current seat receives no stale error`)
  }
})

test('a macOS confirmed-image write failure is classified by the REAL reader and reports one error notice', async () => {
  const h = harness({
    probeImplementation: () => readClipboardImage(
      (async (_command: string, args: readonly string[]) => {
        const script = args[1] ?? ''
        if (script.includes('writeToFile')) {
          return { stdout: Buffer.from('write-failed'), stderr: Buffer.alloc(0), code: 0 }
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }
      }) as unknown as RunCommand,
      { platform: 'darwin', env: {}, exists: () => true },
    ),
  })
  h.paste()
  await h.drained()

  assert.deepEqual(h.started, [0], 'the OS clipboard was probed exactly once')
  assert.deepEqual(h.composer.notices, [{
    text: 'Failed to write the clipboard image to a temporary file.',
    kind: 'error',
  }], 'the macOS write failure reaches the captured composer exactly once')
  assert.equal(h.store.size(), 0, 'no image draft is staged')
  assert.equal(h.composer.getDraft(), '', 'the editor is untouched')
})

test('Side Ctrl+V image paste lands while that Side and generation stay current', async () => {
  const h = harness()
  h.sideId.value = 'side-1'
  h.displayGeneration.value = 4
  const probe = h.scriptProbe()
  h.paste()
  await flush()
  assert.deepEqual(h.started, [0])
  probe.resolve({ kind: 'image', bytes: Buffer.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2 })
  await h.drained()
  assert.equal(h.store.size(), 1)
  assert.equal(h.composer.inserts.length, 1)
  assert.equal(h.composer.notices.length, 1)
  h.dispose()
})

test('Side Ctrl+V paste is dropped when the Side id or display generation changes before commit', async () => {
  for (const move of ['side-id', 'display-generation'] as const) {
    const h = harness()
    h.sideId.value = 'side-1'
    h.displayGeneration.value = 4
    const probe = h.scriptProbe()
    h.paste()
    await flush()
    assert.deepEqual(h.started, [0], `${move}: the probe started for the original Side`)
    if (move === 'side-id') h.sideId.value = 'side-2'
    else h.displayGeneration.value = 5
    probe.resolve({ kind: 'image', bytes: Buffer.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2 })
    await h.drained()
    assert.equal(h.store.size(), 0, `${move}: no image draft for the stale paste`)
    assert.deepEqual(h.composer.inserts, [], `${move}: no placeholder written`)
    assert.deepEqual(h.composer.notices, [], `${move}: no stale success notice`)
    h.dispose()
  }
})
