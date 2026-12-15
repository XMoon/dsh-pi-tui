import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { type GenerateOptions, type StreamChunk, ToolCallId, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TuiApp } from '../../src/tui-app.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import * as presentationOwner from '../../src/app/surface/session-presentation.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  mountRemotePresentationHost,
  mountRemoteRunner,
  scriptedTextTurn,
  seedTurns,
  StubStreamingLlmAdapter,
} from '../support/runner-remote-presentation-fixture.ts'

test('live assistant transient output streams through the official eventSource ingress', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-live'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  const agent = await seedHost.harness.create(SessionId(mainId), undefined, { cwd: seedHost.anchorDir })
  const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  // An OPEN turn the live attempt belongs to.
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { id: 'live-user', role: 'user', content: [{ type: 'text', text: 'live prompt' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('initial live prompt rendered', () => fixture.vt.getViewport().join('\n').includes('live prompt'), 20_000)
  // Emit REAL Host-side assistant-stream frames: the session-controller
  // history relay forwards them onto the official wire as transient entries.
  const emitLiveStream = (frame: unknown): void => {
    ;(seedHost.ctx as unknown as { emit(name: string, payload: unknown): void }).emit('agent/assistant-stream', { agent, frame })
  }
  emitLiveStream({ type: 'start', attemptId: 'live-1', revision: 1, turn: 1, step: 1 })
  emitLiveStream({ type: 'chunk', attemptId: 'live-1', revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: 'streaming remote text' } })
  await waitFor('live chunk painted', () => {
    return fixture.vt.getViewport().join('\n').includes('streaming remote text')
  }, 15_000)
  const snapshot = await fixture.override.presentation.presentationReader.read(mainId)
  assert.ok(snapshot !== undefined)
  assert.equal(snapshot.durableEvents.some(event => event.type === 'assistant/message'), false)
})

test('a cold Remote resume with no older page paints loaded history, not entire-session coverage', { timeout: 120_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'remote-search-complete-window'
  const hostPreset = 'm3-4-pr2-preset'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await host.harness.create(SessionId(mainId), undefined, { cwd: host.anchorDir })
  const session = host.ctx.sessions.get(SessionId(mainId))
  assert.ok(session, 'the created Host Session is available')
  seedTurns(session as unknown as Parameters<typeof seedTurns>[0], 1, 1, 'complete remote')
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host })
  const frame = (): string => fixture.vt.getViewport().join('\n')
  await waitFor('both official resumed rows paint', () =>
    frame().includes('complete remote prompt 1') && frame().includes('complete remote answer 1'), 20_000)
  const snapshot = await fixture.override.presentation.presentationReader.read(mainId)
  assert.ok(snapshot !== undefined)
  assert.equal(snapshot.hasMore, false)
  assert.equal(snapshot.coverage, 'bounded')
  fixture.vt.resize(200, 30)
  await fixture.vt.waitForRender()
  fixture.vt.sendInput('\x1b[102;6u')
  await waitFor('Full Find reports loaded history', () => frame().includes('Loaded history'), 15_000)
  assert.doesNotMatch(frame(), /Entire session|earlier history not searched|Older not searched/u)
})

test('paging reveals older official history and updates Full Find coverage without recovery measurement, while reconnect requests recovery measurement', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-gesture'
  const hostPreset = 'm3-4-pr2-preset'
  // Observe the real composition handoff at its semantic consumer, not a
  // rewritten request reducer. The consumer's own lifecycle suite proves
  // how a changed measure boundary affects the status measurement.
  const committed: Array<{ measure: boolean; proof: presentationOwner.RemoteWindowRehydrateOutcome['proof'] }> = []
  let activeReconciles = 0
  let concurrentReconcile = false
  const createPresentation = presentationOwner.createSessionPresentation
  const observer = vi.spyOn(presentationOwner, 'createSessionPresentation').mockImplementation(
    <Event extends presentationOwner.SessionPresentationEvent>(deps: presentationOwner.SessionPresentationDeps<Event>) => {
      const owner = createPresentation(deps)
      const reconcile = owner.rehydrateFromWindow
      owner.rehydrateFromWindow = async (sessionId, options) => {
        if (sessionId !== mainId) return reconcile(sessionId, options)
        activeReconciles += 1
        if (activeReconciles > 1) concurrentReconcile = true
        try {
          const outcome = await reconcile(sessionId, options)
          if (outcome !== undefined) committed.push({ measure: options?.measure !== false, proof: outcome.proof })
          return outcome
        } finally {
          activeReconciles -= 1
        }
      }
      return owner
    },
  )
  life.defer(() => { observer.mockRestore() })
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(SessionId(mainId), undefined, { cwd: seedHost.anchorDir })
  const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  // A DETERMINISTIC truncating history: 30 short turns (60 messages) — the
  // official opening window pages at the 50-message/2-turn minimum, so the
  // initial load holds only the newest turns and hasMore MUST be true. The
  // virtual window (20 turns live) then reaches its loaded floor after a
  // few PageUps.
  for (let turn = 1; turn <= 30; turn++) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    session.append('user/message', {
      id: `u-g${turn}`, role: 'user', content: [{ type: 'text', text: `gesture prompt ${turn}` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('deliverables/presented', {
      turn,
      callId: `delivery-call-${turn}`,
      files: [{ path: `delivery-${turn}.txt`, description: `delivered file for turn ${turn}` }],
    })
    session.append('assistant/message', {
      turn, step: 1,
      message: { id: `a-g${turn}`, role: 'assistant', content: [{ type: 'text', text: `gesture answer ${turn} — history line for turn ${turn}` }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1 },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('initial hydration', () => {
    return fixture.vt.getViewport().join('').includes('gesture answer')
  }, 20_000)
  const reader = fixture.override.presentation.presentationReader
  const before = await reader.read(mainId)
  assert.ok(before !== undefined)
  assert.equal(before.hasMore, true,
    'the 30-turn history must truncate the official opening window (a non-truncating window means the fixture stopped proving the paging chain)')
  assert.equal(before.coverage, 'bounded')
  const leadingStart = before.durableEvents[0]
  assert.ok(leadingStart !== undefined, 'the initial reader window has a source event')
  assert.equal(leadingStart.type, 'turn/start',
    'the initial reader window starts at the leading turn source event')
  const leadingTurn = (leadingStart.data as { readonly turn?: unknown }).turn
  assert.equal(typeof leadingTurn, 'number',
    'the leading turn source event carries the real turn number')
  const leadingPath = `delivery-${leadingTurn}.txt`
  const leadingDescription = `delivered file for turn ${leadingTurn}`
  const leadingDeclaration = before.durableEvents.find(event =>
    event.type === 'deliverables/presented'
    && (event.data as { readonly turn?: unknown }).turn === leadingTurn)
  const leadingAssistant = before.durableEvents.find(event =>
    event.type === 'assistant/message'
    && (event.data as { readonly turn?: unknown }).turn === leadingTurn)
  const leadingTurnEnd = before.durableEvents.find(event =>
    event.type === 'turn/end'
    && (event.data as { readonly turn?: unknown }).turn === leadingTurn)
  assert.ok(leadingDeclaration !== undefined,
    'the leading turn deliverable declaration is complete inside the initial window')
  assert.ok(leadingAssistant !== undefined,
    'the leading turn closing assistant is inside the initial window')
  assert.ok(leadingTurnEnd !== undefined,
    'the leading turn closing boundary is inside the initial window')
  assert.deepEqual(leadingDeclaration.data, {
    turn: leadingTurn,
    callId: `delivery-call-${leadingTurn}`,
    files: [{ path: leadingPath, description: leadingDescription }],
  }, 'the leading declaration keeps its exact payload')
  assert.deepEqual((leadingAssistant.data as { readonly message?: unknown }).message, {
    id: `a-g${leadingTurn}`,
    role: 'assistant',
    content: [{ type: 'text', text: `gesture answer ${leadingTurn} — history line for turn ${leadingTurn}` }],
    source: { kind: 'model', provider: 'smoke', model: 'smoke' },
  }, 'the closing assistant keeps its exact message payload')
  assert.equal(leadingStart.seq < leadingDeclaration.seq
    && leadingDeclaration.seq < leadingAssistant.seq
    && leadingAssistant.seq < leadingTurnEnd.seq, true,
  'the source order is leading turn start < declaration < closing assistant < turn end')
  // Baseline: the OLDEST turn is not yet paintable (its rows are not in the
  // loaded window), so the post-extension observation below proves the
  // extension actually changed what the surface can render.
  assert.equal(/gesture prompt 1(?!\d)/u.test(fixture.vt.getViewport().join('')), false,
    'the oldest turn must be absent before the boundary gesture (the window truncates)')
  const beforePaging = committed.length
  const app = fixture.runnerApp() as TuiApp
  const frame = (): string => fixture.vt.getViewport().join('\n')
  fixture.vt.resize(200, 30)
  await fixture.vt.waitForRender()
  // Positive control: the real status/footer has received the lifetime
  // usage, while the official log contains no first-token sample.
  // Throughput may still be measured from output tokens and model time.
  await waitFor('the Session lifetime usage paints', () =>
    /↑30\s+↓30/u.test(app.footerRenderRowsForTest().join(' ')), 15_000)
  assert.doesNotMatch(app.footerRenderRowsForTest().join(' '), /TTFB/u)
  fixture.vt.sendInput('\x1b[102;6u') // Ctrl+Shift+F: Full Find
  await waitFor('Full Find reports earlier history not searched', () => frame().includes('earlier history not searched'), 15_000)
  assert.ok(!frame().includes('Entire session'))
  fixture.vt.sendInput('\x1b')
  await waitFor('Full Find closes', () => !app.isSearching(), 15_000)
  // The REAL user gesture: fullscreen + scroll toward the loaded floor,
  // PageUp-ing until the floor is reached (the virtual window pages in
  // steps; the fall-through fires at the loaded floor).
  app.setFullscreen(true)
  await fixture.vt.waitForRender()
  const started = Date.now()
  for (;;) {
    const after = await reader.read(mainId)
    if (after !== undefined && after.durableEvents.length > before.durableEvents.length) break
    if (Date.now() - started > 15_000) throw new Error('the boundary gesture did not extend the loaded official history')
    app.scrollToTop({ disableFollow: true })
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\x1b[57421u') // PageUp at the top = the older boundary gesture
    await fixture.vt.waitForRender()
  }
  const after = await reader.read(mainId)
  assert.ok(after !== undefined)
  assert.equal(after.sessionId, mainId, 'the CURRENT subject is unchanged (no replacement)')
  assert.equal(after.coverage, 'bounded', 'Remote coverage remains a loaded Reader window')
  assert.equal(after.hasMore, false, 'this short truncated history becomes fully loaded after one prepend')
  assert.equal(after.durableEvents[0]!.seq < before.durableEvents[0]!.seq, true,
    'the loaded window front extended toward older official history')
  assert.deepEqual(after.durableEvents.slice(-before.durableEvents.length), before.durableEvents,
    'the fully prepended window preserves the exact overlapping event payloads, not only their seqs')
  const sourceSession = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): readonly unknown[]
  }
  assert.deepEqual(after.durableEvents, sourceSession.snapshotEvents(),
    'the fully loaded Remote window equals the complete source Session log exactly')
  const deliverableFolder = new TranscriptFolder()
  deliverableFolder.hydrate(after.durableEvents as unknown as Parameters<TranscriptFolder['hydrate']>[0])
  const deliveredMessages = deliverableFolder.messages()
  const leadingDeliverableOwners = deliveredMessages.filter(message =>
    message.kind === 'assistant'
    && message.deliverables?.some(file => file.path === leadingPath) === true)
  assert.equal(leadingDeliverableOwners.length, 1,
    'the leading delivery attaches exactly once to its closing assistant')
  const deliverableOwner = leadingDeliverableOwners[0]
  if (deliverableOwner?.kind !== 'assistant') {
    assert.fail('the leading delivery owner must be an assistant message')
  }
  assert.equal(deliverableOwner.turn, leadingTurn,
    'the delivery owner is the leading turn closing assistant')
  assert.equal(deliverableOwner.text, `gesture answer ${leadingTurn} — history line for turn ${leadingTurn}`,
    'the delivery owner is the same closing assistant payload')
  assert.deepEqual(deliverableOwner.deliverables, [{ path: leadingPath, description: leadingDescription }],
    'the leading assistant carries the exact single declaration')
  // The USER-VISIBLE outcome: a newly loaded OLDER row is actually paintable
  // through the re-hydrated presentation (the viewport is at the history
  // floor; scroll within the loaded transcript until an oldest row shows).
  await waitFor('oldest row paintable', () => {
    const text = fixture.vt.getViewport().join('\n')
    return /gesture (?:prompt|answer) 1(?!\d)/u.test(text)
  }, 15_000)
  await waitFor('the official prepend committed through the real reconcile', () =>
    committed.slice(beforePaging).some(entry => entry.proof.revision === after.revision), 15_000)
  const page = committed.slice(beforePaging).filter(entry => entry.proof.revision === after.revision)
  assert.ok(page.length > 0 && page.every(entry => !entry.measure), 'paging must commit without recovery measurement')
  await waitFor('the acknowledged prepend publishes complete loaded coverage', () =>
    app.transcriptSearchCoverageForTest() === 'loaded-history', 15_000)
  fixture.vt.sendInput('\x1b[102;6u')
  await waitFor('Full Find reports the widened loaded history', () => frame().includes('Loaded history'), 15_000)
  assert.doesNotMatch(frame(), /Entire session|earlier history not searched|Older not searched/u)
  fixture.vt.sendInput('\x1b')
  await waitFor('Full Find closes after paging', () => !app.isSearching(), 15_000)

  // A real Connection replacement, not a direct call to the request sink.
  // Its fresh generation must reach the same consumer with recovery enabled.
  const connection = fixture.aggregate.wire.client.connection
  const oldGeneration = connection.generation.getSnapshot()
  assert.ok(oldGeneration !== undefined)
  const beforeRecovery = committed.length
  connection.reconnect()
  await waitFor('the official Connection generation changed', () => {
    const generation = connection.generation.getSnapshot()
    return generation !== undefined && generation !== oldGeneration
  }, 20_000)
  // A real durable publication on the replacement carrier exercises the
  // retained ingress even when the reconnect itself has no new history.
  seedTurns(session, 31, 31, 'recovered')
  await waitFor('the replacement Connection window committed as recovery', () => {
    const generation = connection.generation.getSnapshot()
    return generation !== undefined && generation !== oldGeneration
      && committed.slice(beforeRecovery).some(entry => entry.proof.generation === generation && entry.measure)
  }, 20_000)
  assert.equal(concurrentReconcile, false, 'paging and recovery use the same serialized reconcile owner')
})

test('an edit tool card renders from RAW durable call/result facts (no Host presenter)', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-toolcard'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(SessionId(mainId), undefined, { cwd: seedHost.anchorDir })
  const appendOf = (id: string) => seedHost.ctx.sessions.get(SessionId(id)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  // Three plain turns through the file's OWN proven seeding helper, then a
  // fourth turn carrying the edit tool call/result — the card must be
  // derived by the CLIENT presenter from those raw facts (the Remote branch
  // never consults the Host tool registry).
  seedTurns(appendOf(mainId), 1, 3, 'card')
  const session = appendOf(mainId)
  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })
  session.append('user/message', {
    id: 'u-toolcard', role: 'user', content: [{ type: 'text', text: 'please edit the file' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('tool/call', {
    turn: 4, step: 1, callId: 'call-toolcard', name: 'edit',
    arguments: JSON.stringify({ path: 'src/toolcard-target.ts', old_string: 'before', new_string: 'after' }),
  })
  session.append('tool/result', {
    turn: 4, step: 1,
    // The OFFICIAL durable tool-result message (its `source.callId` is the
    // pairing the client session ingest reads — a hand-rolled `toolCallId`
    // field fails the official invariant and kills the session window).
    message: createToolResultMessage({
      callId: ToolCallId('call-toolcard'),
      content: [{ type: 'text', text: 'updated' }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
  // A SECOND tool call in the same turn: an UNKNOWN/custom tool. Its card
  // must use the bounded generic fallback (name + raw args), never nothing.
  session.append('tool/call', {
    turn: 4, step: 1, callId: 'call-custom', name: 'pr4_custom_tool',
    arguments: JSON.stringify({ marker: 'CUSTOM-ARGS-MARKER' }),
  })
  session.append('tool/result', {
    turn: 4, step: 1,
    message: createToolResultMessage({
      callId: ToolCallId('call-custom'),
      content: [{ type: 'text', text: 'CUSTOM-RESULT-MARKER' }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 4, step: 1,
    message: { id: 'a-toolcard', role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
    stream: [], usage: { inputTokens: 1, outputTokens: 1 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 4, step: 1 })
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('mounted transcript', () => fixture.runnerApp() instanceof TuiApp, 20_000)
  const app = fixture.runnerApp()
  assert.ok(app instanceof TuiApp)
  // This case verifies individual card bodies, not Work disclosure.
  app.setDisplayPreset('full')
  // The transcript renders (the proven baseline) …
  await waitFor('the seeded conversation rendered', () =>
    fixture.vt.getViewport().join('').includes('card answer 3'), 20_000)
  // … and the edit card contributes the raw-fact path.
  await waitFor('the edit card rendered with its raw-fact path', () =>
    fixture.vt.getViewport().join('').includes('toolcard-target.ts'), 20_000)
  const view = fixture.vt.getViewport().join('')
  assert.ok(/Edit|edit/u.test(view),
    'the Client presenter derived the edit card header from the raw call arguments')
  assert.equal(view.includes('updated'), true,
    'the settled result text rendered through the existing Client result derivations')
  // The unknown/custom tool keeps its bounded generic card: the name and its
  // raw argument marker are visible (never a silent drop, never a Host lookup).
  assert.equal(view.includes('pr4_custom_tool'), true,
    'the unknown tool name renders through the bounded generic fallback')
  assert.equal(view.includes('CUSTOM-ARGS-MARKER'), true,
    'the bounded raw args render for an unknown tool')
  assert.equal(view.includes('CUSTOM-RESULT-MARKER'), true,
    'the settled result text renders for an unknown tool')
})

/* ───────────── §7.4-10/11 LIVE tool lifecycle (review F8) ───────────── */

/** The LIVE tool-call LLM script: one turn that requests the fixture tool
 *  (finish `tool-calls`), then one turn of plain text — the Host executes
 *  the tool between them and the durable call/result rows land on the
 *  official wire while the surface is MOUNTED. */
class ToolCallLlmAdapter extends StubStreamingLlmAdapter {
  private turn = 0

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    this.turn += 1
    if (this.turn === 1) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'using the tool' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'using the tool' } }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id: ToolCallId('live-call-1'), name: 'pr4_live_fixture', argumentsDelta: '{"marker":"LIVE-TOOL-ARGS"}' }
      yield {
        type: 'block-end', index: 1,
        block: { type: 'tool-call', id: ToolCallId('live-call-1'), name: 'pr4_live_fixture', arguments: '{"marker":"LIVE-TOOL-ARGS"}' },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* scriptedTextTurn('tool turn complete')
  }
}

test('LIVE: a mounted Remote surface renders the tool call as it executes on the Host, then settles from the durable result', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-tool-live'
  const hostPreset = 'm3-4-pr2-preset'
  const host = await mountRemotePresentationHost(life, hostPreset, {
    llmAdapter: new ToolCallLlmAdapter(),
  })
  // A REAL Host-registered fixture tool the scripted model turn requests.
  // It is deliberately NOT one of the Client presenter's known names: the
  // mounted card must ride the bounded generic fallback (§7.4-11's mounted
  // proof), while the live→settled convergence (§7.4-10's live proof) is
  // the Host executing this very call through the official loop.
  const testkit = await import('@deepseek-ai/dsh-tool-testkit')
  let finishTool!: () => void
  const executionGate = new Promise<void>(resolve => { finishTool = resolve })
  life.defer(() => finishTool())
  host.ctx.tools.register(testkit.defineContentToolFixture({
    name: 'pr4_live_fixture',
    description: 'the live lifecycle fixture tool',
    parameters: {},
    execute: async () => {
      await executionGate
      return [{ type: 'text', text: 'LIVE-TOOL-RESULT' }]
    },
  }))
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host, productionSerializer: true })
  await waitFor('mounted transcript', () => fixture.runnerApp() instanceof TuiApp, 20_000)
  const app = fixture.runnerApp()
  assert.ok(app instanceof TuiApp)
  // Observe individual live and settled cards rather than the Work preview.
  app.setDisplayPreset('full')
  const editor = fixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void; getDraft(): string }
  const eventsOf = (): Array<{ type: string; data: unknown }> => (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents()

  // The REAL submit gesture starts the turn; the Host runs the scripted
  // model turn, executes the tool, then settles the follow-up turn.
  editor.setDraft('run the fixture tool please')
  editor.submitDraft()

  // LIVE phase: the in-flight call card appears while the turn is open —
  // derived from the transient/live facts, never a Host presenter. (The
  // generous window absorbs a first-run cold fixture startup.)
  await waitFor('the live tool name rendered', () =>
    fixture.vt.getViewport().join('').includes('pr4_live_fixture')
      && eventsOf().some(event => event.type === 'tool/call')
      && !eventsOf().some(event => event.type === 'tool/result'), 40_000)
  assert.ok(!fixture.vt.getViewport().join('').includes('LIVE-TOOL-RESULT'))
  finishTool()
  // SETTLED phase: the durable result lands through the official eventSource
  // ingress and the card settles with the executed result text.
  await waitFor('the settled result rendered', () =>
    fixture.vt.getViewport().join('').includes('LIVE-TOOL-RESULT'), 20_000)
  // The turn completes end-to-end on the Host (the durable rows exist).
  await waitFor('the durable tool rows landed', () => {
    const kinds = eventsOf().map(event => event.type)
    return kinds.includes('tool/call') && kinds.includes('tool/result')
  }, 20_000)
  const callRow = eventsOf().find(event => event.type === 'tool/call')
  assert.equal((callRow?.data as { name?: string } | undefined)?.name, 'pr4_live_fixture',
    'the durable call row names the fixture tool (the Host executed it for real)')
  await waitFor('the follow-up turn settled', () =>
    fixture.vt.getViewport().join('').includes('tool turn complete'), 20_000)
  // The bounded generic fallback keeps the raw args visible (the mounted
  // unknown-tool contract; a Host presenter would never be consulted).
  const view = fixture.vt.getViewport().join('')
  assert.equal(view.includes('LIVE-TOOL-ARGS'), true,
    'the unknown tool\'s raw arguments render through the bounded generic fallback')
})

/* ───────── §7.4-10 KNOWN tool LIVE lifecycle (review F8 round 2) ─────── */

/** The KNOWN-tool live script: turn 1 requests an EDIT of a pre-seeded file
 *  (the Client presenter's known diff-card family). The tool's EXECUTION is
 *  held open by gating the model's SECOND turn — the durable call/result
 *  settle while the live phase is provably in flight. */
class EditToolLlmAdapter extends StubStreamingLlmAdapter {
  private turn = 0
  /** The test's OWN gate (the inherited base gate is consumed inside the base
   *  stream this override replaces): held between the live frames and the
   *  finish, so the live phase is provable and nothing can settle early. */
  private holdGate: Promise<void> | undefined
  private releaseHold: (() => void) | undefined

  hold(): () => void {
    this.holdGate = new Promise<void>(resolve => { this.releaseHold = resolve })
    return () => {
      const open = this.releaseHold
      this.holdGate = undefined
      this.releaseHold = undefined
      open?.()
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    this.turn += 1
    if (this.turn === 1) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'editing now' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'editing now' } }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id: ToolCallId('live-edit-1'), name: 'edit', argumentsDelta: JSON.stringify({ file_path: 'known-live-target.txt', old_string: 'LIVE-OLD', new_string: 'LIVE-NEW' }).slice(1, -1) }
      yield {
        type: 'block-end', index: 1,
        block: { type: 'tool-call', id: ToolCallId('live-edit-1'), name: 'edit', arguments: JSON.stringify({ file_path: 'known-live-target.txt', old_string: 'LIVE-OLD', new_string: 'LIVE-NEW' }) },
      }
      // HOLD here: the live frames above are observable, the turn is OPEN and
      // the Host cannot execute the tool (no finish) until the test releases.
      const gate = this.holdGate
      if (gate !== undefined) await gate
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* scriptedTextTurn('edit turn complete')
  }
}

test('KNOWN tool LIVE: an in-flight edit renders the Client diff card BEFORE the result settles, then settles from the durable facts', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-tool-known-live'
  const hostPreset = 'm3-4-pr2-preset'
  const adapter = new EditToolLlmAdapter()
  const host = await mountRemotePresentationHost(life, hostPreset, { llmAdapter: adapter })
  // The REAL filesystem tool suite (the known `edit` the Client presenter
  // derives its diff card from) over the fixture's real local fs.
  const toolFs = await import('@deepseek-ai/dsh-tool-fs')
  await host.ctx.plugin(toolFs)
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  writeFileSync(join(host.anchorDir, 'known-live-target.txt'), 'LIVE-OLD\n')
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host, productionSerializer: true })
  const editor = fixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void }

  // Gate the model turn BETWEEN the live frames and the finish: the card is
  // observable while the turn is provably open and NO durable tool row can
  // have landed (the Host executes the tool only after the finish).
  const release = adapter.hold()
  life.defer(release)
  editor.setDraft('please edit the target file')
  editor.submitDraft()

  const durableOf = (): Array<{ type: string; data: unknown }> => (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents()

  // LIVE phase, PROVABLY in-flight: the transient tool-call frames render
  // the KNOWN tool's SPECIALIZED Preparing card — evidence only that
  // derivation can produce: the `Preparing Edit known-live-target.txt` row
  // (the edit variant's design title + its `file_path` summary key), never
  // the prompt text (which says neither `Preparing` nor the file name) and
  // never a generic card (which carries no edit-specific title/path row).
  // The durable `tool/call`/`tool/result` rows are ABSENT (the turn cannot
  // settle while held — a settled-phase pass is impossible by construction,
  // not by timing luck).
  await waitFor('the known live edit preview rendered', () => {
    const view = fixture.vt.getViewport().join('')
    const durable = durableOf().map(event => event.type)
    return view.includes('Preparing Edit known-live-target.txt')
      && !durable.includes('tool/call') && !durable.includes('tool/result')
  }, 40_000)
  // COUNTERFACTUAL (review F8 round 4): the held row must come from the
  // edit-specialized summary derivation (title + `file_path` key), never
  // from a generic fallback — the edit summary keys pick `file_path` over
  // every other string arg, so the old/new strings (`LIVE-OLD`/`LIVE-NEW`)
  // CANNOT appear in the held view, while the generic raw-args fallback
  // would carry them. Removing the known-tool summary derivation is exactly
  // what makes these assertions fail.
  const heldView = fixture.vt.getViewport().join('')
  assert.ok(!heldView.includes('LIVE-OLD') && !heldView.includes('LIVE-NEW'),
    `the held card must be the specialized Preparing row, not a generic/raw-args fallback:\n${heldView}`)
  release()
  // The durable rows land only after the release.
  await waitFor('the durable edit rows landed', () => {
    const kinds = durableOf().map(event => event.type)
    return kinds.includes('tool/call') && kinds.includes('tool/result')
  }, 40_000)
  await waitFor('the settled edit card rendered', () => {
    const view = fixture.vt.getViewport().join('')
    return view.includes('known-live-target.txt')
  }, 40_000)
  await waitFor('the turn settled', () =>
    fixture.vt.getViewport().join('').includes('edit turn complete'), 40_000)
  // The durable execution really happened: the file carries the edit.
  const { readFileSync } = await import('node:fs')
  assert.equal(readFileSync(join(host.anchorDir, 'known-live-target.txt'), 'utf8'), 'LIVE-NEW\n',
    'the Host executed the edit for real (the known-tool card is not a mock)')
})
