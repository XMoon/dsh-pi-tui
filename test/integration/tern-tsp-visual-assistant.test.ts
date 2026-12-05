/**
 * PR3 end-to-end: a REAL official DSH Session/AgentLoop composes the published
 * visuals through the REAL `SurfaceRuntime` into the REAL mounted TSP renderer
 * and the official SDK surface.
 *
 * The chain under test:
 *
 *     real AgentLoop + ToolRuntime (real `dsh_pi_tui_chart`,
 *     `dsh_pi_tui_svg`, `present_visual` tools)
 *       -> committed official Session events
 *       -> real `TranscriptFolder` + `SurfaceRuntime.repaintTarget`
 *       -> PR1 `collectPublishedVisuals` / PR2 `assistantVisualPresentation`
 *       -> the REAL TSP renderer's display seam
 *       -> PR2 `planVisualPlacement` -> the official SDK `Surface.render`
 *       -> the scripted pane's wire (frames, blobs) and the real input events
 *
 * PRODUCTION PREREQUISITES REPRODUCED: the real Host tool registry/tool bodies,
 * the real Session log, the real fold/window/currentness chain, the real TSP
 * renderer and the shipped SDK surface.
 *
 * TEST STAND-INS / DELIBERATELY ABSENT: the MODEL is a scripted streaming LLM
 * adapter; the TERN CLIENT is a scripted tty (not a physical pane); the
 * CLIENT-LOCAL clipboard is a recorder stand-in for `ClientActions` (that
 * adapter is qualified by its own suites). No Remote path, no physical GUI.
 * @module @xmoon76/dsh-pi-tui/integration/tern-tsp-visual-assistant.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, MessageId, ToolCallId, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'
import { connect as sdkConnect } from '@stencil-hq/tern'
import type { Op, TermInput, TermOutput } from '@stencil-hq/tern'
import { apply as applyVisualTools } from '../../src/app/host/visual-tools.ts'
import { DirectSessionLifecycle } from '../../src/runtime/direct/session-lifecycle-direct.ts'
import {
  createSurfaceRuntime,
  type SurfaceEventRoutingSource,
  type SurfaceRendererMount,
} from '../../src/app/surface/runtime.ts'
import { createVisualEventSnapshotProvider, type VisualEventSnapshotProvider } from '../../src/app/bootstrap/visual-snapshot.ts'
import { asVisualSessionEvents, collectPublishedVisuals, type VisualSessionEvent } from '../../src/domain/visual/publication.ts'
import { visualReference } from '../../src/domain/visual/reference.ts'
import { visualFactLine } from '../../src/domain/visual/visual-facts.ts'
import { assistantVisualPresentation, assistantVisualPresentationRevision, type VisualEventSnapshot } from '../../src/domain/visual/presentation.ts'
import { TranscriptFolder, type TranscriptMessage } from '../../src/transcript.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME } from '../../src/domain/visual/tools.ts'
import type { ChartFact } from '../../src/domain/visual/chart.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { readTspBlobMessages } from '../support/tsp-blob-wire.ts'

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

const CHART = {
  kind: 'bars',
  title: 'Request latency',
  unit: 'ms',
  series: [{ label: 'p50', value: 42 }, { label: 'p99', value: 71 }],
}

const SVG_SOURCE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32">'
  + '<rect width="64" height="32" fill="#3b82f6"/>'
  + '<text x="4" y="20" font-size="12" fill="#ffffff">Gateway</text></svg>'
const SVG = { title: 'Service topology', description: 'Gateway -> App -> Database', svg: SVG_SOURCE }

// ── The scripted Tern pane ──────────────────────────────────────────────────

class FakeInput extends EventEmitter implements TermInput {
  readonly isTTY = true
  isRaw = false
  setRawMode(mode: boolean): void {
    this.isRaw = mode
  }
  type(text: string): void {
    this.emit('data', ENCODER.encode(text))
  }
}

class FakeOutput implements TermOutput {
  readonly isTTY = true
  readonly columns = 120
  readonly chunks: Uint8Array[] = []
  onWrite: ((bytes: Uint8Array) => void) | undefined
  write(data: Uint8Array | string): boolean {
    const bytes = typeof data === 'string' ? ENCODER.encode(data) : data
    this.chunks.push(bytes)
    this.onWrite?.(bytes)
    return true
  }
}

const HELLO = {
  r: 'hello',
  v: 1,
  term: 'tern',
  ver: '0.9.5',
  kinds: ['col', 'row', 'card', 'section', 'md', 'code', 'badge', 'tool', 'text', 'image', 'chart'],
  features: ['flow', 'styles', 'blobs'],
  apc: 65536,
  credits: 4,
  cols: 120,
  cell: { w: 8, h: 17 },
  dark: true,
  reduceMotion: false,
  hour12: false,
}

interface WireFrame {
  readonly sf: string
  readonly s: number
  readonly ops: readonly Op[]
}

class ScriptedTern {
  readonly input = new FakeInput()
  readonly output = new FakeOutput()
  readonly frames: WireFrame[] = []
  readonly blobs: { id: string; mime: string | undefined }[] = []

  constructor() {
    this.output.onWrite = bytes => {
      const text = DECODER.decode(bytes)
      if (text.includes('\u001b[c')) {
        setTimeout(() => this.input.type(`\u001b_tsp;r;${JSON.stringify(HELLO)}\u001b\\\u001b[?62;52;c`), 1)
        return
      }
      for (const blob of readTspBlobMessages(bytes)) {
        this.blobs.push({ id: blob.id, mime: blob.mime })
      }
      for (const match of text.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
        const frame = JSON.parse(match[1] as string) as WireFrame
        this.frames.push(frame)
        setTimeout(() => this.input.type(
          `\u001b_tsp;e;${JSON.stringify({ ev: 'ack', sf: frame.sf, s: frame.s })}\u001b\\`,
        ), 0)
      }
    }
  }

  event(value: unknown): void {
    this.input.type(`\u001b_tsp;e;${JSON.stringify(value)}\u001b\\`)
  }

  key(sequence: string): void {
    this.input.type(sequence)
  }

  surfaceId(): string {
    const frame = this.frames[0]
    assert.ok(frame !== undefined, 'the mounted renderer drew at least one frame')
    return frame.sf
  }
}

interface LiveNode {
  readonly id: string
  readonly kind: string
  readonly props: Record<string, unknown>
  readonly children: LiveNode[]
}

function currentNodes(tern: ScriptedTern): LiveNode[] {
  const live = new Map<string, LiveNode>()
  const insert = (node: { id?: string; k?: string; p?: Record<string, unknown>; c?: readonly unknown[] }, parentId: string | undefined): void => {
    if (typeof node.id !== 'string') return
    const entry: LiveNode = { id: node.id, kind: node.k ?? '', props: { ...(node.p ?? {}) }, children: [] }
    live.set(node.id, entry)
    if (parentId !== undefined) live.get(parentId)?.children.push(entry)
    for (const child of node.c ?? []) insert(child as never, node.id)
  }
  const remove = (id: string): void => {
    const node = live.get(id)
    if (node === undefined) return
    for (const child of [...node.children]) remove(child.id)
    live.delete(id)
  }
  for (const frame of tern.frames) {
    for (const op of frame.ops) {
      if (op[0] === 'add') insert(op[4] as never, op[2] as string | undefined)
      else if (op[0] === 'set') {
        const node = live.get(op[1] as string)
        if (node !== undefined) Object.assign(node.props, op[2] as Record<string, unknown>)
      } else if (op[0] === 'text') {
        const node = live.get(op[1] as string)
        if (node === undefined) continue
        node.props.text = op[2] === 'append'
          ? `${String(node.props.text ?? '')}${String(op[3])}`
          : String(op[3])
      } else if (op[0] === 'del') remove(op[1] as string)
    }
  }
  return [...live.values()]
}

function nodesWhere(tern: ScriptedTern, predicate: (node: LiveNode) => boolean): LiveNode[] {
  return currentNodes(tern).filter(predicate)
}

function figureIds(tern: ScriptedTern): string[] {
  return nodesWhere(tern, node => node.kind === 'col' && node.props['role'] === 'dsh.visual.figure').map(node => node.id)
}

function copyButtonIds(tern: ScriptedTern): string[] {
  return nodesWhere(tern, node => node.kind === 'el' && node.props['role'] === 'dsh.visual.copy').map(node => node.id)
}

function textNodes(tern: ScriptedTern): string[] {
  return nodesWhere(tern, node => node.kind === 'text' && typeof node.props['text'] === 'string')
    .map(node => String(node.props['text']))
}

function badgeTexts(tern: ScriptedTern): string[] {
  return nodesWhere(tern, node => node.kind === 'badge' && typeof node.props['text'] === 'string')
    .map(node => String(node.props['text']))
}

function mdTexts(tern: ScriptedTern): string[] {
  return nodesWhere(tern, node => node.kind === 'md' && typeof node.props['text'] === 'string')
    .map(node => String(node.props['text']))
}

/** The kinds inside the Assistant figure wrappers only (never a Tool card). */
function figureDescendantKinds(tern: ScriptedTern, kind: string): LiveNode[] {
  const out: LiveNode[] = []
  const walk = (node: LiveNode): void => {
    if (node.kind === kind) out.push(node)
    for (const child of node.children) walk(child)
  }
  for (const figure of nodesWhere(tern, node => node.kind === 'col' && node.props['role'] === 'dsh.visual.figure')) walk(figure)
  return out
}

async function until(label: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ── The real Session fixture ────────────────────────────────────────────────

interface ScriptedCall {
  readonly callId: string
  readonly name: string
  readonly args: unknown
}

type StepPlan =
  | { readonly calls: readonly ScriptedCall[] | ((prompt: string) => readonly ScriptedCall[]) }
  | { readonly text: string | ((prompt: string) => string) }

class ScriptedAdapter extends LlmAdapter {
  readonly prompts: string[] = []
  plans: StepPlan[] = []

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: provider }
  }
  override listModels(provider: string): Promise<readonly { provider: string; id: string; name: string }[]> {
    return Promise.resolve([{ provider, id: 'm', name: 'M' }])
  }
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = JSON.stringify(options.messages ?? [])
    this.prompts.push(prompt)
    const plan = this.plans[this.prompts.length - 1]
    if (plan !== undefined && 'calls' in plan) {
      const calls = typeof plan.calls === 'function' ? plan.calls(prompt) : plan.calls
      for (const [index, call] of calls.entries()) {
        const args = JSON.stringify(call.args)
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: ToolCallId(call.callId), name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(call.callId), name: call.name, arguments: args } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = plan !== undefined && 'text' in plan
      ? (typeof plan.text === 'function' ? plan.text(prompt) : plan.text)
      : 'done'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function refsInPrompt(prompt: string): string[] {
  return [...prompt.matchAll(/visual-ref-v2:(sv2_[0-9a-f]{20})/gu)].map(match => match[1] as string)
}

function marker(ref: string): string {
  return `[dsh-visual-${ref}]: <#>`
}

interface RealSession {
  readonly sessionId: string
  readonly adapter: ScriptedAdapter
  readonly provider: string
  readonly ctx: Context
  readonly session: {
    readonly id: string
    readonly seq: number
    readonly header: { readonly isSeeded?: boolean; readonly parentSession?: unknown }
    readonly inheritedEventCount: number
    snapshotEvents(): readonly SessionEvent[]
  }
  run(steps: readonly StepPlan[]): Promise<void>
}

/** Create one REAL production Direct fork child of a Session in the SAME Host context. */
async function forkTspSession(source: RealSession): Promise<RealSession> {
  const lifecycle = new DirectSessionLifecycle(source.ctx as never, async () => ({ setup: () => {} }), undefined, undefined, {
        liveSessionOf: () => undefined,
        formatStat: async () => ({ kind: 'absent' }),
        forkTakenTitles: async () => undefined,
        titleService: {
          rename: (_session, title) => ({ title, eventSeq: 0 }),
          refresh: async () => undefined,
        },
      })
  const result = await lifecycle.fork({ sourceSessionId: source.sessionId })
  assert.equal(result.outcome.kind, 'forked', 'the production Direct fork must settle forked')
  if (result.outcome.kind !== 'forked') throw new Error('unreachable')
  const handle = result.outcome.handle
  const agent = handle.direct?.agent as unknown as {
    followup(message: unknown): void
    whenIdle(): Promise<void>
    session: RealSession['session']
  }
  return {
    sessionId: handle.session.id,
    adapter: source.adapter,
    provider: source.provider,
    ctx: source.ctx,
    session: agent.session,
    async run(steps: readonly StepPlan[]): Promise<void> {
      source.adapter.plans = [...steps]
      source.adapter.prompts.length = 0
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()
    },
  }
}

async function bootRealSession(life: TestLifecycle, label: string): Promise<RealSession> {
  const ctx = new Context()
  life.defer(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {})
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SessionQuerySqlite, { path: ':memory:', openAt: 'never' })
  applyVisualTools(ctx, { enabled: { get: () => true } } as never)
  const sessionId = `${label}-${Math.random().toString(36).slice(2, 10)}`
  const adapter = new ScriptedAdapter()
  const provider = `visual-assistant-${label}`
  ctx.llm.registerAdapter([provider], adapter)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider, model: 'm' }) } as never)
  const handle = await ctx.agents.create({
    sessionId: SessionId(sessionId) as never,
    agentOptions: { provider, model: 'm' },
    setup: () => {},
  })
  const agent = handle.agent as unknown as {
    followup(message: unknown): void
    whenIdle(): Promise<void>
    session: RealSession['session']
  }
  return {
    sessionId,
    adapter,
    provider,
    ctx,
    session: agent.session,
    async run(steps: readonly StepPlan[]): Promise<void> {
      adapter.plans = [...steps]
      adapter.prompts.length = 0
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()
    },
  }
}

// ── The real SurfaceRuntime over the TSP renderer ───────────────────────────

interface TspSurfaceHarness {
  readonly surface: ReturnType<typeof createSurfaceRuntime<SessionEvent>>
  readonly renderer: TspRenderer
  readonly tern: ScriptedTern
  readonly copies: string[]
  readonly fatalErrors: unknown[]
  repaint(): void
  dispose(): Promise<void>
}

async function mountTspSurface(
  session: RealSession,
  folder: TranscriptFolder,
  snapshotFor?: () => VisualEventSnapshot | undefined,
): Promise<TspSurfaceHarness> {
  const tern = new ScriptedTern()
  const copies: string[] = []
  const fatalErrors: unknown[] = []
  const sdkSession = await sdkConnect({ env: {}, input: tern.input, output: tern.output, exitHooks: false, timeout: 500 })
  assert.ok(sdkSession !== null, 'the scripted pane is accepted by the shipped SDK')
  const renderer = mountTspRenderer(sdkSession, {
    requestExit: () => {},
    onFatal: (error) => { fatalErrors.push(error) },
    logError: () => {},
    copyVisual: async (text) => {
      copies.push(text)
      return true
    },
  })
  const rendererMount: SurfaceRendererMount = {
    mount: (binding, statusReader) => {
      // TSP-7 PR-A: this mount drives a REAL TSP renderer, so it installs the
      // read-only status reader and the image binding exactly as production.
      renderer.bindStatusReader(statusReader)
      renderer.bindImages(binding)
      return {
        display: renderer.display,
        taskPresentation: renderer.taskPresentation,
        composer: renderer.composer,
        modelPresentation: renderer.modelPresentation,
        presetPresentation: renderer.presetPresentation,
        sessionBrowserPresentation: renderer.sessionBrowserPresentation,
        interaction: renderer.interaction,
        exitChoice: renderer.exitChoice,
        bindInput: handlers => renderer.bindInput(handlers),
        dispose: () => renderer.dispose(),
      }
    },
    releaseUnmounted: () => renderer.dispose(),
  }
  const controller = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const stats = { apply: () => {} }
  const previews = new Map()
  const presentation = {
    folder: { apply: (events: readonly SessionEvent[]) => folder.apply(events) },
    stats,
    window: controller,
    previews,
    applyToolPreview: () => {},
    refreshRecentPerformanceAvailability: () => {},
  }
  const source: SurfaceEventRoutingSource<SessionEvent> = {
    isCleanedUp: () => false,
    isAttachedSession: candidate => candidate.id === session.sessionId,
    currentSessionId: () => session.sessionId,
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => presentation,
    viewedChildId: () => undefined,
    // This fixture has no Viewer: the source never selects a viewed child, so
    // a viewer path that did get reached must fail loudly instead of reading a
    // fabricated child presentation.
    viewedChild: () => { throw new Error('this fixture has no viewed-child presentation') },
    mainFolder: () => folder,
    viewedChildFolder: () => { throw new Error('this fixture has no viewed-child folder') },
    pendingSubjectId: () => undefined,
    pendingSnapshot: () => undefined,
    submissionEchoes: () => undefined,
    queueTextOf: () => '',
    exitView: () => {},
    refreshStatusCheap: () => {},
    refreshStatusAndWelcome: () => {},
    refreshWorkspaceFacts: () => {},
    applyGoalChange: () => {},
    sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false,
    settleLocalSubmitAck: () => {},
    markSubmitLatency: () => {},
    observeDurableSubmission: () => {},
    observeDirectPendingSubmissionEvent: () => false,
    markContextDirty: () => {},
    refreshContextMeasurement: () => {},
    currentWorkingFromLog: () => false,
    flushTurn: () => {},
    registeredAgentIs: () => false,
    isCurrentOwnerAgent: () => false,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: () => undefined,
    applyViewedChildAssistantInput: () => {},
    applyMainAssistantInput: () => {},
  }
  const surface = createSurfaceRuntime<SessionEvent>({
    tuiVersion: '0.0.0-test',
    notificationPresentation: {
      handleFocusReport: () => {},
      markFocused: () => {},
      focusState: () => 'focused' as const,
      notify: () => {},
      enableFocusReporting: () => {},
      disableFocusReporting: () => {},
    },
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
    visualEventSnapshotFor: snapshotFor ?? ((): VisualEventSnapshot => ({
      session: session.session,
      sessionId: session.sessionId,
      seq: session.session.seq,
      events: asVisualSessionEvents(session.session.snapshotEvents()),
    })),
  })
  surface.attachEventRouting(source)
  surface.start({
    events: { onSubmit: () => {}, onExit: () => {} },
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'full' },
    historySearchSource: { search: () => Promise.reject(new Error('not exercised')) },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: session.sessionId, isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: text => text,
    renderer: rendererMount,
  })
  surface.bindRendererInput()
  return {
    surface,
    renderer,
    tern,
    copies,
    fatalErrors,
    repaint: () => { controller.setTurns(folder.groupedTurns()); surface.repaint() },
    dispose: async () => {
      surface.dispose()
      await surface.whenRendererReleased()
    },
  }
}

function replayEvents(harness: TspSurfaceHarness, folder: TranscriptFolder, events: readonly SessionEvent[]): void {
  for (const event of events) {
    folder.apply([event])
    harness.repaint()
  }
}

/** Every wire id of the committed figure subtrees (roots and descendants). */
function figureSubtreeIds(tern: ScriptedTern): Set<string> {
  const ids = new Set<string>()
  const walk = (node: LiveNode): void => {
    ids.add(node.id)
    for (const child of node.children) walk(child)
  }
  for (const figure of nodesWhere(tern, node => node.kind === 'col' && node.props['role'] === 'dsh.visual.figure')) walk(figure)
  return ids
}

// ── The answer plans ────────────────────────────────────────────────────────

function markerAnswer(before: string, after: string): (prompt: string) => string {
  return prompt => {
    const refs = refsInPrompt(prompt)
    assert.ok(refs.length >= 1, 'the model received the visual reference')
    return `${before}\n\n${refs.map(ref => marker(ref)).join('\n\n')}\n\n${after}`
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

test('a real chart publication reaches the mounted TSP surface and its Copy control copies the final fact', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'chart')
  await session.run([
    { calls: [{ callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART }] },
    {
      calls: prompt => [{
        callId: 'call-present',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: [{ ref: refsInPrompt(prompt)[0] }] },
      }],
    },
    { text: markerAnswer('Before figure.\n\n', '\n\nAfter figure.') },
  ])

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the published chart figure', () => figureIds(harness.tern).length === 1)

    const buttons = copyButtonIds(harness.tern)
    assert.equal(buttons.length, 1, 'the figure painted exactly one Copy control')
    harness.tern.event({
      ev: 'action',
      sf: harness.tern.surfaceId(),
      id: buttons[0] as string,
      act: 'dsh-visual-copy',
    })
    await until('the clipboard write', () => harness.copies.length === 1)
    const payload = JSON.parse(harness.copies[0] as string) as unknown
    assert.deepEqual(payload, {
      version: 1,
      type: 'chart',
      ...CHART,
    })
    await until('the success notice', () => textNodes(harness.tern).includes('Copied chart data'))
    // The tool card is still present beside the Assistant figure.
    assert.equal(nodesWhere(harness.tern, node => node.kind === 'tool').length > 0, true)
    assert.equal(harness.fatalErrors.length, 0)
  } finally {
    await harness.dispose()
  }
})

test('a real chart and SVG publication compose in place with one content-addressed SVG blob', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'both')
  await session.run([
    {
      calls: [
        { callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART },
        { callId: 'call-svg', name: SVG_TOOL_NAME, args: SVG },
      ],
    },
    {
      calls: prompt => [{
        callId: 'call-present',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: refsInPrompt(prompt).map(ref => ({ ref })) },
      }],
    },
    { text: markerAnswer('Latency:\n\n', '\n\nDone.') },
  ])

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the two figures', () => figureIds(harness.tern).length === 2)
    assert.equal(figureDescendantKinds(harness.tern, 'chart').length, 1,
      'the chart figure paints one native chart')
    assert.equal(figureDescendantKinds(harness.tern, 'image').length, 1,
      'the SVG figure paints one native image')
    assert.equal(harness.tern.blobs.length, 1, 'one content-addressed SVG blob is sent')
    assert.equal(harness.tern.blobs[0]?.mime, 'image/svg+xml')

    // Alt+V selects the chart, Alt+C copies it through the same admission.
    harness.tern.key('\u001bv')
    await until('the selection badge', () => badgeTexts(harness.tern).includes('Selected · 1/2'))
    harness.tern.key('\u001bc')
    await until('the chart copy', () => harness.copies.length === 1)
    assert.deepEqual(JSON.parse(harness.copies[0] as string), { version: 1, type: 'chart', ...CHART })
    harness.tern.key('\u001bv')
    await until('the SVG selection', () => badgeTexts(harness.tern).includes('Selected · 2/2'))
    harness.tern.key('\u001bc')
    await until('the SVG copy', () => harness.copies.length === 2)
    assert.equal(harness.copies[1], SVG_SOURCE, 'the raw admitted SVG source is copied verbatim')
    assert.equal(harness.fatalErrors.length, 0)
  } finally {
    await harness.dispose()
  }
})

test('a generated but never published chart stays only in the tool card', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'unpublished')
  await session.run([
    { calls: [{ callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART }] },
    { text: 'The chart is in the tool card.' },
  ])

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the tool card frame', () => nodesWhere(harness.tern, node => node.kind === 'tool').length > 0)
    // PR2: the tool result settles in a later targeted Main op, which can be
    // queued behind an ack. Wait for the actual chart fact, not for the frame
    // that first introduced the running tool card.
    await until('the tool card native chart', () => nodesWhere(harness.tern, node => node.kind === 'chart').length === 1)
    assert.equal(figureIds(harness.tern).length, 0, 'the Assistant owns no unpublished figure')
    assert.equal(copyButtonIds(harness.tern).length, 0)
    assert.equal(harness.tern.blobs.length, 0)
    // The generating result's own Tool card body still carries the drawing fact.
    assert.equal(nodesWhere(harness.tern, node => node.kind === 'chart').length, 1,
      'the tool card keeps its own native chart')
    assert.equal(figureDescendantKinds(harness.tern, 'chart').length, 0)
  } finally {
    await harness.dispose()
  }
})

test('a refused present_visual never reaches the Assistant body', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'refused')
  await session.run([
    { calls: [{ callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART }] },
    {
      calls: () => [{
        callId: 'call-present',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: [{ ref: `sv2_${'f'.repeat(20)}` }] },
      }],
    },
    { text: 'No figure was published.' },
  ])

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the final answer', () => mdTexts(harness.tern).some(text => text.includes('No figure was published.')))
    assert.equal(figureIds(harness.tern).length, 0)
    assert.equal(copyButtonIds(harness.tern).length, 0)
    assert.equal(harness.tern.blobs.length, 0)
  } finally {
    await harness.dispose()
  }
})

test('the published refs are the SAME ones the real PR1 authority derives from the committed log', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'authority')
  await session.run([
    { calls: [{ callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART }] },
    {
      calls: prompt => [{
        callId: 'call-present',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: [{ ref: refsInPrompt(prompt)[0] }] },
      }],
    },
    { text: markerAnswer('', '') },
  ])
  const published = collectPublishedVisuals(
    asVisualSessionEvents(session.session.snapshotEvents()),
  )
  assert.equal(published.length, 1, 'the real log qualifies exactly one publication')
  assert.equal(published[0]?.source.chart?.title, CHART.title)

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the authority figure', () => figureIds(harness.tern).length === 1)
    const figureKey = nodesWhere(harness.tern, node => node.kind === 'col' && node.props['role'] === 'dsh.visual.figure')[0]?.props['key']
    assert.equal(figureKey, `body-visual-${published[0]?.ref}`,
      'the painted figure carries the exact authority ref')
  } finally {
    await harness.dispose()
  }
})

test('a REAL production ordinary fork replays its inherited Chart and SVG into the mounted TSP surface', async (t) => {
  const life = testLifecycle(t)
  const source = await bootRealSession(life, 'tsp-fork')
  await source.run([
    {
      calls: [
        { callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART },
        { callId: 'call-svg', name: SVG_TOOL_NAME, args: SVG },
      ],
    },
    {
      calls: prompt => [{
        callId: 'call-present',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: refsInPrompt(prompt).map(ref => ({ ref })) },
      }],
    },
    { text: markerAnswer('Latency:\n\n', '\n\nDone.') },
  ])
  const child = await forkTspSession(source)
  assert.equal(child.session.header.isSeeded, true)
  assert.equal(child.session.header.parentSession, undefined,
    'the rc1 ordinary fork child is an independent Session with NO parent pointer')
  const childEvents = child.session.snapshotEvents()
  assert.equal(childEvents[child.session.inheritedEventCount]?.type, 'session/end-seed',
    'the official fork marker sits exactly at the child-owned cut')
  assert.deepEqual(
    collectPublishedVisuals(asVisualSessionEvents(childEvents)).map(entry => entry.source.type),
    ['chart', 'svg'],
    'both inherited publications replay immediately from the child’s own log',
  )

  const folder = new TranscriptFolder()
  folder.apply(childEvents)
  // The REAL provider: no ancestry query, no async proof and no second repaint.
  const provider = createVisualEventSnapshotProvider({
    isRemote: () => false,
    mainAgent: () => ({ session: child.session }),
    viewedChildAgent: () => undefined,
  })
  const snapshotFor = (): VisualEventSnapshot | undefined =>
    provider({ subjectKind: 'main', subjectId: child.sessionId })
  const harness = await mountTspSurface(child, folder, snapshotFor)
  try {
    replayEvents(harness, folder, childEvents)
    await until('the two inherited figures', () => figureIds(harness.tern).length === 2)
    assert.equal(figureDescendantKinds(harness.tern, 'chart').length, 1,
      'the inherited chart paints one native chart')
    assert.equal(figureDescendantKinds(harness.tern, 'image').length, 1,
      'the inherited SVG paints one native image')
    assert.equal(harness.tern.blobs.length, 1, 'the one content-addressed SVG blob is sent')

    // The SAME Alt+V/Alt+C path copies the inherited chart fact and SVG bytes.
    harness.tern.key('\u001bv')
    await until('the chart selection', () => badgeTexts(harness.tern).includes('Selected · 1/2'))
    harness.tern.key('\u001bc')
    await until('the inherited chart copy', () => harness.copies.length === 1)
    assert.deepEqual(JSON.parse(harness.copies[0] as string), { version: 1, type: 'chart', ...CHART })
    harness.tern.key('\u001bv')
    await until('the SVG selection', () => badgeTexts(harness.tern).includes('Selected · 2/2'))
    harness.tern.key('\u001bc')
    await until('the inherited SVG copy', () => harness.copies.length === 2)
    assert.equal(harness.copies[1], SVG_SOURCE, 'the inherited SVG source bytes are unchanged')
    assert.equal(harness.fatalErrors.length, 0)
  } finally {
    await harness.dispose()
  }
})

test('an unrelated later turn never re-materializes a committed historical figure', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'stable-figure')
  await session.run([
    { calls: [{ callId: 'call-chart', name: CHART_TOOL_NAME, args: CHART }] },
    {
      calls: prompt => [{
        callId: 'call-present',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: [{ ref: refsInPrompt(prompt)[0] }] },
      }],
    },
    { text: markerAnswer('Before figure.\n\n', '\n\nAfter figure.') },
  ])

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the committed figure', () => figureIds(harness.tern).length === 1)
    const figureSubtree = figureSubtreeIds(harness.tern)
    assert.ok(figureSubtree.size > 0, 'the figure subtree is committed and indexed')
    // The exact fold row that owns the figure sidecar.
    const figureRow = folder.messages().find(
      message => message.kind === 'assistant' && assistantVisualPresentationRevision(message) > 0,
    )
    assert.ok(figureRow !== undefined, 'the production derivation attached a sidecar to the fold row')
    const revisionBefore = assistantVisualPresentationRevision(figureRow)

    // A follow-up turn of the SAME session commits new events (the snapshot
    // grows) but publishes nothing. The PR2 sidecar identity has no committed
    // `seq` part and the publication index keeps ONE stable derivation for
    // content-identical re-reads, so the sidecar revision must NOT advance:
    // that revision is an assistant stamp input, and an advancing one would
    // re-materialize the historical figure row on every unrelated commit.
    const known = session.session.snapshotEvents().length
    const framesBefore = harness.tern.frames.length
    await session.run([{ text: 'a plain follow-up answer with no visuals' }])
    replayEvents(harness, folder, session.session.snapshotEvents().slice(known))
    await until('the follow-up answer', () => mdTexts(harness.tern).some(text => text.includes('a plain follow-up')))

    assert.equal(assistantVisualPresentationRevision(figureRow), revisionBefore,
      'an unrelated session commit never advances the historical figure sidecar')

    const touched = new Set<string>()
    for (const frame of harness.tern.frames.slice(framesBefore)) {
      for (const op of frame.ops) {
        const id = op[1]
        if (typeof id === 'string' && figureSubtree.has(id)) touched.add(id)
      }
    }
    assert.deepEqual([...touched], [], 'no wire op targeted the historical figure subtree')
    assert.equal(figureIds(harness.tern).length, 1, 'the historical figure is still painted')
    assert.equal(harness.fatalErrors.length, 0)
  } finally {
    await harness.dispose()
  }
})

test('a later publication keeps unrelated historical figures at their revision', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'append-figure')
  await session.run([
    { calls: [{ callId: 'call-chart-1', name: CHART_TOOL_NAME, args: { ...CHART, title: 'First chart' } }] },
    {
      calls: prompt => [{
        callId: 'call-present-1',
        name: PRESENT_VISUAL_TOOL_NAME,
        args: { visuals: [{ ref: refsInPrompt(prompt)[0] }] },
      }],
    },
    { text: markerAnswer('First figure.\n\n', '\n\nEnd of first.') },
  ])

  const folder = new TranscriptFolder()
  const harness = await mountTspSurface(session, folder)
  try {
    replayEvents(harness, folder, session.session.snapshotEvents())
    await until('the first figure', () => figureIds(harness.tern).length === 1)
    const firstSubtree = figureSubtreeIds(harness.tern)
    const firstRow = folder.messages().find(
      message => message.kind === 'assistant' && assistantVisualPresentationRevision(message) > 0,
    )
    assert.ok(firstRow !== undefined, 'the first figure row owns a sidecar')
    const revisionBefore = assistantVisualPresentationRevision(firstRow)

    // A LATER turn of the SAME session publishes a second figure. The first
    // figure's display content and authoritative identity are unchanged, so
    // its stable object identity must survive the re-derivation: the first
    // row's sidecar revision never advances and no wire op touches its
    // subtree, even though the whole publication list grew by one entry.
    const known = session.session.snapshotEvents().length
    const framesBefore = harness.tern.frames.length
    const firstRef = refsInPrompt(JSON.stringify(session.session.snapshotEvents()))[0]
    await session.run([
      { calls: [{ callId: 'call-chart-2', name: CHART_TOOL_NAME, args: { ...CHART, title: 'Second chart' } }] },
      {
        calls: prompt => [{
          callId: 'call-present-2',
          name: PRESENT_VISUAL_TOOL_NAME,
          args: { visuals: [{ ref: refsInPrompt(prompt).find(ref => ref !== firstRef) }] },
        }],
      },
      { text: 'Second answer, no marker.' },
    ])
    replayEvents(harness, folder, session.session.snapshotEvents().slice(known))
    await until('the two figures', () => figureIds(harness.tern).length === 2)
    assert.equal(assistantVisualPresentationRevision(firstRow), revisionBefore,
      'appending a figure never advances the unrelated historical sidecar')
    const touched = new Set<string>()
    for (const frame of harness.tern.frames.slice(framesBefore)) {
      for (const op of frame.ops) {
        const id = op[1]
        if (typeof id === 'string' && firstSubtree.has(id)) touched.add(id)
      }
    }
    assert.deepEqual([...touched], [], 'no wire op touched the first figure subtree')
    assert.equal(harness.fatalErrors.length, 0)
  } finally {
    await harness.dispose()
  }
})

// ── The publication-index derivation cost ───────────────────────────────────

const TIMING_EVENTS = 40_000
const TIMING_CHART_PAIRS = 500

/**
 * One committed log with a bounded amount of real derivation work: chart
 * call/result pairs whose facts actually parse (qualification runs) plus
 * plain tool pairs, and NO `present_visual` call (no publication sidecars —
 * this measures ONLY the snapshot derivation path).
 */
function timingEvents(): VisualSessionEvent[] {
  const events: VisualSessionEvent[] = []
  let seq = 0
  const next = (): number => seq++
  events.push({ type: 'turn/start', seq: next(), data: { turn: 7 } })
  for (let index = 0; index < TIMING_CHART_PAIRS; index += 1) {
    events.push({ type: 'step/start', seq: next(), data: { turn: 7, step: index } })
    events.push({
      type: 'assistant/message', seq: next(), data: { turn: 7, step: index, message: { content: [] } },
    })
    const callId = `timing-chart-${index}`
    const ref = visualReference({ turn: 7, stepStartSeq: seq - 1, callId })
    events.push({
      type: 'tool/call', seq: next(), data: { turn: 7, step: index, callId, name: CHART_TOOL_NAME, arguments: JSON.stringify(CHART) },
    })
    events.push({
      type: 'tool/result', seq: next(), data: { turn: 7, step: index, message: {
        toolCallId: callId,
        content: [
          { type: 'text', text: `visual-ref-v2:${ref}` },
          { type: 'text', text: visualFactLine({ version: 1, type: 'chart', kind: 'bars' as const, title: CHART.title, unit: CHART.unit, series: CHART.series } satisfies ChartFact) },
        ],
      } },
    })
    events.push({ type: 'step/end', seq: next(), data: { turn: 7, step: index } })
  }
  while (events.length < TIMING_EVENTS) {
    events.push({ type: 'step/start', seq: next(), data: { turn: 8, step: events.length } })
    events.push({
      type: 'tool/call', seq: next(), data: { turn: 8, step: events.length, callId: `filler-${events.length}`, name: 'bash', arguments: '{}' },
    })
    events.push({
      type: 'tool/result', seq: next(), data: { turn: 8, step: events.length, message: { toolCallId: `filler-${events.length - 1}`, content: [{ type: 'text', text: 'ok' }] } },
    })
    events.push({ type: 'step/end', seq: next(), data: { turn: 8, step: events.length } })
  }
  return events
}

test('an unchanged snapshot derivation is short-circuited, not re-run per repaint', async (t) => {
  const life = testLifecycle(t)
  const session = await bootRealSession(life, 'timing')
  const events = timingEvents()
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 2, data: {
        id: MessageId('u-timing'), role: 'user', content: [{ type: 'text', text: 'timing window' }], source: { kind: 'user' },
      },
    },
    {
      type: 'assistant/message', seq: 2, time: 3, data: {
        turn: 1, step: 0,
        message: { id: MessageId('a-timing'), role: 'assistant', content: [{ type: 'text', text: 'a plain answer' }], source: { kind: 'model', provider: 'p', model: 'm' }, stream: [] },
      },
    },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as unknown as SessionEvent[])
  let committedSeq = 42
  const snapshotFor = (): VisualEventSnapshot => ({
    session: session.session,
    sessionId: session.sessionId,
    seq: committedSeq,
    events,
  })
  const harness = await mountTspSurface(session, folder, snapshotFor)
  try {
    // The timing Session itself stays empty: commit the hand-built window with
    // ONE explicit repaint (replayEvents has no events to drive).
    harness.repaint()
    await until('the timing answer', () => mdTexts(harness.tern).some(text => text.includes('a plain answer')))
    assert.equal(harness.fatalErrors.length, 0)

    // Same window, same journal work, ONLY the snapshot currency differs:
    // A keeps the snapshot UNCHANGED (seq 42) — the publication index must be
    // O(1)-short-circuited per repaint; B bumps the committed seq per repaint
    // (an unrelated session event) — each repaint MUST re-derive the full log
    // once (and then keep the previous index for unchanged content). The
    // derivation cost shows up as the A→B delta, never inside A.
    const repaints = 20
    let started = performance.now()
    for (let index = 0; index < repaints; index += 1) harness.repaint()
    const unchangedMs = performance.now() - started
    started = performance.now()
    for (let index = 0; index < repaints; index += 1) {
      committedSeq += 1
      harness.repaint()
    }
    const unrelatedCommitMs = performance.now() - started
    // C: the NEW committed revision is now STABLE. After the first repaint at
    // this seq moved the short-circuit cursor, every further repaint here is
    // the same seq and must be O(1) again — a token hit that does NOT move
    // the cursor leaves every subsequent repaint at a full re-derivation,
    // which this ratio detects deterministically.
    started = performance.now()
    for (let index = 0; index < repaints; index += 1) harness.repaint()
    const settledMs = performance.now() - started
    assert.equal(harness.fatalErrors.length, 0)
    assert.ok(unrelatedCommitMs > unchangedMs * 3 && unrelatedCommitMs - unchangedMs > 40,
      `an unchanged snapshot must not re-run the derivation per repaint (unchanged=${Math.round(unchangedMs)}ms, unrelated-commit=${Math.round(unrelatedCommitMs)}ms for ${repaints} repaints each)`)
    assert.ok(unrelatedCommitMs > settledMs * 3,
      `repaints at the NEW committed seq must be short-circuited again after the first one (settled=${Math.round(settledMs)}ms vs unrelated-commit=${Math.round(unrelatedCommitMs)}ms for ${repaints} repaints each)`)
  } finally {
    await harness.dispose()
  }
})
