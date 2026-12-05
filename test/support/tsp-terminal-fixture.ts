/**
 * The scripted TSP pane as the PROCESS tty, so the REAL composition root can be
 * driven through the official SDK.
 *
 * `installVirtualProcessTerminal` (runner-harness) only routes production
 * `ProcessTerminal` instances — the TSP renderer never uses one: its connector
 * calls the shipped SDK `connect()`, which reads `process.stdin`/`process.stdout`
 * directly. This fixture installs the same scripted pane the live-mount suite
 * uses (probe reply, frame acks under credit flow control, raw-mode recording)
 * as those process streams, so `productionTspConnector` → `connectTspRenderer` →
 * the real `SurfaceRuntime`/`SurfaceLifecycle`/`ExitController` are the ones under
 * test. Nothing here fakes application state: only the tty boundary is simulated.
 * @module test/support/tsp-terminal-fixture
 */

import { EventEmitter } from 'node:events'
import { concatBytes, type Op, type TermInput, type TermOutput } from '@stencil-hq/tern'

import { readTspBlobMessages } from './tsp-blob-wire.ts'

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

/** The official hello reply the pane sends for the DA1 probe. */
const HELLO = {
  r: 'hello',
  v: 1,
  term: 'tern',
  ver: '0.6.2',
  kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool'],
  features: ['flow', 'styles'],
  apc: 65536,
  credits: 2,
  cols: 120,
  cell: { w: 8, h: 17 },
  dark: true,
  reduceMotion: false,
  hour12: false,
}

class FakeInput extends EventEmitter implements TermInput {
  readonly isTTY = true
  isRaw = false
  readonly raw: boolean[] = []
  readonly received: string[] = []
  setRawMode(mode: boolean): void {
    this.isRaw = mode
    this.raw.push(mode)
  }
  type(text: string): void {
    this.emit('data', ENCODER.encode(text))
  }
}
class FakeOutput extends EventEmitter implements TermOutput {
  readonly isTTY = true
  readonly columns = 100
  readonly rows = 30
  readonly chunks: Uint8Array[] = []
  onWrite: ((bytes: Uint8Array) => void) | undefined
  write(data: Uint8Array | string): boolean {
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    this.chunks.push(bytes)
    this.onWrite?.(bytes)
    return true
  }
  text(): string {
    return DECODER.decode(concatBytes(this.chunks))
  }
}

interface WireFrame {
  readonly sf: string
  readonly s: number
  readonly ops: readonly Op[]
}

/** One recorded SDK frame (the wire is the observation point for the
 *  `layer`/`focus` ops; PR3-B B3 extends the pane with this read only). */
export interface TspWireFrame {
  readonly sf: string
  readonly s: number
  readonly ops: readonly Op[]
}

export interface TspPane {
  readonly input: FakeInput
  readonly output: FakeOutput
  /**
   * Bytes delivered in the SAME input chunk as the hello reply — the race shape:
   * the SDK decodes the handshake AND the key in one read, so a legal quit can be
   * consumed before the application ownership transfer.
   */
  queueWithHandshake(bytes: string): void
  /** Hold the handshake reply until {@link releaseHandshake} (a held handshake). */
  holdHandshake(): void
  releaseHandshake(): void
  /** Never answer the probe: the shipped SDK declines after its timeout. */
  decline(): void
  /** Make the FIRST `x` close-frame write throw (the acquired release fails). */
  failCloseWrite(value: unknown): void
  /** Whether the official SDK ever ran its DA1 probe (i.e. connected). */
  probed(): boolean
  /** Successfully RECORDED `x {"id":…,"keep":false}` surface frames (not a
   *  count of Session.close() calls: a failed `x` write is not recorded here). */
  closeFrames(): number
  /**
   * B3-A2: every recorded surface OPEN message (`o`), in order. A renderer that
   * may own more than one surface needs the wire's own open facts — the id, the
   * `mode` and the title — instead of inferring them from frames.
   */
  openSurfaces(): readonly { readonly id: string; readonly mode?: string; readonly title?: string; readonly listen?: boolean }[]
  /** B3-A2: the surface ids whose recorded close frame (`x`) asked `keep:false`. */
  closedSurfaceIds(): readonly string[]
  /** Blob ids sent by the official SDK, in order. */
  blobIds(): readonly string[]
  /** Ordered wire events for each write containing a blob (`b`) or frame (`f`). */
  wireEvents(): readonly { readonly kind: 'blob' | 'frame'; readonly id?: string; readonly frame?: TspWireFrame }[]
  /** Frame ops sent, per surface, in order. */
  frameCount(): number
  /**
   * PR3-B B3: every recorded frame, in order. The WIRE is the observation
   * point for the modal `layer`/`focus` ops — no renderer-local state is read.
   */
  frames(): readonly TspWireFrame[]
  /** Send one raw key byte sequence (the caller owns the encoding, exactly as a
   *  real terminal does). */
  key(sequence: string): void
  /** Send one pane event through the SDK's event channel. */
  event(value: unknown): void
  /**
   * Credit-stall control: while held, a drawn frame is RECORDED but NOT acked, so
   * the SDK's frame credits run out and its next Views are coalesced into the
   * single pending View instead of being sent. `releaseAcks()` then ack the held
   * frames in order, which is what makes the SDK flush its pending View (and any
   * queued operations behind it). This is the only way a headless test can observe
   * the SDK's credit/queue boundary.
   */
  holdAcks(): void
  releaseAcks(): void
  /** The frames drawn so far whose ack is still held. */
  unackedFrames(): readonly TspWireFrame[]
  restore(): void
}

/** Install the scripted pane as `process.stdin`/`process.stdout`.
 * Model cases opt into the native node kinds the B2 layer needs; a case can
 * override the advertised set verbatim (the fail-closed negative). */
export function installTspPane(options: {
  readonly modelPicker?: boolean
  /** Advertise the composer action row's negotiated kinds (the `el` kind —
   *  `styles` is already in the base feature set): a pane without it can never
   *  carry the native composer buttons. */
  readonly composerActions?: boolean
  /**
   * TSP-7 PR-G: advertise the native `input` kind the composer's quick Model /
   * Effort menu searches through. `el` + `styles` alone prove the trigger can
   * paint; a pane without `input` can never carry the search field — exactly
   * like the real client, where the capability belongs to the pane's own set.
   */
  readonly modelQuick?: boolean
  readonly presetPicker?: boolean
  /** M5-W PR-C: advertise the native `/web` page's kinds/scroll. */
  readonly webPicker?: boolean
  readonly sessionBrowser?: boolean
  /**
   * Advertise the temporary Work Details Reader's negotiated surface: the
   * `row`/`text` kinds its document emits (`col` is already in the base
   * vocabulary) and the official `scroll` feature its reading keys address.
   * The Reader is a SECOND SDK surface, so a pane without these cannot present
   * it — exactly like the real client.
   */
  readonly workDetails?: boolean
  /**
   * Advertise the NATIVE IMAGE capability: the `image` kind and the `blobs`
   * feature. A pane without them can never carry a tool-result image, so the
   * capability belongs to the pane's own advertised set (exactly like the
   * real client).
   */
  readonly nativeImages?: boolean
  /** Advertise the NATIVE CHART kind (the PR-D chart projection). */
  readonly nativeChart?: boolean
  /**
   * Advertise the exact kind set the native modal composites paint: the
   * `questions` form and the pieces its same-style safe/Review pages and the
   * native Tool approval really construct (`overlay`/`row`/`text`/`input`/
   * `button`; `tool` and `code` are already in the base vocabulary). A case
   * that wants the LEGACY modal branch must leave this off — that is the
   * fail-closed default, not an accident.
   */
  readonly nativeInteraction?: boolean
  /**
   * TSP I-E: advertise the EXACT kinds and features the native Ctrl+R History
   * card really paints — a `ui.input` query, `el` buttons, and TWO native
   * `scroll` containers — plus its `styles` sheet. A pane without any one of
   * them must be refused the card, so the negative case passes `kinds` or
   * `features` verbatim instead (the fail-closed default, not an accident).
   */
  readonly historySearch?: boolean
  /**
   * T3-B1: advertise the EXACT kinds and features the Session Search card paints
   * — a `ui.input` query, `el` buttons and the `styles` sheet. A pane without any
   * one of them must be refused the card, so the negative case passes `kinds` or
   * `features` verbatim instead (the fail-closed default, not an accident).
   */
  readonly transcriptSearch?: boolean
  /**
   * PR-Q: advertise the native kinds the TSP Queue manager sheet paints — its
   * `picker` (Browse), the modal `overlay` + controlled `editor` (Edit) and
   * `overlay` + `button` (Delete confirmation) plus the `row`/`text`/`col`
   * vocabulary every one of those pages uses. A pane without them is refused
   * the sheet BEFORE the command reaches the handler (fail closed), exactly
   * like the real client.
   */
  readonly queueManager?: boolean
  /** Override the pane's column count (the narrow-composer threshold is a real
   *  product fact: the narrow branch is the ONE honest way to test it). */
  readonly cols?: number
  readonly kinds?: readonly string[]
  readonly features?: readonly string[]
} = {}): TspPane {
  const input = new FakeInput()
  const output = new FakeOutput()
  let probed = false
  let queued = ''
  let mode: 'reply' | 'hold' | 'decline' = 'reply'
  // Armed by value in an OBJECT: `{ value: undefined }` is a legal armed state,
  // so presence never depends on the payload.
  let closeFailure: { readonly value: unknown } | undefined
  let heldReply: (() => void) | undefined
  const closeBodies: string[] = []
  const openBodies: Array<{ readonly id: string; readonly mode?: string; readonly title?: string; readonly listen?: boolean }> = []
  const frameList: TspWireFrame[] = []
  const blobList: string[] = []
  const orderedWireEvents: Array<{ readonly kind: 'blob' | 'frame'; readonly id?: string; readonly frame?: TspWireFrame }> = []
  const unacked: TspWireFrame[] = []
  let acksHeld = false
  let frames = 0
  // The native-kind/feature sets are the pane's own advertised set, exactly like the
  // real client. Model, Preset and Session Browser opt-ins each add only their native
  // picker/Reader kinds; Preset adds `md` for its guide. Reader pages negotiate scroll.
  // The three Details Readers add `kv` because those opt-ins are exactly the panes whose
  // Reader paints its labelled short facts as a grid; a case that must prove the
  // no-`kv` degradation passes `kinds` verbatim instead.
  // A case can override the advertised sets verbatim (fail-closed).
  const native = Array.from(new Set([
    ...(options.modelPicker === true ? ['picker', 'row', 'overlay', 'text', 'kv'] : []),
    ...(options.composerActions === true ? ['el'] : []),
    ...(options.modelQuick === true ? ['input'] : []),
    ...(options.presetPicker === true ? ['picker', 'row', 'overlay', 'text', 'md', 'kv'] : []),
    ...(options.webPicker === true ? ['picker', 'row', 'overlay', 'text'] : []),
    // The native Rename editor is a `field` wrapping an `input`; both are part
    // of the Session Browser's own negotiated set now.
    ...(options.sessionBrowser === true ? ['picker', 'row', 'overlay', 'text', 'kv', 'input', 'field'] : []),
    ...(options.workDetails === true ? ['row', 'text'] : []),
    ...(options.nativeImages === true ? ['image'] : []),
    ...(options.nativeChart === true ? ['chart'] : []),
    ...(options.nativeInteraction === true ? ['questions', 'overlay', 'row', 'text', 'input', 'button', 'scroll'] : []),
    ...(options.historySearch === true ? ['input', 'el', 'scroll', 'row', 'text'] : []),
    ...(options.transcriptSearch === true ? ['input', 'el', 'row', 'text'] : []),
    ...(options.queueManager === true ? ['picker', 'overlay', 'editor', 'button', 'row', 'text', 'el'] : []),
  ]))
  const nativeFeatures = [
    ...(options.presetPicker === true || options.webPicker === true || options.sessionBrowser === true || options.workDetails === true ? ['scroll'] : []),
    ...(options.nativeImages === true ? ['blobs'] : []),
    ...(options.historySearch === true ? ['scroll'] : []),
  ]
  // The History-search case declares a larger APC: this fixture's frame reader
  // folds ONE un-chunked `f` message per frame, and the plan's full-page
  // obligation is a settled page at the source's own 200-row cap. The REAL
  // client's 65536 limit and its chunking belong to the real-pane lanes, never
  // to this scripted pane, so widening it here changes no product behavior.
  const apc = options.historySearch === true ? 4 * 1024 * 1024 : HELLO.apc
  // A `cols` override is NOT a kind/feature override: it keeps the opt-in sets
  // this case asked for. Only an explicit `kinds`/`features` replaces them.
  const hello = options.cols !== undefined || options.kinds !== undefined || options.features !== undefined
    ? {
        ...HELLO,
        ver: '0.7.2',
        apc,
        ...(options.cols === undefined ? {} : { cols: options.cols }),
        kinds: options.kinds ?? [...HELLO.kinds, ...native],
        features: options.features ?? [...HELLO.features, ...nativeFeatures],
      }
    : native.length === 0
      ? HELLO
      : {
          ...HELLO,
          ver: '0.7.2',
          apc,
          kinds: [...HELLO.kinds, ...native],
          features: [...HELLO.features, ...nativeFeatures],
        }

  const reply = (): void => {
    const pending = queued
    queued = ''
    // ONE chunk: the handshake reply and any queued key bytes.
    setTimeout(() => input.type(`\u001b_tsp;r;${JSON.stringify(hello)}\u001b\\\u001b[?62;52;c${pending}`), 1)
  }

  output.onWrite = bytes => {
    const text = DECODER.decode(bytes)
    if (text.includes('\u001b[c')) {
      probed = true
      if (mode === 'decline') return
      if (mode === 'hold') { heldReply = reply; return }
      reply()
      return
    }
    if (closeFailure !== undefined && /\u001b_tsp;x;/.test(text)) {
      // Fail the FIRST close-frame write only: the SDK's own close sequence may
      // write more than once, and a second failure would aggregate instead of
      // rejecting with the EXACT injected value.
      const value = closeFailure.value
      closeFailure = undefined
      throw value
    }
    for (const match of text.matchAll(/\u001b_tsp;x;([\s\S]*?)\u001b\\/g)) closeBodies.push(match[1]!)
    for (const match of text.matchAll(/\u001b_tsp;o;([\s\S]*?)\u001b\\/g)) {
      openBodies.push(JSON.parse(match[1]!) as { readonly id: string; readonly mode?: string; readonly title?: string; readonly listen?: boolean })
    }
    for (const blob of readTspBlobMessages(bytes)) {
      blobList.push(blob.id)
      orderedWireEvents.push({ kind: 'blob', id: blob.id })
    }
    for (const match of text.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
      frames += 1
      const frame = JSON.parse(match[1]!) as WireFrame
      frameList.push(frame)
      orderedWireEvents.push({ kind: 'frame', frame })
      // A real pane acks every frame it drew (credit flow control) — unless the
      // test is deliberately holding the acks to stall the credit.
      const ack = (): void => {
        input.type(`\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`)
      }
      if (acksHeld) unacked.push(frame)
      else setTimeout(ack, 0)
    }
  }

  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin')
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout')
  Object.defineProperty(process, 'stdin', { configurable: true, get: () => input })
  Object.defineProperty(process, 'stdout', { configurable: true, get: () => output })
  // This fake scripted pane answers the DA1 probe, so it must stay on the SDK's
  // non-tmux admission branch: clearing `TMUX` keeps the conditional tmux branch
  // (which asks `tmux show-options @tern-tsp` and never sends DA1) out of the
  // lane. `STY`/`ZELLIJ`/`TERN_TSP=0` are declined outright, and each is truthy
  // even as "0" — the simulated pane IS the tty authority here.
  const declined = ['TMUX', 'STY', 'ZELLIJ', 'TERN_TSP', 'DSH_PI_TUI_RENDERER', 'DSH_PI_TUI_LOG'] as const
  const previousEnv = new Map<string, string | undefined>()
  for (const name of declined) {
    previousEnv.set(name, process.env[name])
    delete process.env[name]
  }

  return {
    input,
    output,
    queueWithHandshake: (bytes: string) => { queued += bytes },
    holdHandshake: () => { mode = 'hold' },
    releaseHandshake: () => { mode = 'reply'; const run = heldReply; heldReply = undefined; run?.() },
    decline: () => { mode = 'decline' },
    failCloseWrite: (value: unknown) => { closeFailure = { value } },
    probed: () => probed,
    closeFrames: () => closeBodies.length,
    openSurfaces: () => [...openBodies],
    closedSurfaceIds: () => closeBodies
      .map(body => JSON.parse(body) as { readonly id?: string; readonly keep?: boolean })
      .filter(body => body.keep === false && typeof body.id === 'string')
      .map(body => body.id as string),
    frameCount: () => frames,
    blobIds: () => blobList,
    wireEvents: () => orderedWireEvents,
    frames: () => frameList,
    key: sequence => { input.type(sequence) },
    event: value => { input.type(`\u001b_tsp;e;${JSON.stringify(value)}\u001b\\`) },
    holdAcks: () => { acksHeld = true },
    releaseAcks: () => {
      acksHeld = false
      for (const frame of unacked.splice(0, unacked.length)) {
        setTimeout(() => input.type(
          `\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`,
        ), 0)
      }
    },
    unackedFrames: () => [...unacked],
    restore: () => {
      for (const [name, value] of previousEnv) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      if (stdinDescriptor === undefined) delete (process as { stdin?: unknown }).stdin
      else Object.defineProperty(process, 'stdin', stdinDescriptor)
      if (stdoutDescriptor === undefined) delete (process as { stdout?: unknown }).stdout
      else Object.defineProperty(process, 'stdout', stdoutDescriptor)
    },
  }
}
